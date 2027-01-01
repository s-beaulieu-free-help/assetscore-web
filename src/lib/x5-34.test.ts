import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { calculateMetrics } from "../../shadow/sec/metrics";
import type { SecFact } from "../../shadow/sec/facts";
import {
  classifySplitJump,
  hasSplitSizedDiscontinuity,
  normalizeBars,
  planAdjustments,
  rebuildNormalizedHistory,
  type RawBar,
} from "./corporate-actions";
import {
  refreshCuratedQuoteIfNeeded,
  resetCuratedQuoteRefreshForTests,
  type CuratedQuoteRefreshDeps,
} from "./curated-quote-refresh";
import { historyEligibility } from "./data-eligibility";
import { buildStockPage } from "./fmp";
import { lastExpectedUsSession } from "./us-market-calendar";
import {
  cachedQuoteIsCurrent,
  preserveQuoteTimestamps,
  quoteFreshnessStatus,
  validateProviderEodQuote,
} from "./quote-freshness";
import { scoreSnapshot } from "./score";
import { confirmedSplitEvents, normalizePerShareMetrics } from "./share-basis";
import { buildValidatedSnapshot, yearRange, type NormalizedBarRow, type SecFactRow, type ValidatedStore } from "./validated-snapshot";
import { scoreCanonicalStoredData } from "./canonical-stored-data";
import { activateFilesystemEvidenceStoreForTests } from "./m5-test-evidence";

activateFilesystemEvidenceStoreForTests();

const DURING_SESSION = new Date("2026-12-22T15:00:00.000Z"); // 10:00 ET
const AFTER_CLOSE = new Date("2026-12-22T22:00:00.000Z"); // 17:00 ET
const SATURDAY = new Date("2026-12-19T17:00:00.000Z");
const CHRISTMAS = new Date("2026-12-25T17:00:00.000Z");
const EARLY_CLOSE_AFTER = new Date("2026-12-24T19:00:00.000Z"); // 14:00 ET

function bar(date: string, close: number, high = close, low = close): RawBar {
  return { date, open: close, high, low, close, volume: 100 };
}

function epsFact(overrides: Partial<SecFact>): SecFact {
  return {
    cik: "0002023554",
    ticker: "SNDK",
    companyName: "Sandisk",
    taxonomy: "us-gaap",
    concept: "EarningsPerShareDiluted",
    value: 1,
    unit: "USD/shares",
    currency: "USD",
    start: "2026-01-01",
    end: "2026-03-31",
    filed: "2026-04-30",
    accession: "0001628280-26-000001",
    form: "10-Q",
    fiscalYear: 2026,
    fiscalPeriod: "Q1",
    ...overrides,
  };
}

function memoryDeps(options: {
  quote: { trading_date: string; close: number; retrieved_at: string | null };
  fetchLatest: CuratedQuoteRefreshDeps["fetchLatest"];
  writeFails?: boolean;
  leaseAcquired?: boolean;
  now?: Date;
}): CuratedQuoteRefreshDeps & { calls: number; writes: number } {
  const state = {
    quote: {
      ...options.quote,
      validation_status: "valid",
      currency: "USD",
      exchange: "XNAS",
    },
    calls: 0,
    writes: 0,
  };
  return {
    get calls() {
      return state.calls;
    },
    get writes() {
      return state.writes;
    },
    now: options.now ?? DURING_SESSION,
    curated: new Set(["AAPL", "SNDK", "MRNA", "BYND"]),
    store: {
      async readQuote() {
        return state.quote;
      },
      async writeQuote(quote) {
        state.writes += 1;
        if (options.writeFails) throw new Error("commit failed");
        state.quote = {
          trading_date: quote.trading_date,
          close: quote.close,
          retrieved_at: quote.retrieved_at,
          validation_status: "valid",
          currency: quote.currency ?? "USD",
          exchange: quote.exchange ?? "XNAS",
        };
      },
    },
    coordination: {
      async acquireLease() {
        return { acquired: options.leaseAcquired ?? true, fencing_token: 1 };
      },
      async releaseLease() {
        return { released: true };
      },
    },
    async fetchLatest(ticker) {
      state.calls += 1;
      return options.fetchLatest(ticker);
    },
  };
}

