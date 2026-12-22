import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { annualStatementDate, isIsoPeriodDate } from "./annual-statement-date";
import { buildStockPage, type FmpSnapshot } from "./fmp";
import { metricRowsFromFacts } from "./on-demand-sec";
import { priceCacheIsFresh, quoteCoversLatestSession, quoteMarketDate } from "./on-demand-quote";
import { loadSharedOnDemandPage, type SharedRefreshProviders } from "./shared-on-demand";
import type { CoordinationClient, RefreshType, SharedCacheRow } from "./shared-coordination";
import { lastExpectedUsSession } from "./us-market-calendar";

const NOW = new Date("2026-12-22T12:00:00.000Z");
const FIXTURE_FACTS = JSON.parse(readFileSync(path.join(process.cwd(), "src/lib/fixtures/x525/companyfacts.json"), "utf8"));

function snapshot(overrides: Partial<FmpSnapshot> = {}): FmpSnapshot {
  return {
    symbol: "ZZOD",
    companyName: "Fixture On Demand Inc.",
    exchange: "XNAS",
    price: 6.86,
    change: 0,
    marketCap: null,
    pe: null,
    annualPe: null,
    revenue: 275_496_000,
    revenueGrowth: -0.15,
    netMargin: 0.2,
    currentRatio: 1.5,
    debtToEquity: 0.4,
    operatingIncome: -10,
    eps: 1,
    shareholdersEquity: 100,
    volume: null,
    yearLow: 1,
    yearHigh: 10,
    sector: "Consumer Defensive",
    industry: "Packaged Foods",
    isEtf: false,
    statementDate: null,
    fetchedAt: "2026-12-22T12:23:52.508Z",
    history: [
      { date: "2026-12-17", price: 6.7 },
      { date: "2026-12-18", price: 6.86 },
    ],
    ...overrides,
  };
}

function memoryStore(seed: SharedCacheRow): CoordinationClient & { row: SharedCacheRow } {
  const state = { row: seed, fencing: 1 };
  return {
    get row() {
      return state.row;
    },
    operations: { db: 0 },
    async readCache() {
      return state.row;
    },
    async reserveQuota() {
      return { id: "00000000-0000-4000-8000-000000000001", status: "reserved", period_key: "2026-12", reserved_count: 1, duplicate: false };
    },
    async finalizeQuota() {
      return { id: "00000000-0000-4000-8000-000000000001", status: "consumed" };
    },
    async reconcileQuota() {
      return { id: "00000000-0000-4000-8000-000000000001", status: "reconciled", actual_count: 1 };
    },
    async readUsage() {
      return { period_key: "2026-12", pipelines: [] };
    },
    async acquireLease() {
      state.fencing += 1;
      return { acquired: true, owner_token: "owner", fencing_token: state.fencing, job_id: "job" };
    },
    async renewLease() {
      return { renewed: true };
    },
    async releaseLease() {
      return { released: true };
    },
    async commitCache(input) {
      const now = (input.now ?? new Date()).toISOString();
      const scope = String(input.metadata.refreshScope ?? input.refreshType);
      const priceTouched = scope === "bundle" || scope === "price";
      state.row = {
        ...state.row,
        snapshot: input.snapshot,
        availability_state: input.availability,
        refresh_status: "succeeded",
        cache_generation: state.row.cache_generation + 1,
        provider_metadata: input.metadata,
        last_successful_refresh: now,
        last_attempted_refresh: now,
        price_retrieved_at: priceTouched ? now : state.row.price_retrieved_at,
        price_expires_at: priceTouched ? new Date(Date.parse(now) + input.priceTtlMs).toISOString() : state.row.price_expires_at,
        history_retrieved_at: priceTouched ? now : state.row.history_retrieved_at,
        history_expires_at: priceTouched ? new Date(Date.parse(now) + input.priceTtlMs).toISOString() : state.row.history_expires_at,
        fundamentals_retrieved_at: scope === "bundle" || scope === "sec" ? now : state.row.fundamentals_retrieved_at,
        fundamentals_expires_at:
          scope === "bundle" || scope === "sec"
            ? new Date(Date.parse(now) + input.fundamentalsTtlMs).toISOString()
            : state.row.fundamentals_expires_at,
      };
      return { committed: true, cache_generation: state.row.cache_generation };
    },
    async markFailed() {
      state.row = { ...state.row, refresh_status: "failed" };
      return { marked: true };
    },
  };
}

