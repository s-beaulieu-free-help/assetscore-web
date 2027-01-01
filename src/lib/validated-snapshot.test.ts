import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { scoreSnapshot } from "./score";
import {
  barHistorySinceDate,
  BAR_HISTORY_LOOKBACK_MONTHS,
  buildValidatedSnapshot,
  type NormalizedBarRow,
  type SecFactRow,
  type ValidatedStore,
  ValidatedSnapshotError,
} from "./validated-snapshot";
import { acceptSecDebt, fieldEligibility, reproducibleDebtTickers } from "./data-eligibility";
import { activateFilesystemEvidenceStoreForTests } from "./m5-test-evidence";

activateFilesystemEvidenceStoreForTests();

function fact(concept: string, value: number, period_end = "2024-12-31"): SecFactRow {
  return {
    ticker: "AAPL",
    concept: `metric:${concept}`,
    value,
    validation_status: "valid",
    period_end,
    limitation: null,
  };
}

function bars(): NormalizedBarRow[] {
  return [
    { trading_date: "2025-12-01", high: 12, low: 9, close: 10 },
    { trading_date: "2025-12-02", high: 13, low: 10, close: 11 },
    { trading_date: "2026-06-01", high: 20, low: 14, close: 18 },
    { trading_date: "2026-12-02", high: 22, low: 17, close: 21 },
  ];
}

function store(overrides: Partial<{
  latestClose: number | null;
  facts: SecFactRow[];
  bars: NormalizedBarRow[];
  ticker: string;
}> = {}): ValidatedStore {
  const ticker = overrides.ticker ?? "AAPL";
  return {
    async getLatestPrice(symbol) {
      assert.equal(symbol, ticker);
      if (overrides.latestClose == null) return null;
      return {
        ticker,
        trading_date: "2026-12-02",
        close: overrides.latestClose,
        currency: "USD",
        exchange: "XNAS",
        validation_status: "valid",
      };
    },
    async getNormalizedBars(symbol, sinceDate) {
      assert.equal(symbol, ticker);
      if (sinceDate) assert.match(sinceDate, /^\d{4}-\d{2}-\d{2}$/);
      const rows = overrides.bars ?? bars();
      return sinceDate ? rows.filter((row) => row.trading_date >= sinceDate) : rows;
    },
    async getSecFacts(symbol) {
      assert.equal(symbol, ticker);
      return overrides.facts ?? [
        fact("revenue_growth", 0.12),
        fact("net_margin", 0.25),
        fact("current_ratio", 1.4),
        fact("debt_to_equity", 1.5),
        fact("annual_revenue", 1000),
        fact("operating_income", 200),
        fact("shareholders_equity", 500),
        fact("ttm_diluted_eps", 2),
        fact("shares_outstanding", 100),
      ];
    },
  };
}