describe("X5.34 quote freshness", () => {
  it("treats the December 21 close as the latest completed session during December 22 market hours", () => {
    assert.equal(lastExpectedUsSession(DURING_SESSION), "2026-12-21");
    assert.equal(lastExpectedUsSession(AFTER_CLOSE), "2026-12-22");
    assert.equal(lastExpectedUsSession(SATURDAY), "2026-12-18");
    assert.equal(lastExpectedUsSession(CHRISTMAS), "2026-12-24");
    assert.equal(lastExpectedUsSession(EARLY_CLOSE_AFTER), "2026-12-24");
  });

  it("refreshes AAPL when the cached quote is yesterday and a newer session has completed", async () => {
    resetCuratedQuoteRefreshForTests();
    const deps = memoryDeps({
      now: AFTER_CLOSE,
      quote: { trading_date: "2026-12-21", close: 190, retrieved_at: "2026-12-22T03:00:00.000Z" },
      async fetchLatest() {
        return { symbol: "AAPL", date: "2026-12-22T00:00:00+0000", close: 191.5, exchange_code: "XNAS", price_currency: "USD" };
      },
    });
    const result = await refreshCuratedQuoteIfNeeded("AAPL", deps);
    assert.equal(result.refreshed, true);
    assert.equal(result.quote?.close, 191.5);
    assert.equal(result.quote?.trading_date, "2026-12-22");
    assert.equal(result.quote?.retrieved_at, AFTER_CLOSE.toISOString());
    assert.equal(deps.calls, 1);
  });

  it("reuses an already-current AAPL quote without a provider call", async () => {
    resetCuratedQuoteRefreshForTests();
    const deps = memoryDeps({
      quote: { trading_date: "2026-12-21", close: 190, retrieved_at: "2026-12-22T03:00:00.000Z" },
      async fetchLatest() {
        throw new Error("provider should not be called");
      },
    });
    const result = await refreshCuratedQuoteIfNeeded("AAPL", deps);
    assert.equal(result.requestedProvider, false);
    assert.equal(result.quote?.close, 190);
    assert.equal(deps.calls, 0);
  });

  it("checks SNDK, MRNA, and BYND with the same session rule", async () => {
    for (const ticker of ["SNDK", "MRNA", "BYND"]) {
      resetCuratedQuoteRefreshForTests();
      const deps = memoryDeps({
        quote: { trading_date: "2026-12-18", close: 10, retrieved_at: "2026-12-19T03:00:00.000Z" },
        async fetchLatest() {
          return { symbol: ticker, date: "2026-12-21", close: 11, exchange_code: "XNAS" };
        },
      });
      const result = await refreshCuratedQuoteIfNeeded(ticker, deps);
      assert.equal(result.refreshed, true, ticker);
      assert.equal(result.quote?.trading_date, "2026-12-21", ticker);
    }
  });

  it("does not refresh a Friday close over the weekend or on Christmas", async () => {
    for (const now of [SATURDAY, CHRISTMAS]) {
      resetCuratedQuoteRefreshForTests();
      const session = lastExpectedUsSession(now);
      const deps = memoryDeps({
        now,
        quote: { trading_date: session, close: 10, retrieved_at: now.toISOString() },
        async fetchLatest() {
          throw new Error("provider should not be called");
        },
      });
      const result = await refreshCuratedQuoteIfNeeded("AAPL", deps);
      assert.equal(result.requestedProvider, false);
    }
  });

  it("rejects an incomplete same-day EOD bar before the close and accepts it after the close", () => {
    const row = { symbol: "AAPL", date: "2026-12-22", close: 191 };
    assert.equal(validateProviderEodQuote("AAPL", row, DURING_SESSION), null);
    assert.equal(validateProviderEodQuote("AAPL", row, AFTER_CLOSE)?.close, 191);
  });

  it("preserves the previous quote after timeout, invalid payload, cache failure, and quota exhaustion", async () => {
    const previous = { trading_date: "2026-12-18", close: 10, retrieved_at: "2026-12-19T03:00:00.000Z" };
    const cases: Array<CuratedQuoteRefreshDeps["fetchLatest"] | "commit"> = [
      async () => {
        throw new Error("Market prices could not be reached.");
      },
      async () => ({ symbol: "AAPL", date: "2026-12-21", close: -1 }),
      "commit",
      async () => {
        throw new Error("Marketstack curated budget is exhausted.");
      },
    ];
    for (const item of cases) {
      resetCuratedQuoteRefreshForTests();
      const deps = memoryDeps({
        quote: previous,
        writeFails: item === "commit",
        async fetchLatest(ticker) {
          if (item === "commit") return { symbol: ticker, date: "2026-12-21", close: 12 };
          return (item as CuratedQuoteRefreshDeps["fetchLatest"])(ticker);
        },
      });
      const result = await refreshCuratedQuoteIfNeeded("AAPL", deps);
      assert.equal(result.refreshed, false);
      assert.equal(result.quote?.close, 10);
      assert.equal(result.quote?.retrieved_at, previous.retrieved_at);
    }
  });

  it("does not treat a missing retrieval timestamp as current", () => {
    assert.equal(
      cachedQuoteIsCurrent({ trading_date: "2026-12-21", close: 10, retrieved_at: null, validation_status: "valid" }, DURING_SESSION),
      false,
    );
    assert.equal(
      quoteFreshnessStatus({ trading_date: "2026-12-21", close: 10, retrieved_at: null, validation_status: "valid" }, DURING_SESSION),
      "stale",
    );
  });

  it("keeps quote timestamps when only fundamentals are refreshed", () => {
    const quote = { trading_date: "2026-12-21", close: 10, retrieved_at: "2026-12-22T03:35:01.142Z" };
    const preserved = preserveQuoteTimestamps(quote, "2026-12-22T18:00:00.000Z");
    assert.equal(preserved.retrieved_at, quote.retrieved_at);
    assert.equal(preserved.trading_date, quote.trading_date);
  });

  it("collapses concurrent same-ticker refreshes into one provider call", async () => {
    resetCuratedQuoteRefreshForTests();
    let calls = 0;
    const deps = memoryDeps({
      quote: { trading_date: "2026-12-18", close: 10, retrieved_at: "2026-12-19T03:00:00.000Z" },
      async fetchLatest() {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { symbol: "AAPL", date: "2026-12-21", close: 12 };
      },
    });
    const [first, second] = await Promise.all([
      refreshCuratedQuoteIfNeeded("AAPL", deps),
      refreshCuratedQuoteIfNeeded("AAPL", deps),
    ]);
    assert.equal(calls, 1);
    assert.equal(first.quote?.close, 12);
    assert.equal(second.quote?.close, 12);
  });

  it("shows the retrieval timestamp on the stock page and does not use render time", async () => {
    const snapshot = await buildValidatedSnapshot("AAPL", snapshotStore({
      retrievedAt: "2026-12-22T03:35:01.142Z",
      tradingDate: "2026-12-21",
      close: 190,
    }));
    const page = buildStockPage(snapshot);
    assert.equal(page.cacheRetrievedAt, "2026-12-22T03:35:01.142Z");
    assert.notEqual(page.cacheRetrievedAt, snapshot.fetchedAt);
    assert.equal(page.providerUpdatedAt, null);
    assert.equal(page.quoteKind, "eod-close");
  });
});

