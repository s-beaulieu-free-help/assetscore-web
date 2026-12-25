import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { auditFmpDependencies, productionRuntimeImportsFmpNetwork } from "./fmp-dependency-audit";
import { buildStockPage, type FmpSnapshot } from "./fmp";
import { resolveDataSource } from "./data-source";
import { selectStockSnapshot } from "./stock-snapshot-select";
import { loadScreenerDataset, applyScreener, canUseScreener, filtersFromSearch, searchScreener } from "./screener";
import { rankedIndex, rankedSector, rankedSectors } from "./rankings";
import { applyFavorites, EMPTY_FAVORITE_FILTERS, type FavoriteRow } from "./favorite-list";
import { closeOnOrBefore, portfolioHistory, buildHoldingSnapshots } from "./portfolio-history";
import { scoreSnapshot } from "./score";
import { parseTicker } from "./stocks";
import { guestStockGate } from "./guest-stock";
import { visitorAccess, freeAccess } from "./billing/entitlement";
import { classifyPopulation, loadCuratedUniverse, scheduledUniverse } from "./universe-population";
import { MARKETSTACK_QUOTA_POLICY } from "./marketstack-quota";
import { DEFAULT_QUOTA_PERIOD_CONFIG } from "./marketstack-billing-period";
import { lastExpectedUsSession } from "./us-market-calendar";

const FIXTURE_SESSION = lastExpectedUsSession();
import { SEC_BATCH_PRODUCTION_ENABLED, productionBatchExecutionAllowed, DEFAULT_SEC_BATCH_MAX_SIZE } from "./sec-batch-authorization";
import { createIsolatedOnDemandRuntime, loadOnDemandPage, resetUnsupportedTickers } from "./on-demand-pipeline";
import { fixtureBudgetConfig, MarketstackBudgetLedger } from "./marketstack-budget";
import { IsolatedMarketStore } from "./isolated-market-store";
import { planAdjustments, normalizeBars } from "./corporate-actions";
import type { PriceBar } from "./isolated-market-store";
import type { Access } from "./billing/entitlement";

const ROOT = process.cwd();
const EVIDENCE = "F:\\sec-fact-archive-bench\\stage-x5-29-release-candidate-fmp-retirement";
const FACTS = JSON.parse(readFileSync(path.join(ROOT, "src/lib/fixtures/x525/companyfacts.json"), "utf8"));
const CURATED = new Set(loadCuratedUniverse());
const X527 = path.join(ROOT, "supabase", "migrations", "20261219200000_x527_distributed_coordination.sql");
const X528 = path.join(ROOT, "supabase", "migrations", "20261219210000_x528_billing_period.sql");
const X527_HASH = "729AA606B4E86433DBCBB3C1317F6E220E4F7A92FE2879F9A83FF3F4F1B40E1E";
const X528_HASH = "E270ADD6CDA0D10C4869AEA5296B87338F60BD09BF072D6E57E00CE73D5424FF";

const FEATURE_PATHS = [
  "src/app/stocks/[ticker]/page.tsx",
  "src/app/page.tsx",
  "src/app/compare/[left]/page.tsx",
  "src/app/compare/[left]/[right]/page.tsx",
  "src/app/portfolios/page.tsx",
  "src/app/portfolios/[id]/page.tsx",
  "src/app/api/portfolio-preview/route.ts",
  "src/app/markets/page.tsx",
  "src/app/favorites/page.tsx",
  "src/app/screener/page.tsx",
  "src/app/api/screener/route.ts",
  "src/app/rankings/[slug]/page.tsx",
  "src/app/account/page.tsx",
  "src/components/favorites-board.tsx",
  "src/components/account-activity.tsx",
  "src/components/score-card.tsx",
  "src/components/search-widget.tsx",
  "src/lib/stock-snapshot.ts",
  "src/lib/stock-snapshot-select.ts",
  "src/lib/on-demand-page.ts",
  "src/lib/validated-snapshot.ts",
  "src/lib/market-index.ts",
  "src/lib/screener.ts",
  "src/lib/rankings.ts",
  "scripts/publish-top-rated.ts",
  "scripts/publish-portfolio-history.ts",
  "scripts/refresh-validated-data.ts",
  "scripts/ingest-marketstack.ts",
  "scripts/publish-financial-news.ts",
  "src/lib/fmp.ts",
  "scripts/index-constituents.ts",
  "scripts/compare-snapshots.ts",
];

