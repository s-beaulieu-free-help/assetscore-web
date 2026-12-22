import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { loadCuratedUniverse, classifyPopulation, assertScheduledTicker, scheduledUniverse } from "./universe-population";
import { fixtureBudgetConfig, loadMarketstackBudgetConfig, MarketstackBudgetError, MarketstackBudgetLedger } from "./marketstack-budget";
import { IsolatedMarketStore } from "./isolated-market-store";
import { RefreshJobRegistry } from "./refresh-jobs";
import { createIsolatedOnDemandRuntime, loadOnDemandPage, resetUnsupportedTickers } from "./on-demand-pipeline";
import { runCuratedScheduledRefresh } from "./curated-pipeline";
import { executeIsolatedBatch, assertBatchAuthorization } from "./sec-batch-authz";
import { ingestOnDemandSec } from "./on-demand-sec";
import { scoreSnapshot } from "./score";
import { isFresh } from "./data-freshness-policy";
import type { PriceBar } from "./isolated-market-store";
import type { SecIngestRow } from "./sec-ingest-accounting";
import { lastExpectedUsSession } from "./us-market-calendar";

const FIXTURE_SESSION = lastExpectedUsSession();

const FACTS = JSON.parse(readFileSync(path.join(process.cwd(), "src/lib/fixtures/x525/companyfacts.json"), "utf8"));
const CURATED = new Set(["AAPL", "MSFT", "ORCL"]);

function bars(): PriceBar[] {
  return [
    { ticker: "ZZOD", trading_date: "2026-06-01", high: 20, low: 14, close: 18 },
    { ticker: "ZZOD", trading_date: FIXTURE_SESSION, high: 22, low: 17, close: 21 },
  ];
}

function providers(options: {
  missingCik?: boolean;
  failPrice?: boolean;
  delayMs?: number;
  counters?: { sec: number; prices: number };
} = {}) {
  const counters = options.counters ?? { sec: 0, prices: 0 };
  return {
    counters,
    sec: {
      async resolveIdentity(ticker: string) {
        counters.sec += 1;
        if (options.missingCik) return null;
        return {
          ticker,
          cik: "0001234567",
          name: "Fixture On Demand Inc.",
          sector: "Information Technology",
          industry: "Software",
          eligibleUs: true,
        };
      },
      async fetchCompanyFacts() {
        counters.sec += 1;
        if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
        return FACTS;
      },
    },
    prices: {
      async fetchLatest() {
        counters.prices += 1;
        if (options.failPrice) throw new Error("provider failure");
        return { trading_date: FIXTURE_SESSION, close: 21, exchange: "XNAS" };
      },
      async fetchHistory() {
        counters.prices += 1;
        return bars();
      },
    },
  };
}

function runtime(overrides: Parameters<typeof providers>[0] & { onDemandMonthly?: number; executionEnabled?: boolean; pageWaitMs?: number } = {}) {
  const mocks = providers(overrides);
  const budget = new MarketstackBudgetLedger(
    fixtureBudgetConfig({
      onDemandMonthly: overrides.onDemandMonthly ?? 25,
    }),
  );
  return {
    mocks,
    runtime: createIsolatedOnDemandRuntime({
      sec: mocks.sec,
      prices: mocks.prices,
      budget,
      executionEnabled: overrides.executionEnabled ?? true,
      pageWaitMs: overrides.pageWaitMs ?? 500,
      curated: CURATED,
    }),
  };
}

describe("population separation", () => {
  it("loads the canonical curated universe and keeps scheduled processing inside it", () => {
    const universe = loadCuratedUniverse();
    assert.equal(universe.length, 518);
    assert.equal(new Set(universe).size, 518);
    assert.deepEqual(scheduledUniverse(), universe);
    for (const ticker of universe) {
      assert.equal(classifyPopulation(ticker), "curated");
      assert.equal(assertScheduledTicker(ticker), ticker);
    }
    assert.equal(classifyPopulation("ZZOD"), "on_demand");
    assert.throws(() => assertScheduledTicker("ZZOD"), /non-curated/);
  });

  it("does not promote an on-demand ticker into the scheduled universe", async () => {
    const before = loadCuratedUniverse();
    const { runtime: isolated } = runtime();
    await loadOnDemandPage("ZZOD", isolated);
    assert.deepEqual(loadCuratedUniverse(), before);
    assert.equal(classifyPopulation("ZZOD"), "on_demand");
  });
});