describe("X5.34 corporate actions", () => {
  it("accepts the SNDK 8-for-1 residual ratio and rebuilds a previously incorrect decision", () => {
    assert.equal(classifySplitJump(755.16 / 79.24, 8), "apply");
    const raw = [bar("2026-11-19", 755.16, 760, 750), bar("2026-11-20", 79.24, 80, 78), bar("2026-12-21", 91.85)];
    const rebuilt = rebuildNormalizedHistory(raw, [{ symbol: "SNDK", date: "2026-11-20", factor: 8 }]);
    assert.equal(rebuilt.decisions[0]?.action, "apply");
    assert.ok(Math.abs(rebuilt.bars[0].close - 755.16 / 8) < 1e-9);
    assert.equal(rebuilt.bars[1].close, 79.24);
    assert.equal(rebuilt.bars[0].rawClose, 755.16);
    const second = planAdjustments(
      rebuilt.bars.map((item) => bar(item.date, item.close, item.high ?? item.close, item.low ?? item.close)),
      [{ symbol: "SNDK", date: "2026-11-20", factor: 8 }],
    );
    assert.equal(second[0]?.action, "already-reflected");
    assert.equal(normalizeBars(rebuilt.bars, second)[0]?.close, rebuilt.bars[0].close);
  });

  it("applies the BYND reverse split once and leaves later closes unchanged", () => {
    const raw = [bar("2026-08-10", 0.52), bar("2026-08-11", 12.528), bar("2026-08-14", 13.47)];
    const first = rebuildNormalizedHistory(raw, [{ symbol: "BYND", date: "2026-08-14", factor: 1 / 30 }]);
    assert.equal(first.decisions[0]?.action, "apply");
    assert.ok(Math.abs(first.bars[0].close - 15.6) < 1e-9);
    assert.equal(first.bars[2].close, 13.47);
    const again = rebuildNormalizedHistory(raw, [{ symbol: "BYND", date: "2026-08-14", factor: 1 / 30 }]);
    assert.deepEqual(again.bars.map((item) => item.close), first.bars.map((item) => item.close));
  });

  it("does not apply a 3-for-2 factor to an ordinary session-sized move", () => {
    const [decision] = planAdjustments(
      [bar("2020-03-24", 100), bar("2020-03-25", 100 / 1.3861875599498266)],
      [{ symbol: "ODFL", date: "2020-03-25", factor: 1.5 }],
    );
    assert.equal(decision.action, "already-reflected");
  });

  it("does not treat an already-adjusted provider series as a new split", () => {
    const bars = [bar("2026-11-19", 94.4), bar("2026-11-20", 79.24)];
    const [decision] = planAdjustments(bars, [{ symbol: "SNDK", date: "2026-11-20", factor: 8 }]);
    assert.equal(decision.action, "already-reflected");
  });

  it("leaves an ambiguous event blocked and does not adjust a SKYD-sized move as a factor-2 split", () => {
    const ambiguous = planAdjustments(
      [bar("2026-08-10", 100), bar("2026-08-11", 25), bar("2026-08-12", 24)],
      [{ symbol: "MNST", date: "2026-08-11", factor: 2 }],
    );
    assert.equal(ambiguous[0]?.action, "ambiguous");
    const skyd = planAdjustments(
      [bar("2026-10-13", 9.27), bar("2026-10-14", 7.06)],
      [{ symbol: "SKYD", date: "2026-10-14", factor: 2 }],
    );
    assert.equal(skyd[0]?.action, "already-reflected");
    assert.equal(historyEligibility("MNST"), "BLOCKED");
    assert.equal(historyEligibility("BNY"), "BLOCKED");
    assert.equal(historyEligibility("SPCX"), "BLOCKED");
    assert.equal(historyEligibility("SKYD"), "BLOCKED");
  });

  it("detects mixed pre-split and post-split closes", () => {
    assert.equal(hasSplitSizedDiscontinuity([755.16, 79.24, 91.85]), true);
    assert.equal(hasSplitSizedDiscontinuity([755.16 / 8, 79.24, 91.85]), false);
  });
});