describe("buildValidatedSnapshot", () => {
  it("builds a snapshot that scores through the existing pipeline", async () => {
    const debtTicker = reproducibleDebtTickers()[0];
    const snapshot = await buildValidatedSnapshot(
      debtTicker,
      store({
        ticker: debtTicker,
        latestClose: 21,
        facts: [
          { ...fact("revenue_growth", 0.12), ticker: debtTicker },
          { ...fact("net_margin", 0.25), ticker: debtTicker },
          { ...fact("current_ratio", 1.4), ticker: debtTicker },
          { ...fact("debt_to_equity", 0.4), ticker: debtTicker },
          { ...fact("annual_revenue", 1000), ticker: debtTicker },
          { ...fact("operating_income", 200), ticker: debtTicker },
          { ...fact("shareholders_equity", 500), ticker: debtTicker },
          { ...fact("ttm_diluted_eps", 2), ticker: debtTicker },
          { ...fact("shares_outstanding", 100), ticker: debtTicker },
        ],
      }),
    );
    assert.equal(snapshot.symbol, debtTicker);
    assert.equal(snapshot.price, 21);
    assert.notEqual(snapshot.pe, 10.5);
    assert.notEqual(snapshot.debtToEquity, 0.4);
    assert.ok(snapshot.history.length > 0);
    const scored = scoreSnapshot({ ...snapshot });
    assert.equal(scored.methodologyVersion, "5");
    assert.ok(scored.pillars.length >= 1);
  });

  it("excludes ineligible SEC debt instead of fabricating a value", async () => {
    assert.equal(fieldEligibility("ABBV", "debt_to_equity"), "BLOCKED");
    assert.equal(acceptSecDebt("ABBV", 1.2), null);
    const snapshot = await buildValidatedSnapshot(
      "ABBV",
      store({
        ticker: "ABBV",
        latestClose: 50,
        facts: [
          { ...fact("debt_to_equity", 1.2), ticker: "ABBV" },
          { ...fact("revenue_growth", 0.05), ticker: "ABBV" },
          { ...fact("net_margin", 0.1), ticker: "ABBV" },
          { ...fact("current_ratio", 1.1), ticker: "ABBV" },
          { ...fact("ttm_diluted_eps", 5), ticker: "ABBV" },
        ],
      }),
    );
    assert.equal(snapshot.debtToEquity, null);
  });

  it("clears history for blocked tickers", async () => {
    const snapshot = await buildValidatedSnapshot(
      "FDX",
      store({
        ticker: "FDX",
        latestClose: 40,
        facts: [{ ...fact("ttm_diluted_eps", 4), ticker: "FDX" }],
      }),
    );
    assert.deepEqual(snapshot.history, []);
    assert.equal(snapshot.yearLow, null);
    assert.equal(snapshot.yearHigh, null);
    assert.equal(snapshot.price, 40);
  });

  it("fails closed when latest price is missing", async () => {
    await assert.rejects(
      () => buildValidatedSnapshot("AAPL", store({ latestClose: null })),
      (error: unknown) => {
        assert.ok(error instanceof ValidatedSnapshotError);
        assert.equal(error.code, "latest-price-invalid");
        return true;
      },
    );
  });

  it("fails closed for unavailable latest-price eligibility", async () => {
    await assert.rejects(
      () =>
        buildValidatedSnapshot(
          "ZZNOPE",
          store({
            ticker: "ZZNOPE",
            latestClose: 10,
          }),
        ),
      (error: unknown) => {
        assert.ok(error instanceof ValidatedSnapshotError);
        assert.equal(error.code, "latest-price-unavailable");
        return true;
      },
    );
  });

  it("does not use invalid SEC validation_status rows", async () => {
    const snapshot = await buildValidatedSnapshot(
      "AAPL",
      store({
        latestClose: 21,
        facts: [
          {
            ticker: "AAPL",
            concept: "metric:revenue_growth",
            value: 0.99,
            validation_status: "rejected",
            period_end: "2024-12-31",
            limitation: null,
          },
          fact("ttm_diluted_eps", 2),
        ],
      }),
    );
    assert.notEqual(snapshot.revenueGrowth, 0.99);
  });

  it("loads bars and SEC facts concurrently after the latest price", async () => {
    const order: string[] = [];
    const concurrent: ValidatedStore = {
      async getLatestPrice() {
        order.push("price-start");
        order.push("price-end");
        return {
          ticker: "AAPL",
          trading_date: "2026-12-02",
          close: 21,
          currency: "USD",
          exchange: "XNAS",
          validation_status: "valid",
        };
      },
      async getNormalizedBars(_ticker, sinceDate) {
        order.push("bars-start");
        assert.equal(sinceDate, barHistorySinceDate());
        await new Promise((resolve) => setTimeout(resolve, 40));
        order.push("bars-end");
        return bars();
      },
      async getSecFacts() {
        order.push("sec-start");
        await new Promise((resolve) => setTimeout(resolve, 40));
        order.push("sec-end");
        return [fact("ttm_diluted_eps", 2)];
      },
    };
    await buildValidatedSnapshot("AAPL", concurrent);
    assert.deepEqual(order.slice(0, 2), ["price-start", "price-end"]);
    assert.ok(order.indexOf("bars-start") < order.indexOf("sec-end"));
    assert.ok(order.indexOf("sec-start") < order.indexOf("bars-end"));
  });
});

describe("barHistorySinceDate", () => {
  it("returns an ISO date about 18 months before asOf", () => {
    const since = barHistorySinceDate(new Date("2026-12-17T00:00:00Z"));
    assert.match(since, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(BAR_HISTORY_LOOKBACK_MONTHS, 18);
    assert.ok(since < "2025-07-01");
    assert.ok(since > "2025-04-01");
  });
});