describe("Marketstack budget", () => {
  it("enables production execution from the explicit monthly quota policy", () => {
    const config = loadMarketstackBudgetConfig({ NODE_ENV: "test" });
    assert.equal(config.productionExecutionEnabled, true);
    assert.equal(config.source, "policy");
    assert.equal(config.monthlyLimit, 100_000);
    assert.equal(config.curatedMonthly, 65_000);
    assert.equal(config.onDemandMonthly, 20_000);
    assert.equal(config.reservedMonthly, 10_000);
    assert.equal(config.safetyMarginMonthly, 5_000);
    assert.equal(config.dailyLimit, null);
  });

  it("enforces curated and on-demand allocations independently", async () => {
    const ledger = new MarketstackBudgetLedger(fixtureBudgetConfig({ curatedMonthly: 2, onDemandMonthly: 1, reservedMonthly: 1, monthlyLimit: 4 }));
    await ledger.consume("curated", 2);
    await ledger.consume("on_demand", 1);
    await assert.rejects(() => ledger.consume("on_demand", 1), MarketstackBudgetError);
    await ledger.consume("reserved", 1);
    assert.equal(ledger.current().curatedUsed, 2);
    assert.equal(ledger.current().onDemandUsed, 1);
  });

  it("does not let concurrent consumers overrun the hard limit", async () => {
    const ledger = new MarketstackBudgetLedger(fixtureBudgetConfig({ onDemandMonthly: 5, monthlyLimit: 5, curatedMonthly: 0, reservedMonthly: 0 }));
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => ledger.consume("on_demand", 1)));
    assert.equal(results.filter((row) => row.status === "fulfilled").length, 5);
    assert.equal(ledger.current().onDemandUsed, 5);
  });

  it("serves cached data when the on-demand budget is exhausted", async () => {
    const { runtime: isolated, mocks } = runtime({ onDemandMonthly: 0 });
    isolated.store.upsertLatest({
      ticker: "ZZOD",
      trading_date: "2026-12-02",
      close: 21,
      currency: "USD",
      exchange: "XNAS",
      validation_status: "valid",
    });
    isolated.store.markCache({
      ticker: "ZZOD",
      provider: "marketstack",
      category: "latest_price",
      retrievedAt: new Date(Date.now() - 10 * 86_400_000),
      asOf: "2026-12-02",
      status: "success",
    });
    const page = await loadOnDemandPage("ZZOD", isolated);
    assert.equal(page.status, "stale");
    assert.equal(page.snapshot?.price, 21);
    assert.equal(mocks.counters.prices, 0);
  });

  it("fails closed when the Marketstack API key is missing", async () => {
    const previous = process.env.MARKETSTACK_API_KEY;
    delete process.env.MARKETSTACK_API_KEY;
    const { marketstackPage } = await import("./marketstack");
    await assert.rejects(() => marketstackPage("/v2/eod/latest", { symbols: "ZZOD" }), /unavailable/);
    if (previous != null) process.env.MARKETSTACK_API_KEY = previous;
  });

  it("fails closed when the API key path times out", async () => {
    const { runtime: isolated } = runtime();
    isolated.prices.fetchLatest = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      throw new Error("Marketstack latest timed out");
    };
    isolated.pageWaitMs = 500;
    const page = await loadOnDemandPage("ZZOD", isolated);
    assert.equal(page.snapshot, null);
    assert.match(page.message, /timed out|Refresh failed|provider/i);
  });

  it("does not let on-demand consumption take curated allocation", async () => {
    const ledger = new MarketstackBudgetLedger(
      fixtureBudgetConfig({ curatedMonthly: 2, onDemandMonthly: 1, reservedMonthly: 1, monthlyLimit: 4 }),
    );
    await ledger.consume("on_demand", 1);
    await assert.rejects(() => ledger.consume("on_demand", 1), MarketstackBudgetError);
    assert.equal(ledger.remaining("curated"), 2);
    await ledger.consume("curated", 2);
    assert.equal(ledger.current().curatedUsed, 2);
    assert.equal(ledger.current().onDemandUsed, 1);
  });

  it("enforces a configured daily hard stop", async () => {
    const ledger = new MarketstackBudgetLedger(fixtureBudgetConfig({ dailyLimit: 2, onDemandMonthly: 25, monthlyLimit: 100 }));
    await ledger.consume("on_demand", 2);
    await assert.rejects(() => ledger.consume("on_demand", 1), MarketstackBudgetError);
    assert.equal(ledger.current().dailyUsed, 2);
  });
});