describe("X5.34 per-share metrics", () => {
  const quarters = [
    ["2025-10-04", "2026-01-02", "10-Q", "Q2", 5.15],
    ["2026-01-03", "2026-04-03", "10-Q", "Q3", 23.03],
    ["2026-04-04", "2026-07-03", "10-K", "FY", 44.34],
    ["2026-07-04", "2026-10-02", "10-Q", "Q1", 52.6],
  ].map(([start, end, form, fiscalPeriod, value]) =>
    epsFact({
      start: String(start),
      end: String(end),
      form: String(form),
      fiscalPeriod: String(fiscalPeriod),
      value: Number(value),
      filed: "2026-10-30",
    }),
  );

  it("places pre-split SNDK quarterly and TTM EPS on the post-split basis", () => {
    const metrics = calculateMetrics(
      [
        epsFact({ concept: "Revenues", unit: "USD", currency: "USD", value: 1000, start: "2025-07-01", end: "2026-07-03", form: "10-K", fiscalPeriod: "FY" }),
        epsFact({ concept: "NetIncomeLoss", unit: "USD", currency: "USD", value: 400, start: "2025-07-01", end: "2026-07-03", form: "10-K", fiscalPeriod: "FY" }),
        ...quarters,
        epsFact({ concept: "CommonStockSharesOutstanding", unit: "shares", currency: null, value: 142_289_365, start: null, end: "2026-10-26", filed: "2026-10-30", form: "10-Q", fiscalPeriod: "Q1" }),
      ],
      "general",
      [{ date: "2026-11-20", factor: 8 }],
    );
    const ttm = metrics.find((row) => row.metric === "ttm_diluted_eps");
    assert.ok(Math.abs((ttm?.accepted ?? 0) - 15.64) < 1e-9);
    assert.equal(metrics.find((row) => row.metric === "annual_revenue")?.accepted, 1000);
    assert.equal(metrics.find((row) => row.metric === "net_income")?.accepted, 400);
    assert.equal(metrics.find((row) => row.metric === "shares_outstanding")?.accepted, 142_289_365 * 8);
    assert.equal((91.85 / (ttm?.accepted ?? 1)).toFixed(1), "5.9");
  });

  it("does not adjust ODFL EPS that is already on the post-split basis", () => {
    const odfl = [
      ["2025-10-01", "2025-12-31", 1.1],
      ["2026-01-01", "2026-03-31", 1.2],
      ["2026-04-01", "2026-06-30", 1.3],
      ["2026-07-01", "2026-09-30", 1.4],
    ].map(([start, end, value]) =>
      epsFact({
        ticker: "ODFL",
        start: String(start),
        end: String(end),
        value: Number(value),
        filed: "2026-11-04",
      }),
    );
    const metrics = calculateMetrics(
      [
        epsFact({ ticker: "ODFL", concept: "Revenues", unit: "USD", value: 100, start: "2025-01-01", end: "2025-12-31" }),
        ...odfl,
        epsFact({ ticker: "ODFL", concept: "CommonStockSharesOutstanding", unit: "shares", currency: null, value: 200, start: null, end: "2026-09-30", filed: "2026-11-04" }),
      ],
      "general",
      [{ date: "2024-03-28", factor: 2 }],
    );
    assert.equal(metrics.find((row) => row.metric === "ttm_diluted_eps")?.accepted, 5);
    assert.equal(metrics.find((row) => row.metric === "shares_outstanding")?.accepted, 200);
  });

  it("adjusts BYND reverse-split EPS once and suppresses a mixed-basis series", () => {
    const pre = [1, 2, 3, 4].map((value, index) =>
      epsFact({
        ticker: "BYND",
        value,
        start: ["2025-01-01", "2025-04-01", "2025-07-01", "2025-10-01"][index],
        end: ["2025-03-31", "2025-06-30", "2025-09-30", "2025-12-31"][index],
        filed: "2026-02-01",
        form: index === 3 ? "10-K" : "10-Q",
        fiscalPeriod: index === 3 ? "FY" : (`Q${index + 1}` as string),
      }),
    );
    const adjusted = calculateMetrics(
      [epsFact({ ticker: "BYND", concept: "Revenues", unit: "USD", currency: "USD", value: 50, start: "2025-01-01", end: "2025-12-31", form: "10-K", fiscalPeriod: "FY" }), ...pre],
      "general",
      [{ date: "2026-08-14", factor: 1 / 30 }],
    );
    assert.equal(adjusted.find((row) => row.metric === "ttm_diluted_eps")?.accepted, 300);
    assert.equal(adjusted.find((row) => row.metric === "annual_revenue")?.accepted, 50);

    const mixed = normalizePerShareMetrics(
      [
        { concept: "EarningsPerShareDiluted", value: 1, validation_status: "valid", period_end: "2025-03-31", filed: null, method: "discrete_quarter" },
        { concept: "EarningsPerShareDiluted", value: 2, validation_status: "valid", period_end: "2025-06-30", filed: "2026-02-01", method: "discrete_quarter" },
        { concept: "EarningsPerShareDiluted", value: 3, validation_status: "valid", period_end: "2025-09-30", filed: "2026-02-01", method: "discrete_quarter" },
        { concept: "EarningsPerShareDiluted", value: 4, validation_status: "valid", period_end: "2025-12-31", filed: "2026-02-01", method: "discrete_quarter" },
      ],
      [{ date: "2026-08-14", factor: 1 / 30 }],
    );
    assert.equal(mixed.eps, null);
  });

  it("reconstructs SNDK snapshot EPS, P/E, shares, and leaves statement totals unchanged", async () => {
    const snapshot = await buildValidatedSnapshot(
      "SNDK",
      snapshotStore({
        ticker: "SNDK",
        tradingDate: "2026-12-21",
        close: 91.85,
        retrievedAt: "2026-12-22T03:35:01.142Z",
        bars: continuousSndkBars(),
        facts: sndkFacts(),
        actions: [{ action_date: "2026-11-20", factor: 8 }],
        decisions: [{ published_date: "2026-11-20", action: "already-reflected" }],
      }),
    );
    const canonical = scoreCanonicalStoredData({
      ticker: "SNDK",
      price: 91.85,
      bars: continuousSndkBars(),
      coverageGates: true,
      actions: [{ action_date: "2026-11-20", factor: 8 }],
      decisions: [{ published_date: "2026-11-20", action: "already-reflected" }],
    });
    assert.equal(snapshot.eps, canonical.eps);
    assert.equal(snapshot.pe, canonical.pe);
    assert.equal(snapshot.revenue, canonical.revenue);
    assert.equal(snapshot.marketCap, canonical.marketCap);
    assert.notEqual(snapshot.revenue, 1);
    assert.equal(snapshot.cacheRetrievedAt, "2026-12-22T03:35:01.142Z");
    assert.equal(snapshot.price, 91.85);
  });

  it("does not divide a later restated EPS a second time", () => {
    const normalized = normalizePerShareMetrics(
      [
        { concept: "metric:ttm_diluted_eps", value: 15.64, validation_status: "valid", period_end: "2026-10-02", filed: "2026-10-30", limitation: "four discrete quarters placed on the current share basis after a confirmed split" },
      ],
      [{ date: "2026-11-20", factor: 8 }],
    );
    assert.equal(normalized.eps, 15.64);
  });
});