function staleCache(): SharedCacheRow {
  return {
    ticker: "ZZOD",
    fundamentals_retrieved_at: "2026-12-22T12:23:53.294Z",
    fundamentals_expires_at: "2026-12-23T12:23:53.294Z",
    price_retrieved_at: "2026-12-20T13:36:38.157Z",
    price_expires_at: "2026-12-24T13:36:38.157Z",
    history_retrieved_at: "2026-12-20T13:36:38.157Z",
    history_expires_at: "2026-12-24T13:36:38.157Z",
    availability_state: "ready",
    last_successful_refresh: "2026-12-22T12:23:53.294Z",
    last_attempted_refresh: "2026-12-22T12:23:53.294Z",
    refresh_status: "succeeded",
    cache_generation: 2,
    provider_metadata: { refreshScope: "sec", accession: "0001655210-26-000022" },
    snapshot: snapshot({
      priceDate: null,
      providerUpdatedAt: "2026-12-20T13:36:38.157Z",
      cacheRetrievedAt: "2026-12-20T13:36:38.157Z",
      statementDate: null,
    }),
  };
}

function providers(options: {
  latestDate?: string;
  latestClose?: number;
  fail?: boolean;
  statementDate?: string | null;
  eps?: number | null;
  cash?: number | null;
  counters?: { latest: number; history: number; sec: number };
} = {}): SharedRefreshProviders {
  const counters = options.counters ?? { latest: 0, history: 0, sec: 0 };
  return {
    async fetchLatest() {
      counters.latest += 1;
      if (options.fail) throw new Error("provider failure");
      return { trading_date: options.latestDate ?? "2026-12-21", close: options.latestClose ?? 7.52, exchange: "XNAS" };
    },
    async fetchHistory() {
      counters.history += 1;
      if (options.fail) throw new Error("provider failure");
      return [
        { trading_date: "2026-12-18", high: 7, low: 6.5, close: 6.86 },
        { trading_date: options.latestDate ?? "2026-12-21", high: 7.6, low: 7.2, close: options.latestClose ?? 7.52 },
      ];
    },
    async fetchFundamentals() {
      counters.sec += 1;
      return {
        name: "Fixture On Demand Inc.",
        sector: "Consumer Defensive",
        industry: "Packaged Foods",
        revenueGrowth: -0.15,
        netMargin: 0.2,
        currentRatio: 1.5,
        debtToEquity: 0.4,
        eps: options.eps === undefined ? 1 : options.eps,
        shares: 1000,
        accession: "0001655210-26-000022",
        cash: options.cash === undefined ? undefined : options.cash,
        statementDate: options.statementDate ?? null,
      };
    },
  };
}