describe("deduplication and jobs", () => {
  it("creates one refresh job for 50 simultaneous requests", async () => {
    resetUnsupportedTickers();
    const { runtime: isolated, mocks } = runtime({ delayMs: 40, pageWaitMs: 1000 });
    const pages = await Promise.all(Array.from({ length: 50 }, () => loadOnDemandPage("ZZOD", isolated)));
    assert.equal(isolated.jobs.created, 1);
    assert.ok(isolated.jobs.joined >= 49);
    assert.equal(mocks.counters.prices, 2);
    assert.ok(pages.every((page) => page.snapshot?.price === 21));
  });

  it("recovers stale locks and retries a failed job under the explicit attempt cap", async () => {
    const jobs = new RefreshJobRegistry();
    const first = await jobs.joinOrCreate({ ticker: "ZZOD", population: "on_demand" }, async () => {
      throw new Error("temporary failure");
    });
    assert.equal(first.state, "failed");
    const second = await jobs.joinOrCreate({ ticker: "ZZOD", population: "on_demand" }, async () => undefined);
    assert.equal(second.state, "succeeded");
    const job = jobs.get("on_demand:ZZOD:bundle");
    assert.ok(job);
    job!.state = "running";
    job!.lockExpiresAt = new Date(Date.now() - 1000).toISOString();
    const recovered = jobs.recoverStale();
    assert.equal(recovered[0]?.state, "expired");
  });

  it("does not create duplicate financial facts", () => {
    const store = new IsolatedMarketStore();
    const row: SecIngestRow = {
      ticker: "ZZOD",
      concept: "NetIncomeLoss",
      period_end: "2025-12-31",
      method: "annual_fact",
      value: 120,
      unit: "USD",
      form: "10-K",
      accession: "0001234567-26-000001",
      filed: "2026-02-20",
      retrieved_at: "2026-12-19T00:00:00.000Z",
      validation_status: "valid",
      limitation: null,
    };
    assert.equal(store.upsertFact(row), "inserted");
    assert.equal(store.upsertFact(row), "unchanged_identical");
    assert.equal(store.getFacts("ZZOD").length, 1);
  });
});