describe("X5.34 momentum and range", () => {
  it("restores the SNDK 52-week range and Momentum after one split adjustment", async () => {
    const bars = continuousSndkBars();
    const snapshot = await buildValidatedSnapshot(
      "SNDK",
      snapshotStore({
        ticker: "SNDK",
        tradingDate: "2026-12-21",
        close: 91.85,
        retrievedAt: "2026-12-22T03:35:01.142Z",
        bars,
        facts: sndkFacts(),
        actions: [{ action_date: "2026-11-20", factor: 8 }],
      }),
    );
    assert.equal(snapshot.yearHigh, 294.2987375);
    assert.equal(snapshot.yearLow, 28.325);
    const position = (91.85 - 28.325) / (294.2987375 - 28.325);
    assert.ok(Math.abs(position - 0.2388) < 0.0002);
    const momentum = scoreSnapshot({ ...snapshot }).pillars.find((pillar) => pillar.label === "Momentum");
    assert.equal(momentum?.score, 24);
  });

  it("keeps mixed SNDK history blocked and keeps a short history from inventing a 52-week range", async () => {
    const mixed = await buildValidatedSnapshot(
      "SNDK",
      snapshotStore({
        ticker: "SNDK",
        tradingDate: "2026-12-21",
        close: 91.85,
        retrievedAt: "2026-12-22T03:35:01.142Z",
        bars: [
          { trading_date: "2025-12-22", high: 226.6, low: 220, close: 226.6 },
          { trading_date: "2026-11-19", high: 760, low: 750, close: 755.16 },
          { trading_date: "2026-11-20", high: 80, low: 78, close: 79.24 },
          { trading_date: "2026-12-21", high: 92, low: 90, close: 91.85 },
        ],
        facts: sndkFacts(),
        actions: [{ action_date: "2026-11-20", factor: 8 }],
      }),
    );
    assert.deepEqual(mixed.history, []);
    assert.equal(mixed.yearLow, null);
    assert.equal(mixed.yearHigh, null);

    const short = yearRange([
      { trading_date: "2026-10-14", high: 8, low: 7, close: 7.06 },
      { trading_date: "2026-12-21", high: 7, low: 6, close: 6.5 },
    ]);
    assert.equal(short.yearLow, null);
    assert.equal(short.yearHigh, null);
    assert.equal(historyEligibility("SKYD"), "BLOCKED");
  });

  it("uses normalized highs and lows after a reverse split", () => {
    const raw = [
      bar("2025-12-20", 0.4, 0.48, 0.32),
      bar("2025-12-22", 0.4, 0.5, 0.3),
      bar("2026-06-22", 0.45, 0.55, 0.35),
      bar("2026-08-10", 0.52, 0.53, 0.5),
      bar("2026-08-11", 12.528, 12.7, 12.2),
      bar("2026-12-21", 13.47, 13.6, 13.1),
    ];
    const rebuilt = rebuildNormalizedHistory(raw, [{ symbol: "BYND", date: "2026-08-11", factor: 1 / 30 }]);
    assert.equal(rebuilt.decisions[0]?.action, "apply");
    const range = yearRange(rebuilt.bars.map((item) => ({ trading_date: item.date, high: item.high, low: item.low, close: item.close })));
    assert.ok((range.yearHigh ?? 0) > 12);
    assert.ok((range.yearLow ?? 0) >= 9);
    assert.equal(rebuilt.bars.at(-1)?.close, 13.47);
  });
});