describe("X5.33 annual statement period dates", () => {
  it("maps the annual period end and ignores filing dates and later TTM ends", () => {
    const rows = metricRowsFromFacts(
      "ZZOD",
      FIXTURE_FACTS,
      { ticker: "ZZOD", cik: "0001234567", name: "Fixture On Demand Inc.", sector: null, industry: null, eligibleUs: true },
      NOW.toISOString(),
    );
    assert.equal(rows.find((row) => row.concept === "metric:annual_revenue")?.period_end, "2025-12-31");
    assert.equal(rows.find((row) => row.concept === "metric:annual_revenue")?.filed, "2026-02-20");
    assert.equal(annualStatementDate(rows), "2025-12-31");
    assert.notEqual(annualStatementDate(rows), "2026-02-20");
    assert.equal(
      annualStatementDate([
        { concept: "metric:annual_revenue", period_end: "2025-12-31", validation_status: "valid" },
        { concept: "metric:operating_income", period_end: "2025-12-31", validation_status: "valid" },
        { concept: "metric:operating_cash_flow", period_end: "2025-12-31", validation_status: "valid" },
        { concept: "metric:ttm_diluted_eps", period_end: "2026-09-26", validation_status: "valid" },
      ]),
      "2025-12-31",
    );
  });

  it("leaves missing and malformed annual period dates undated", () => {
    assert.equal(annualStatementDate([]), null);
    assert.equal(
      annualStatementDate([{ concept: "metric:annual_revenue", period_end: null, validation_status: "valid" }]),
      null,
    );
    assert.equal(
      annualStatementDate([{ concept: "metric:annual_revenue", period_end: "2026-02-20T00:00:00Z", validation_status: "valid" }]),
      null,
    );
    assert.equal(annualStatementDate([{ concept: "metric:annual_revenue", period_end: "2025-13-40", validation_status: "valid" }]), null);
    assert.equal(isIsoPeriodDate("2026-04-09"), true);
    assert.equal(
      annualStatementDate([
        { concept: "metric:annual_revenue", period_end: "2025-12-31", validation_status: "valid" },
        { concept: "metric:operating_cash_flow", period_end: "2024-12-31", validation_status: "valid" },
      ]),
      null,
    );
    const page = buildStockPage(snapshot({ statementDate: "not-a-date" }));
    assert.equal(page.statementDate, null);
    const filed = buildStockPage(snapshot({ statementDate: null }));
    assert.equal(filed.statementDate, null);
  });

  it("does not keep a previous annual date when a fundamentals refresh returns none", async () => {
    const store = memoryStore({
      ...staleCache(),
      snapshot: snapshot({
        priceDate: "2026-12-21",
        statementDate: "2025-12-31",
        history: [{ date: "2026-12-21", price: 7.52 }],
        price: 7.52,
      }),
      price_expires_at: "2026-12-26T12:00:00.000Z",
      history_expires_at: "2026-12-26T12:00:00.000Z",
      fundamentals_expires_at: "2026-12-21T12:00:00.000Z",
    });
    const page = await loadSharedOnDemandPage({
      ticker: "ZZOD",
      store,
      providers: providers({ statementDate: null }),
      stats: { marketstackCalls: 0, secCalls: 0, refreshes: 0 },
      curated: new Set(["AAPL"]),
      now: NOW,
    });
    assert.equal(page.snapshot?.statementDate, null);
    assert.equal(buildStockPage(page.snapshot!).statementDate, null);
  });

  it("persists a mapped annual period date from the shared refresh", async () => {
    const store = memoryStore({
      ...staleCache(),
      snapshot: null,
      price_expires_at: null,
      history_expires_at: null,
      fundamentals_expires_at: null,
      cache_generation: 0,
    });
    const page = await loadSharedOnDemandPage({
      ticker: "ZZOD",
      store,
      providers: providers({ statementDate: "2025-12-31" }),
      stats: { marketstackCalls: 0, secCalls: 0, refreshes: 0 },
      curated: new Set(["AAPL"]),
      now: NOW,
    });
    assert.equal(page.snapshot?.statementDate, "2025-12-31");
    assert.equal(buildStockPage(page.snapshot!).statementDate, "2025-12-31");
  });

  it("does not keep a previous trailing EPS or cash balance when a fundamentals refresh returns none", async () => {
    const store = memoryStore({
      ...staleCache(),
      snapshot: snapshot({
        price: 6.86,
        eps: 68.26,
        pe: 6.86 / 68.26,
        cash: 203_890_000,
        statementDate: "2025-12-31",
      }),
      price_expires_at: "2026-12-26T12:00:00.000Z",
      history_expires_at: "2026-12-26T12:00:00.000Z",
      fundamentals_expires_at: "2026-12-21T12:00:00.000Z",
    });
    const page = await loadSharedOnDemandPage({
      ticker: "ZZOD",
      store,
      providers: providers({ eps: null, cash: null, statementDate: "2025-12-31" }),
      stats: { marketstackCalls: 0, secCalls: 0, refreshes: 0 },
      curated: new Set(["AAPL"]),
      now: NOW,
    });
    assert.equal(page.snapshot?.eps, null);
    assert.equal(page.snapshot?.pe, null);
    assert.equal(page.snapshot?.cash, null);
    assert.equal(buildStockPage(page.snapshot!).metrics.find((metric) => metric.label === "P/E")?.value, "—");
  });
});