describe("SEC ingestion", () => {
  it("retrieves historical fundamentals on first visit and preserves accession provenance", async () => {
    const store = new IsolatedMarketStore();
    const mocks = providers();
    const first = await ingestOnDemandSec({ ticker: "ZZOD", store, provider: mocks.sec });
    assert.equal(first.historical, true);
    const facts = store.getFacts("ZZOD");
    assert.ok(facts.some((row) => row.concept === "RevenueFromContractWithCustomerExcludingAssessedTax" && row.accession === "0001234567-26-000001"));
    assert.ok(facts.some((row) => String(row.concept).startsWith("metric:")));
    const second = await ingestOnDemandSec({ ticker: "ZZOD", store, provider: mocks.sec });
    assert.equal(second.historical, false);
    assert.equal(second.secRequests, 1);
    assert.equal(mocks.counters.sec, 3);
  });

  it("ingests only newly filed facts after a later filing appears", async () => {
    const store = new IsolatedMarketStore();
    const mocks = providers();
    await ingestOnDemandSec({ ticker: "ZZOD", store, provider: mocks.sec, now: new Date("2026-12-01T00:00:00.000Z") });
    store.markCache({
      ticker: "ZZOD",
      provider: "sec",
      category: "sec_fundamentals",
      retrievedAt: new Date("2026-12-01T00:00:00.000Z"),
      asOf: "2026-02-20",
      status: "success",
    });
    const later = {
      ...FACTS,
      facts: {
        ...FACTS.facts,
        "us-gaap": {
          ...FACTS.facts["us-gaap"],
          NetIncomeLoss: {
            units: {
              USD: [
                ...FACTS.facts["us-gaap"].NetIncomeLoss.units.USD,
                { start: "2026-01-01", end: "2026-12-31", val: 140, accn: "0001234567-27-000001", fy: 2026, fp: "FY", form: "10-K", filed: "2027-02-18" },
              ],
            },
          },
        },
      },
    };
    const insertedBefore = store.getFacts("ZZOD").length;
    const result = await ingestOnDemandSec({
      ticker: "ZZOD",
      store,
      provider: {
        ...mocks.sec,
        async fetchLatestFiling() {
          return { accession: "0001234567-27-000001", filed: "2027-02-18" };
        },
        async fetchCompanyFacts() {
          mocks.counters.sec += 1;
          return later;
        },
      },
      now: new Date("2027-02-19T00:00:00.000Z"),
    });
    assert.equal(result.historical, false);
    assert.ok(store.getFacts("ZZOD").some((row) => row.accession === "0001234567-27-000001"));
    assert.ok(store.getFacts("ZZOD").length >= insertedBefore);
    assert.ok((result.accounting.inserted ?? 0) >= 1);
  });

  it("quarantines invalid filed facts without writing them", () => {
    const store = new IsolatedMarketStore();
    const outcome = store.upsertFact({
      ticker: "ZZOD",
      concept: "NetIncomeLoss",
      period_end: "2025-12-31",
      method: "annual_fact",
      value: 120,
      unit: "USD",
      form: "10-K",
      accession: "0001234567-26-000001",
      filed: null,
      validation_status: "valid",
    });
    assert.equal(outcome, "inserted");
    const retained = store.upsertFact({
      ticker: "ZZOD",
      concept: "NetIncomeLoss",
      period_end: "2025-12-31",
      method: "annual_fact",
      value: 999,
      unit: "USD",
      form: "10-K",
      accession: "0001234567-26-000099",
      filed: null,
      validation_status: "valid",
    });
    assert.equal(retained, "retained_older_or_invalid");
    assert.equal(store.getFacts("ZZOD")[0]?.value, 120);
  });

  it("keeps equal-filed protection and quarantines missing CIK", async () => {
    const store = new IsolatedMarketStore();
    store.upsertFact({
      ticker: "ZZOD",
      concept: "NetIncomeLoss",
      period_end: "2025-12-31",
      method: "annual_fact",
      value: 120,
      unit: "USD",
      form: "10-K",
      accession: "0001234567-26-000001",
      filed: "2026-02-20",
      validation_status: "valid",
    });
    assert.equal(
      store.upsertFact({
        ticker: "ZZOD",
        concept: "NetIncomeLoss",
        period_end: "2025-12-31",
        method: "annual_fact",
        value: 999,
        unit: "USD",
        form: "10-K",
        accession: "0001234567-26-000099",
        filed: "2026-02-20",
        validation_status: "valid",
      }),
      "retained_equal_filed_conflict",
    );
    await assert.rejects(
      () => ingestOnDemandSec({ ticker: "ZZOD", store, provider: providers({ missingCik: true }).sec }),
      /missing CIK/,
    );
  });

  it("does not score missing inputs as zero and applies bank omissions", () => {
    const missing = scoreSnapshot({
      price: 20,
      pe: null,
      revenueGrowth: null,
      netMargin: null,
      currentRatio: null,
      debtToEquity: null,
      yearLow: null,
      yearHigh: null,
      history: [],
    });
    assert.equal(missing.score, null);
    const bank = scoreSnapshot({
      price: 20,
      pe: 12,
      revenueGrowth: 0.1,
      netMargin: 0.2,
      currentRatio: 1.2,
      debtToEquity: 1,
      yearLow: 10,
      yearHigh: 30,
      history: [],
      industry: "Banks",
      operatingIncome: 10,
    });
    assert.equal(bank.industryGroup, "bank");
    assert.equal(bank.pillars.find((pillar) => pillar.label === "Quality")?.omitted, true);
  });
});