function continuousSndkBars(): NormalizedBarRow[] {
  return [
    { trading_date: "2025-12-20", high: 32, low: 29, close: 30 },
    { trading_date: "2025-12-22", high: 30, low: 28.325, close: 29 },
    { trading_date: "2026-03-16", high: 42, low: 36, close: 40 },
    { trading_date: "2026-06-22", high: 294.2987375, low: 55, close: 60 },
    { trading_date: "2026-11-19", high: 96, low: 92, close: 94.395 },
    { trading_date: "2026-11-20", high: 80, low: 78, close: 79.24 },
    { trading_date: "2026-12-21", high: 92, low: 90, close: 91.85 },
  ];
}

function sndkFacts(): SecFactRow[] {
  return [
    { ticker: "SNDK", concept: "metric:ttm_diluted_eps", value: 125.12, validation_status: "valid", period_end: "2026-10-02", limitation: null, filed: "2026-10-30" },
    { ticker: "SNDK", concept: "metric:shares_outstanding", value: 142_289_365, validation_status: "valid", period_end: "2026-10-26", limitation: null, filed: "2026-10-30" },
    { ticker: "SNDK", concept: "metric:annual_revenue", value: 7_000_000_000, validation_status: "valid", period_end: "2026-07-03", limitation: null, filed: "2026-08-14" },
    { ticker: "SNDK", concept: "EarningsPerShareDiluted", value: 5.15, validation_status: "valid", period_end: "2026-01-02", limitation: null, filed: "2026-10-30", method: "discrete_quarter" },
    { ticker: "SNDK", concept: "EarningsPerShareDiluted", value: 23.03, validation_status: "valid", period_end: "2026-04-03", limitation: null, filed: "2026-10-30", method: "discrete_quarter" },
    { ticker: "SNDK", concept: "EarningsPerShareDiluted", value: 44.34, validation_status: "valid", period_end: "2026-07-03", limitation: null, filed: "2026-10-30", method: "annual_minus_year_to_date" },
    { ticker: "SNDK", concept: "EarningsPerShareDiluted", value: 52.6, validation_status: "valid", period_end: "2026-10-02", limitation: null, filed: "2026-10-30", method: "discrete_quarter" },
  ];
}