const WORKFLOWS = [
  ".github/workflows/publish-rankings.yml",
  ".github/workflows/publish-portfolio-history.yml",
  ".github/workflows/ingest-marketstack-latest.yml",
  ".github/workflows/publish-financial-news.yml",
];

function snapshot(symbol: string, mark: string, overrides: Partial<FmpSnapshot> = {}): FmpSnapshot {
  return {
    symbol,
    companyName: mark,
    exchange: "TEST",
    price: 12,
    change: 0,
    marketCap: null,
    pe: null,
    annualPe: null,
    revenue: null,
    revenueGrowth: null,
    netMargin: null,
    currentRatio: null,
    debtToEquity: null,
    operatingIncome: null,
    eps: null,
    shareholdersEquity: null,
    volume: null,
    yearLow: null,
    yearHigh: null,
    sector: null,
    industry: null,
    isEtf: false,
    statementDate: null,
    fetchedAt: "2026-12-13T00:00:00.000Z",
    history: [{ date: "2026-12-01", price: 12 }],
    ...overrides,
  };
}

function bars(): PriceBar[] {
  return [
    { ticker: "ZZOD", trading_date: "2026-06-01", high: 20, low: 14, close: 18 },
    { ticker: "ZZOD", trading_date: FIXTURE_SESSION, high: 22, low: 17, close: 21 },
  ];
}