describe("X5.33 on-demand quote session freshness", () => {
  it("treats a Dec 18 cached close as stale on the morning of Dec 22", () => {
    assert.equal(lastExpectedUsSession(NOW), "2026-12-21");
    const cached = snapshot();
    assert.equal(quoteMarketDate(cached), "2026-12-18");
    assert.equal(quoteCoversLatestSession(cached, NOW), false);
    assert.equal(
      priceCacheIsFresh(
        {
          snapshot: cached,
          price_expires_at: "2026-12-24T13:36:38.157Z",
          history_expires_at: "2026-12-24T13:36:38.157Z",
        },
        NOW,
      ),
      false,
    );
  });

  it("replaces a TTL-fresh Dec 18 close of 6.86 with a successful Dec 21 close of 7.52", async () => {
    const counters = { latest: 0, history: 0, sec: 0 };
    const store = memoryStore(staleCache());
    const page = await loadSharedOnDemandPage({
      ticker: "ZZOD",
      store,
      providers: providers({ counters, latestDate: "2026-12-21", latestClose: 7.52 }),
      stats: { marketstackCalls: 0, secCalls: 0, refreshes: 0 },
      curated: new Set(["AAPL"]),
      now: NOW,
    });
    assert.equal(counters.latest, 1);
    assert.equal(page.snapshot?.price, 7.52);
    assert.equal(page.snapshot?.priceDate, "2026-12-21");
    assert.notEqual(page.snapshot?.price, 6.86);
    assert.equal(page.stale, false);
    const view = buildStockPage(page.snapshot!);
    assert.equal(view.priceDate, "2026-12-21");
    assert.equal(view.providerUpdatedAt, NOW.toISOString());
  });

  it("keeps the Dec 18 close and market date when the provider refresh fails", async () => {
    const store = memoryStore(staleCache());
    const page = await loadSharedOnDemandPage({
      ticker: "ZZOD",
      store,
      providers: providers({ fail: true }),
      stats: { marketstackCalls: 0, secCalls: 0, refreshes: 0 },
      curated: new Set(["AAPL"]),
      now: NOW,
    });
    assert.equal(page.stale, true);
    assert.equal(page.snapshot?.price, 6.86);
    assert.equal(quoteMarketDate(page.snapshot), "2026-12-18");
    assert.notEqual(page.snapshot?.priceDate, "2026-12-22");
    assert.equal(buildStockPage(page.snapshot!).priceDate, "2026-12-18");
  });

  it("does not relabel an unchanged quote as retrieved during a fundamentals-only refresh", async () => {
    const store = memoryStore({
      ...staleCache(),
      snapshot: snapshot({
        price: 7.52,
        priceDate: "2026-12-21",
        providerUpdatedAt: "2026-12-21T21:05:00.000Z",
        cacheRetrievedAt: "2026-12-21T21:05:00.000Z",
        history: [
          { date: "2026-12-18", price: 6.86 },
          { date: "2026-12-21", price: 7.52 },
        ],
        statementDate: "2025-12-31",
      }),
      fundamentals_expires_at: "2026-12-22T11:00:00.000Z",
      price_expires_at: "2026-12-25T21:05:00.000Z",
      history_expires_at: "2026-12-25T21:05:00.000Z",
    });
    const counters = { latest: 0, history: 0, sec: 0 };
    const page = await loadSharedOnDemandPage({
      ticker: "ZZOD",
      store,
      providers: providers({ counters, statementDate: "2025-12-31" }),
      stats: { marketstackCalls: 0, secCalls: 0, refreshes: 0 },
      curated: new Set(["AAPL"]),
      now: NOW,
      refreshType: "bundle" as RefreshType,
    });
    assert.equal(counters.latest, 0);
    assert.equal(counters.sec, 1);
    assert.equal(page.snapshot?.price, 7.52);
    assert.equal(page.snapshot?.priceDate, "2026-12-21");
    assert.equal(page.snapshot?.providerUpdatedAt, "2026-12-21T21:05:00.000Z");
    assert.equal(page.snapshot?.cacheRetrievedAt, "2026-12-21T21:05:00.000Z");
    assert.notEqual(page.snapshot?.providerUpdatedAt, NOW.toISOString());
  });
});