function snapshotStore(options: {
  ticker?: string;
  tradingDate: string;
  close: number;
  retrievedAt: string | null;
  bars?: NormalizedBarRow[];
  facts?: SecFactRow[];
  actions?: Array<{ action_date: string; factor: number }>;
  decisions?: Array<{ published_date: string; action: string }>;
}): ValidatedStore {
  const ticker = options.ticker ?? "AAPL";
  return {
    async getLatestPrice() {
      return {
        ticker,
        trading_date: options.tradingDate,
        close: options.close,
        currency: "USD",
        exchange: "XNAS",
        validation_status: "valid",
        retrieved_at: options.retrievedAt,
      };
    },
    async getNormalizedBars() {
      return options.bars ?? [
        { trading_date: "2025-12-20", high: 200, low: 180, close: 190 },
        { trading_date: "2026-12-21", high: 195, low: 185, close: options.close },
      ];
    },
    async getSecFacts() {
      return options.facts ?? [
        { ticker, concept: "metric:ttm_diluted_eps", value: 2, validation_status: "valid", period_end: "2026-09-30", limitation: null, filed: "2026-10-30" },
      ];
    },
    async getCorporateActions() {
      return options.actions ?? [];
    },
    async getNormalizationDecisions() {
      return options.decisions ?? [];
    },
  };
}

void confirmedSplitEvents;