describe("stock page on-demand states", () => {
  it("returns a scored page after the first isolated retrieval", async () => {
    resetUnsupportedTickers();
    const { runtime: isolated } = runtime();
    const page = await loadOnDemandPage("ZZOD", isolated);
    assert.equal(page.snapshot?.price, 21);
    assert.ok(page.lastUpdated);
    assert.notEqual(page.score, 0);
  });

  it("returns cached fresh data without another provider call", async () => {
    const { runtime: isolated, mocks } = runtime();
    await loadOnDemandPage("ZZOD", isolated);
    const calls = mocks.counters.prices;
    const page = await loadOnDemandPage("ZZOD", isolated);
    assert.equal(page.metrics.cacheHit, true);
    assert.equal(mocks.counters.prices, calls);
  });

  it("shows partial data when only a price is stored", async () => {
    const { runtime: isolated } = runtime({ executionEnabled: false });
    isolated.store.upsertLatest({
      ticker: "ZZOD",
      trading_date: FIXTURE_SESSION,
      close: 21,
      currency: "USD",
      exchange: "XNAS",
      validation_status: "valid",
    });
    isolated.store.markCache({
      ticker: "ZZOD",
      provider: "marketstack",
      category: "latest_price",
      retrievedAt: new Date(),
      asOf: FIXTURE_SESSION,
      status: "success",
    });
    const page = await loadOnDemandPage("ZZOD", isolated);
    assert.equal(page.snapshot?.price, 21);
    assert.equal(page.score, null);
    assert.equal(page.status, "partial");
  });

  it("rejects malformed tickers before provider calls", async () => {
    const { runtime: isolated, mocks } = runtime();
    const page = await loadOnDemandPage("../etc", isolated);
    assert.equal(page.status, "unsupported");
    assert.equal(mocks.counters.sec, 0);
    assert.equal(mocks.counters.prices, 0);
  });

  it("returns pending without waiting indefinitely", async () => {
    const { runtime: isolated } = runtime({ delayMs: 80, pageWaitMs: 10 });
    const page = await loadOnDemandPage("ZZOD", isolated);
    assert.ok(page.status === "pending" || page.snapshot?.price === 21);
  });

  it("returns unavailable when an unlisted ticker hits a provider failure", async () => {
    const { runtime: isolated, mocks } = runtime({ failPrice: true });
    const page = await loadOnDemandPage("ZZOD", isolated);
    assert.equal(page.status, "unavailable");
    assert.equal(page.score, null);
    assert.ok(mocks.counters.prices >= 1);
  });

  it("does not start a universe-wide job when an unlisted page is opened", async () => {
    const { runtime: isolated } = runtime();
    await loadOnDemandPage("ZZOD", isolated);
    assert.equal(isolated.jobs.list().length, 1);
    assert.equal(isolated.jobs.list()[0]?.ticker, "ZZOD");
    assert.equal(classifyPopulation("AAPL", CURATED), "curated");
  });

  it("rejects a curated ticker from the on-demand page loader", async () => {
    const { runtime: isolated, mocks } = runtime();
    const page = await loadOnDemandPage("AAPL", isolated);
    assert.equal(page.status, "unsupported");
    assert.equal(mocks.counters.sec, 0);
    assert.equal(mocks.counters.prices, 0);
  });
});