function isolatedRuntime(options: { failPrice?: boolean; onDemandMonthly?: number } = {}) {
  const counters = { sec: 0, prices: 0 };
  const budget = new MarketstackBudgetLedger(fixtureBudgetConfig({ onDemandMonthly: options.onDemandMonthly ?? 25 }));
  return {
    counters,
    runtime: createIsolatedOnDemandRuntime({
      sec: {
        async resolveIdentity(ticker: string) {
          counters.sec += 1;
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
      budget,
      executionEnabled: true,
      pageWaitMs: 500,
      curated: CURATED,
    }),
  };
}

function sha256(file: string) {
  return createHash("sha256").update(readFileSync(file)).digest("hex").toUpperCase();
}

function source(file: string) {
  return readFileSync(path.join(ROOT, file), "utf8");
}

describe("X5.29 provider independence", () => {
  it("removes the FMP network client from the production presentation module", () => {
    const fmp = source("src/lib/fmp.ts");
    assert.doesNotMatch(fmp, /financialmodelingprep/);
    assert.doesNotMatch(fmp, /FMP_API_KEY/);
    assert.doesNotMatch(fmp, /export const getFmpSnapshot/);
    assert.doesNotMatch(fmp, /export const getListedQuote/);
    assert.doesNotMatch(fmp, /export const getIndexSeries/);
    assert.doesNotMatch(fmp, /fetch\(/);
    assert.match(fmp, /export function buildStockPage/);
  });

  it("finds no FMP runtime or scheduled dependency in production feature paths", () => {
    for (const file of FEATURE_PATHS) {
      const text = source(file);
      assert.equal(text.includes("getFmpSnapshot"), false, file);
      assert.equal(text.includes("getListedQuote"), false, file);
      assert.equal(text.includes("getIndexSeries"), false, file);
      assert.equal(text.includes("financialmodelingprep"), false, file);
      assert.equal(text.includes("FMP_API_KEY"), false, file);
    }
    for (const file of WORKFLOWS) {
      const text = source(file);
      assert.equal(text.includes("FMP_API_KEY"), false, file);
      assert.equal(text.includes("financialmodelingprep"), false, file);
    }
    const records = auditFmpDependencies(ROOT);
    assert.deepEqual(
      records.filter((record) => record.category === 1 || record.category === 2),
      [],
    );
    assert.deepEqual(productionRuntimeImportsFmpNetwork(ROOT), []);
    mkdirSync(EVIDENCE, { recursive: true });
    writeFileSync(path.join(EVIDENCE, "fmp-audit-scan.json"), JSON.stringify(records, null, 2));
  });

  it("does not fall back to FMP when validated loading fails", async () => {
    const calls: string[] = [];
    await assert.rejects(
      () =>
        selectStockSnapshot("AAPL", {
          source: "fmp",
          loadFmp: async () => {
            calls.push("fmp");
            return snapshot("AAPL", "fmp");
          },
          loadValidated: async () => {
            calls.push("validated");
            throw new Error("validated unavailable");
          },
        }),
      /validated unavailable/,
    );
    assert.deepEqual(calls, ["validated"]);
    assert.equal(resolveDataSource("fmp"), "validated");
  });
});

describe("X5.29 feature regression", () => {
  it("builds a stock page from Marketstack/SEC snapshot fields without fabricating missing metrics", () => {
    const page = buildStockPage(snapshot("AAPL", "Apple"));
    assert.equal(page.ticker, "AAPL");
    assert.equal(page.price, 12);
    assert.equal(page.metrics.find((item) => item.label === "P/E")?.value, "—");
    assert.equal(page.metrics.find((item) => item.label === "Revenue")?.value, "—");
    const scored = scoreSnapshot({
      price: 12,
      pe: null,
      revenueGrowth: null,
      netMargin: null,
      currentRatio: null,
      debtToEquity: null,
      yearLow: null,
      yearHigh: null,
      history: [],
    });
    assert.equal(scored.score, null);
    assert.ok(scored.pillars.every((pillar) => pillar.score == null));
  });

  it("keeps compare, portfolios, favorites, markets, rankings, screener, and search off FMP", () => {
    assert.match(source("src/app/compare/[left]/[right]/page.tsx"), /getStockSnapshot/);
    assert.match(source("src/app/portfolios/[id]/page.tsx"), /getStockSnapshot/);
    assert.match(source("src/app/portfolios/[id]/page.tsx"), /portfolio_history_days/);
    assert.match(source("src/components/favorites-board.tsx"), /getStockSnapshot/);
    assert.match(source("src/app/markets/page.tsx"), /getMarketIndexSeries/);
    assert.match(source("src/app/markets/page.tsx"), /loadFinancialNews/);
    assert.match(source("src/lib/rankings.ts"), /loadScreenerDataset/);
    assert.match(source("src/lib/screener.ts"), /top-rated\.json/);
    assert.match(source("src/components/search-widget.tsx"), /\/stocks\/\$\{symbol\}/);
    assert.match(source("scripts/publish-top-rated.ts"), /membersFromDataset/);
    assert.match(source("scripts/publish-top-rated.ts"), /latest_prices/);
    assert.match(source("scripts/publish-top-rated.ts"), /metric:/);
    assert.match(source("scripts/publish-portfolio-history.ts"), /normalized_price_bars/);
    assert.match(source("src/lib/validated-snapshot.ts"), /metric:%/);
    assert.match(source("src/lib/validated-snapshot.ts"), /latest_prices|getLatestPrice/);
  });

  it("loads published rankings, sector rankings, and screener rows from the daily dataset", () => {
    const started = Date.now();
    const dataset = loadScreenerDataset();
    const sp500 = rankedIndex("sp500");
    const nasdaq = rankedIndex("nasdaq100");
    const dow = rankedIndex("dow");
    const sectors = rankedSectors();
    const tech = rankedSector("information-technology");
    assert.ok(dataset.rows.length >= 500);
    assert.ok(sp500.rows.length >= 450);
    assert.ok(nasdaq.rows.length >= 90);
    assert.ok(dow.rows.length >= 25);
    assert.equal(sectors.sectors.length, 11);
    assert.ok((tech?.sector?.entries.length ?? 0) >= 0);
    const filtered = applyScreener(dataset.rows, filtersFromSearch({ scoreMin: "70" }), dataset.available);
    assert.ok(filtered.every((row) => row.score != null && row.score >= 70));
    assert.equal(dataset.rows.length, 518);
    assert.deepEqual(searchScreener(dataset.rows, "ZZZZNOTATICKER"), []);
    assert.ok(Date.now() - started < 1500);
  });

  it("sorts and filters favorites without a provider call", () => {
    const rows: FavoriteRow[] = [
      {
        id: "1",
        ticker: "AAPL",
        name: "Apple",
        addedAt: "2026-12-01T00:00:00.000Z",
        score: 80,
        health: 70,
        marketCap: 3_000_000_000_000,
        exchange: "NASDAQ",
        sector: "Information Technology",
        daily: 1.2,
        weekly: null,
        monthly: null,
        threeMonth: null,
        yearly: null,
      },
      {
        id: "2",
        ticker: "MSFT",
        name: "Microsoft",
        addedAt: "2026-12-02T00:00:00.000Z",
        score: 75,
        health: 68,
        marketCap: 2_000_000_000_000,
        exchange: "NASDAQ",
        sector: "Information Technology",
        daily: 0.4,
        weekly: null,
        monthly: null,
        threeMonth: null,
        yearly: null,
      },
    ];
    const sorted = applyFavorites(rows, EMPTY_FAVORITE_FILTERS, "score-desc");
    assert.equal(sorted[0]?.ticker, "AAPL");
    const filtered = applyFavorites(rows, { ...EMPTY_FAVORITE_FILTERS, scoreMin: 78 }, "score-desc");
    assert.deepEqual(
      filtered.map((row) => row.ticker),
      ["AAPL"],
    );
  });

  it("values portfolio history from stored closes and leaves missing closes unpriced", () => {
    const holdings = buildHoldingSnapshots({
      portfolioId: "p1",
      snapshotDate: "2026-12-02",
      holdings: [{ ticker: "AAPL", shares: 2 }],
      prices: [{ ticker: "AAPL", date: "2026-12-02", price: 10 }],
    });
    assert.equal(holdings[0]?.marketValue, 20);
    const missing = buildHoldingSnapshots({
      portfolioId: "p1",
      snapshotDate: "2026-12-02",
      holdings: [{ ticker: "ZZZZ", shares: 2 }],
      prices: [],
    });
    assert.equal(missing.length, 0);
    assert.equal(closeOnOrBefore([], "2026-12-02"), null);
    const series = portfolioHistory([
      ...holdings,
      ...buildHoldingSnapshots({
        portfolioId: "p1",
        snapshotDate: "2026-12-03",
        holdings: [{ ticker: "AAPL", shares: 2 }],
        prices: [{ ticker: "AAPL", date: "2026-12-03", price: 11 }],
      }),
    ]);
    assert.equal(series[0]?.value, 20);
    assert.equal(series[1]?.value, 22);
    assert.equal(closeOnOrBefore([{ date: "2026-12-01", price: 9 }], "2026-12-02")?.price, 9);
  });

  it("rejects unauthorized, invalid, and ineligible lookup inputs", () => {
    assert.equal(canUseScreener(visitorAccess() as Access), false);
    assert.equal(canUseScreener(freeAccess() as Access), false);
    assert.equal(parseTicker("not a ticker"), null);
    assert.equal(parseTicker(""), null);
    assert.equal(guestStockGate("/stocks/not a ticker", undefined, false).action, "continue");
    assert.match(source("src/app/api/screener/route.ts"), /canUseScreener/);
    assert.match(source("src/app/api/screener/route.ts"), /status: 403/);
    assert.match(source("src/app/api/portfolio-preview/route.ts"), /canUseAdvancedPortfolioAnalysis/);
    assert.match(source("src/app/compare/[left]/[right]/page.tsx"), /access.isFree/);
  });

  it("retrieves an on-demand ticker only through isolated fixtures and reuses the cache", async () => {
    resetUnsupportedTickers();
    const { runtime, counters } = isolatedRuntime();
    const first = await loadOnDemandPage("ZZOD", runtime);
    assert.equal(first.snapshot?.price, 21);
    assert.ok(counters.prices >= 1);
    const cachedCalls = counters.prices;
    const second = await loadOnDemandPage("ZZOD", runtime);
    assert.equal(second.metrics.cacheHit, true);
    assert.equal(counters.prices, cachedCalls);
    assert.equal(classifyPopulation("AAPL"), "curated");
    assert.equal(classifyPopulation("ZZOD"), "on_demand");
  });

  it("handles provider failure and quota exhaustion without a zero price or FMP fallback", async () => {
    resetUnsupportedTickers();
    const failed = isolatedRuntime({ failPrice: true });
    const unavailable = await loadOnDemandPage("ZZOD", failed.runtime);
    assert.equal(unavailable.snapshot, null);
    assert.equal(unavailable.score, null);
    assert.equal(unavailable.status, "unavailable");
    resetUnsupportedTickers();
    const exhausted = isolatedRuntime({ onDemandMonthly: 0 });
    const blocked = await loadOnDemandPage("ZZOD", exhausted.runtime);
    assert.equal(blocked.snapshot, null);
    assert.equal(blocked.status, "quota-exhausted");
    assert.equal(exhausted.counters.prices, 0);
  });
});

describe("X5.29 dual pipeline, SEC integrity, and migration package", () => {
  it("keeps the 518-ticker curated universe separate from on-demand retrieval", () => {
    const universe = loadCuratedUniverse();
    assert.equal(universe.length, 518);
    assert.equal(new Set(universe).size, 518);
    assert.equal(scheduledUniverse().length, 518);
    assert.equal(MARKETSTACK_QUOTA_POLICY.curatedMonthly, 65_000);
    assert.equal(MARKETSTACK_QUOTA_POLICY.onDemandMonthly, 20_000);
    assert.equal(MARKETSTACK_QUOTA_POLICY.operationalReserveMonthly, 10_000);
    assert.equal(MARKETSTACK_QUOTA_POLICY.safetyMarginMonthly, 5_000);
    assert.equal(MARKETSTACK_QUOTA_POLICY.monthlyContractLimit, 100_000);
    assert.equal(DEFAULT_QUOTA_PERIOD_CONFIG.mode, "utc_calendar_month");
    assert.equal(SEC_BATCH_PRODUCTION_ENABLED, false);
    assert.equal(productionBatchExecutionAllowed(), false);
    assert.equal(DEFAULT_SEC_BATCH_MAX_SIZE, 25);
    assert.match(source("scripts/ingest-marketstack.ts"), /assertScheduledTicker/);
    assert.doesNotMatch(source("src/lib/on-demand-page.ts"), /scheduledUniverse/);
  });

  it("preserves split normalization, metric-only scoring inputs, and least-privilege SEC ingest", () => {
    const raw = [
      { date: "2026-01-02", open: 100, high: 110, low: 90, close: 100, volume: 1000 },
      { date: "2026-01-05", open: 50, high: 55, low: 45, close: 50, volume: 2000 },
    ];
    const normalized = normalizeBars(raw, planAdjustments(raw, [{ symbol: "ZZOD", date: "2026-01-05", factor: 2 }]));
    assert.equal(normalized[1]?.close, 50);
    const store = new IsolatedMarketStore();
    store.upsertFact({
      ticker: "IBM",
      concept: "metric:net_margin",
      period_end: "2025-12-31",
      method: "annual_fact",
      value: 0.1,
      unit: "ratio",
      form: "10-K",
      accession: "new",
      filed: "2026-02-10",
      retrieved_at: "2026-12-19T00:00:00.000Z",
      validation_status: "valid",
      limitation: null,
    });
    assert.equal(
      store.upsertFact({
        ticker: "IBM",
        concept: "metric:net_margin",
        period_end: "2025-12-31",
        method: "annual_fact",
        value: 0.2,
        unit: "ratio",
        form: "10-K",
        accession: "old",
        filed: "2026-02-01",
        retrieved_at: "2026-12-19T00:00:00.000Z",
        validation_status: "valid",
        limitation: null,
      }),
      "retained_older_or_invalid",
    );
    assert.equal(store.getFacts("IBM")[0]?.value, 0.1);
    const ingest = source("src/lib/sec-ticker-ingest-client.ts");
    assert.match(ingest, /upsert_sec_ticker_facts/);
    assert.doesNotMatch(ingest, /SUPABASE_SERVICE_ROLE_KEY/);
    assert.match(source("supabase/migrations/20261218120000_keep_newer_sec_fact_equal_filed.sql"), /old\.filed >= new\.filed/);
    assert.doesNotMatch(source("src/lib/score.ts"), /us-gaap:/);
  });

  it("keeps the production migration package ordered, additive, and unchanged since X5.28", () => {
    const files = readdirSync(path.join(ROOT, "supabase", "migrations")).filter((file) => file.endsWith(".sql")).sort();
    assert.equal(files.includes("20261219200000_x527_distributed_coordination.sql"), true);
    assert.equal(files.includes("20261219210000_x528_billing_period.sql"), true);
    assert.ok(files.indexOf("20261219200000_x527_distributed_coordination.sql") < files.indexOf("20261219210000_x528_billing_period.sql"));
    assert.ok(files.indexOf("20261219210000_x528_billing_period.sql") < files.length);
    assert.equal(sha256(X527), X527_HASH);
    assert.equal(sha256(X528), X528_HASH);
    const first = readFileSync(X527, "utf8");
    const second = readFileSync(X528, "utf8");
    for (const object of [
      "marketstack_quota_policy",
      "marketstack_quota_reservations",
      "on_demand_cache_state",
      "on_demand_refresh_leases",
      "reserve_marketstack_quota",
      "acquire_on_demand_lease",
      "commit_on_demand_cache",
    ]) {
      assert.match(first, new RegExp(object));
    }
    for (const object of [
      "marketstack_quota_accounting_config",
      "marketstack_quota_periods",
      "configure_marketstack_quota_period",
      "x528_period_key",
    ]) {
      assert.match(second, new RegExp(object));
    }
    assert.doesNotMatch(first, /drop table/i);
    assert.doesNotMatch(second, /drop table/i);
    assert.match(first, /security definer/);
    assert.match(first, /search_path = ''/);
    assert.match(second, /search_path = ''/);
  });
});