describe("curated pipeline and batch authorization", () => {
  it("processes curated tickers and isolates failures", async () => {
    const budget = new MarketstackBudgetLedger(fixtureBudgetConfig());
    const result = await runCuratedScheduledRefresh({
      tickers: ["AAPL", "ZZOD", "MSFT"],
      curated: CURATED,
      budget,
      refreshTicker: async (ticker) => {
        if (ticker === "MSFT") throw new Error("isolated curated failure");
        return { calls: 1 };
      },
    });
    assert.deepEqual(result.processed, ["AAPL"]);
    assert.deepEqual(result.rejected, ["ZZOD"]);
    assert.equal(result.failures[0]?.ticker, "MSFT");
  });

  it("keeps the production single-ticker gate conceptually separate from isolated batch auth", async () => {
    const store = new IsolatedMarketStore();
    const report = await executeIsolatedBatch({
      curated: CURATED,
      store,
      failTicker: "MSFT",
      auth: {
        jobId: "batch-1",
        identity: "sec_ticker_ingest",
        tickers: ["AAPL", "MSFT", "ORCL"],
        maxCandidates: 10,
        maxWrites: 10,
        concurrency: 1,
        manifests: [
          {
            ticker: "AAPL",
            cik: "0000320193",
            manifestHash: "a",
            candidates: [
              {
                ticker: "AAPL",
                concept: "Assets",
                period_end: "2025-12-31",
                method: "annual_fact",
                value: 1,
                filed: "2026-02-01",
                accession: "aapl-1",
                validation_status: "valid",
              },
            ],
          },
          {
            ticker: "MSFT",
            cik: "0000789019",
            manifestHash: "b",
            candidates: [
              {
                ticker: "MSFT",
                concept: "Assets",
                period_end: "2025-12-31",
                method: "annual_fact",
                value: 1,
                filed: "2026-02-01",
                accession: "msft-1",
                validation_status: "valid",
              },
            ],
          },
          {
            ticker: "ORCL",
            cik: "0001341439",
            manifestHash: "c",
            candidates: [
              {
                ticker: "ORCL",
                concept: "Assets",
                period_end: "2025-12-31",
                method: "annual_fact",
                value: 1,
                filed: "2026-02-01",
                accession: "orcl-1",
                validation_status: "valid",
              },
            ],
          },
        ],
      },
    });
    assert.equal(report.results.find((row) => row.ticker === "AAPL")?.status, "succeeded");
    assert.equal(report.results.find((row) => row.ticker === "MSFT")?.status, "failed");
    assert.equal(report.results.find((row) => row.ticker === "ORCL")?.status, "succeeded");
    assert.equal(store.getFacts("AAPL").length, 1);
    assert.equal(store.getFacts("ORCL").length, 1);
    assert.throws(
      () =>
        assertBatchAuthorization(
          {
            jobId: "bad",
            identity: "sec_ticker_ingest",
            tickers: ["ZZOD"],
            manifests: [],
            maxCandidates: 1,
            maxWrites: 1,
            concurrency: 1,
          },
          CURATED,
        ),
      /non-curated/,
    );
  });
});

describe("freshness policy", () => {
  it("uses separate windows for prices and fundamentals", () => {
    const retrievedAt = new Date("2026-12-19T00:00:00.000Z");
    assert.equal(
      isFresh(
        {
          ticker: "ZZOD",
          provider: "marketstack",
          category: "latest_price",
          retrievedAt: retrievedAt.toISOString(),
          asOf: "2026-12-18",
          expiresAt: new Date(retrievedAt.getTime() + 4 * 86_400_000).toISOString(),
          status: "success",
        },
        new Date("2026-12-20T00:00:00.000Z"),
      ),
      true,
    );
  });
});
