import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { selectStockSnapshot } from "./stock-snapshot-select";
import { resolveDataSource } from "./data-source";
import {
  fixtureBudgetConfig,
  loadMarketstackBudgetConfig,
  MarketstackBudgetError,
  MarketstackBudgetLedger,
} from "./marketstack-budget";
import {
  estimateMarketstackRequests,
  loadMarketstackQuotaPolicy,
  MARKETSTACK_QUOTA_POLICY,
  quotaPolicyAudit,
} from "./marketstack-quota";
import { createIsolatedOnDemandRuntime, loadOnDemandPage, resetUnsupportedTickers } from "./on-demand-pipeline";
import { lastExpectedUsSession } from "./us-market-calendar";
import { IsolatedMarketStore } from "./isolated-market-store";
import { classifyPopulation, loadCuratedUniverse, scheduledUniverse } from "./universe-population";
import { normalizeBars, planAdjustments } from "./corporate-actions";
import {
  authorizeBoundedBatch,
  BoundedBatchExecutionRegistry,
  DEFAULT_SEC_BATCH_MAX_SIZE,
  executeBoundedBatch,
  productionBatchExecutionAllowed,
  type BoundedBatchManifest,
} from "./sec-batch-authorization";
import { parseProductionCliArgs } from "./sec-ticker-production";
import type { FmpSnapshot } from "./fmp";
import type { SecIngestRow } from "./sec-ingest-accounting";
import type { PriceBar } from "./isolated-market-store";

const FACTS = JSON.parse(readFileSync(path.join(process.cwd(), "src/lib/fixtures/x525/companyfacts.json"), "utf8"));
const FIXTURE_SESSION = lastExpectedUsSession();
const CURATED = new Set(["AAPL", "MSFT", "ORCL"]);
const ROOT = process.cwd();

function snapshot(symbol: string, mark: string): FmpSnapshot {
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
  };
}

function bars(): PriceBar[] {
  return [
    { ticker: "ZZOD", trading_date: "2026-06-01", high: 20, low: 14, close: 18 },
    { ticker: "ZZOD", trading_date: FIXTURE_SESSION, high: 22, low: 17, close: 21 },
  ];
}

function providers(options: { failPrice?: boolean; delayMs?: number; counters?: { sec: number; prices: number } } = {}) {
  const counters = options.counters ?? { sec: 0, prices: 0 };
  return {
    counters,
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

function runtime(overrides: { onDemandMonthly?: number; executionEnabled?: boolean; pageWaitMs?: number; delayMs?: number; failPrice?: boolean } = {}) {
  const mocks = providers(overrides);
  const budget = new MarketstackBudgetLedger(fixtureBudgetConfig({ onDemandMonthly: overrides.onDemandMonthly ?? 25 }));
  return {
    mocks,
    budget,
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

function fact(ticker: string, overrides: Partial<SecIngestRow> = {}): SecIngestRow {
  return {
    ticker,
    concept: "Assets",
    period_end: "2025-12-31",
    method: "annual_fact",
    value: 1,
    unit: "USD",
    form: "10-K",
    accession: `${ticker}-1`,
    filed: "2026-02-01",
    retrieved_at: "2026-12-19T00:00:00.000Z",
    validation_status: "valid",
    limitation: null,
    ...overrides,
  };
}

function batchManifest(tickers = ["AAPL", "MSFT"], cutoff = "2026-03-01"): BoundedBatchManifest {
  return {
    tickers: [...tickers],
    filingCutoff: cutoff,
    batchSize: tickers.length,
    manifests: tickers.map((ticker) => ({
      ticker,
      cik: "0000000001",
      filingCutoff: cutoff,
      candidates: [fact(ticker)],
    })),
  };
}

const RUNTIME_PATHS = [
  "src/app/stocks/[ticker]/page.tsx",
  "src/app/page.tsx",
  "src/app/compare/[left]/page.tsx",
  "src/app/compare/[left]/[right]/page.tsx",
  "src/app/portfolios/page.tsx",
  "src/app/portfolios/[id]/page.tsx",
  "src/app/api/portfolio-preview/route.ts",
  "src/app/markets/page.tsx",
  "src/components/favorites-board.tsx",
  "src/components/account-activity.tsx",
  "src/components/score-card.tsx",
  "src/lib/stock-snapshot.ts",
  "src/lib/stock-snapshot-select.ts",
  "src/lib/on-demand-page.ts",
  "src/lib/market-index.ts",
];

describe("Marketstack migration", () => {
  it("uses Marketstack for stock-page price retrieval", async () => {
    assert.equal(resolveDataSource(undefined), "validated");
    const calls: string[] = [];
    const result = await selectStockSnapshot("AAPL", {
      loadFmp: async () => {
        calls.push("fmp");
        return snapshot("AAPL", "fmp");
      },
      loadValidated: async () => {
        calls.push("marketstack");
        return snapshot("AAPL", "marketstack");
      },
    });
    assert.equal(result.companyName, "marketstack");
    assert.deepEqual(calls, ["marketstack"]);
    const source = readFileSync(path.join(ROOT, "src/lib/stock-snapshot.ts"), "utf8");
    assert.match(source, /getValidatedSnapshot/);
    assert.match(source, /loadProductionOnDemandPage/);
    assert.doesNotMatch(source, /getFmpSnapshot/);
  });

  it("leaves no active FMP calls in migrated runtime paths", () => {
    for (const file of RUNTIME_PATHS) {
      const source = readFileSync(path.join(ROOT, file), "utf8");
      assert.equal(source.includes("getFmpSnapshot"), false, file);
      assert.equal(source.includes("getListedQuote"), false, file);
      assert.equal(source.includes("getIndexSeries"), false, file);
      assert.equal(source.includes("financialmodelingprep"), false, file);
    }
  });

  it("handles missing provider data without fabricating a price", async () => {
    const { runtime: isolated, mocks } = runtime({ failPrice: true });
    const page = await loadOnDemandPage("ZZOD", isolated);
    assert.equal(page.snapshot, null);
    assert.equal(page.score, null);
    assert.equal(page.status, "unavailable");
    assert.ok(mocks.counters.prices >= 1);
  });

  it("serves cached data without another provider call", async () => {
    const { runtime: isolated, mocks } = runtime();
    await loadOnDemandPage("ZZOD", isolated);
    const calls = mocks.counters.prices;
    const page = await loadOnDemandPage("ZZOD", isolated);
    assert.equal(page.metrics.cacheHit, true);
    assert.equal(mocks.counters.prices, calls);
    assert.equal(page.snapshot?.price, 21);
  });

  it("preserves historical price normalization across splits", () => {
    const raw = [
      { date: "2026-01-02", open: 100, high: 110, low: 90, close: 100, volume: 1000 },
      { date: "2026-01-05", open: 50, high: 55, low: 45, close: 50, volume: 2000 },
    ];
    const decisions = planAdjustments(raw, [{ symbol: "ZZOD", date: "2026-01-05", factor: 2 }]);
    const normalized = normalizeBars(raw, decisions);
    assert.equal(normalized.length, 2);
    assert.ok(normalized[0].close > 0);
    assert.ok(Number.isFinite(normalized[0].close));
    assert.equal(normalized[1].close, 50);
  });

  it("does not fall back to FMP when the provider fails", async () => {
    const calls: string[] = [];
    await assert.rejects(
      () =>
        selectStockSnapshot("AAPL", {
          loadFmp: async () => {
            calls.push("fmp");
            return snapshot("AAPL", "fmp");
          },
          loadValidated: async () => {
            calls.push("marketstack");
            throw new Error("Marketstack unavailable");
          },
        }),
      /Marketstack unavailable/,
    );
    assert.deepEqual(calls, ["marketstack"]);
  });
});

describe("quota enforcement", () => {
  it("publishes the contractual monthly allocation", () => {
    const policy = loadMarketstackQuotaPolicy({ NODE_ENV: "test" });
    const audit = quotaPolicyAudit(policy);
    assert.equal(policy.monthlyContractLimit, 100_000);
    assert.equal(MARKETSTACK_QUOTA_POLICY.curatedMonthly, 65_000);
    assert.equal(MARKETSTACK_QUOTA_POLICY.onDemandMonthly, 20_000);
    assert.equal(MARKETSTACK_QUOTA_POLICY.operationalReserveMonthly, 10_000);
    assert.equal(MARKETSTACK_QUOTA_POLICY.safetyMarginMonthly, 5_000);
    assert.equal(audit.allocated, 100_000);
    assert.equal(policy.dailyLimit, null);
    assert.equal(estimateMarketstackRequests({ endpoint: "/v2/eod/latest", symbolCount: 50 }), 1);
    assert.equal(estimateMarketstackRequests({ endpoint: "/v2/eod", symbolCount: 1, pageCount: 3 }), 3);
  });

  it("isolates curated and on-demand allocations", async () => {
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

  it("protects the operational reserve and safety margin", async () => {
    const ledger = new MarketstackBudgetLedger(
      fixtureBudgetConfig({
        monthlyLimit: 10,
        dailyLimit: null,
        curatedMonthly: 4,
        onDemandMonthly: 3,
        reservedMonthly: 2,
        safetyMarginMonthly: 2,
      }),
    );
    await ledger.consume("curated", 4);
    await ledger.consume("on_demand", 3);
    assert.equal(ledger.remaining("reserved"), 1);
    await ledger.consume("reserved", 1);
    await assert.rejects(() => ledger.consume("reserved", 1), /exhausted/);
    assert.equal(ledger.current().monthlyUsed, 8);
    assert.equal(ledger.remaining("curated"), 0);
    const config = loadMarketstackBudgetConfig({ NODE_ENV: "test" });
    assert.equal(config.safetyMarginMonthly, 5_000);
    assert.equal(config.reservedMonthly, 10_000);
  });

  it("prevents concurrent requests from overspending the allocation", async () => {
    const ledger = new MarketstackBudgetLedger(
      fixtureBudgetConfig({ onDemandMonthly: 5, monthlyLimit: 5, curatedMonthly: 0, reservedMonthly: 0, dailyLimit: null }),
    );
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => ledger.consume("on_demand", 1)));
    assert.equal(results.filter((row) => row.status === "fulfilled").length, 5);
    assert.equal(ledger.current().onDemandUsed, 5);
  });

  it("prevents external requests when quota is exhausted and keeps cached responses", async () => {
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
    assert.equal(page.stale, true);
    assert.equal(mocks.counters.prices, 0);
    assert.match(page.message, /exhausted|cached|stored/i);
  });

  it("accounts success, failure, and ambiguous outcomes conservatively", async () => {
    const ledger = new MarketstackBudgetLedger(fixtureBudgetConfig({ dailyLimit: null }));
    await ledger.consume("on_demand", 1);
    ledger.recordEndpoint("/v2/eod/latest", 1, 1, 4, "success");
    await ledger.consume("on_demand", 1);
    ledger.recordEndpoint("/v2/eod", 1, 1, 0, "failure");
    await ledger.consume("on_demand", 1);
    ledger.recordEndpoint("/v2/splits", 1, 1, 0, "ambiguous");
    const usage = ledger.endpointUsage();
    assert.equal(usage.find((row) => row.endpoint === "/v2/eod/latest")?.records, 4);
    assert.equal(usage.find((row) => row.endpoint === "/v2/eod")?.failures, 1);
    assert.equal(usage.find((row) => row.endpoint === "/v2/splits")?.ambiguous, 1);
    assert.equal(ledger.current().onDemandUsed, 3);
  });

  it("can disable execution without changing credentials", async () => {
    const disabled = loadMarketstackBudgetConfig({ NODE_ENV: "test", MARKETSTACK_BUDGET_VERIFIED: "0" });
    assert.equal(disabled.productionExecutionEnabled, false);
    const ledger = new MarketstackBudgetLedger({ ...disabled, source: "policy" });
    await assert.rejects(() => ledger.consume("on_demand", 1), /disabled|unverified/i);
  });
});

describe("on-demand pipeline", () => {
  it("retrieves a non-curated ticker only after a user request", async () => {
    resetUnsupportedTickers();
    const { runtime: isolated, mocks } = runtime();
    assert.equal(mocks.counters.sec, 0);
    assert.equal(mocks.counters.prices, 0);
    const page = await loadOnDemandPage("ZZOD", isolated);
    assert.equal(page.snapshot?.price, 21);
    assert.ok(mocks.counters.sec >= 1);
    assert.ok(mocks.counters.prices >= 1);
    assert.equal(isolated.jobs.list().length, 1);
    assert.equal(isolated.jobs.list()[0]?.ticker, "ZZOD");
  });

  it("does not schedule non-curated refreshes or promote them into the curated universe", async () => {
    const universe = scheduledUniverse();
    assert.equal(universe.length, 518);
    assert.equal(universe.includes("ZZOD"), false);
    assert.equal(classifyPopulation("ZZOD"), "on_demand");
    const workflow = readFileSync(path.join(ROOT, ".github/workflows/ingest-marketstack-latest.yml"), "utf8");
    assert.doesNotMatch(workflow, /on_demand|non-curated/);
    const before = loadCuratedUniverse();
    const { runtime: isolated } = runtime();
    await loadOnDemandPage("ZZOD", isolated);
    assert.deepEqual(loadCuratedUniverse(), before);
  });

  it("retrieves historical SEC fundamentals on the first request", async () => {
    const { runtime: isolated } = runtime();
    await loadOnDemandPage("ZZOD", isolated);
    const facts = isolated.store.getFacts("ZZOD");
    assert.ok(facts.some((row) => row.concept === "RevenueFromContractWithCustomerExcludingAssessedTax"));
    assert.ok(facts.some((row) => String(row.concept).startsWith("metric:")));
    assert.ok(facts.some((row) => row.accession === "0001234567-26-000001"));
  });

  it("uses cache on subsequent requests", async () => {
    const { runtime: isolated, mocks } = runtime();
    await loadOnDemandPage("ZZOD", isolated);
    const sec = mocks.counters.sec;
    const prices = mocks.counters.prices;
    const page = await loadOnDemandPage("ZZOD", isolated);
    assert.equal(page.metrics.cacheHit, true);
    assert.equal(mocks.counters.sec, sec);
    assert.equal(mocks.counters.prices, prices);
  });

  it("deduplicates concurrent requests for the same ticker", async () => {
    resetUnsupportedTickers();
    const { runtime: isolated, mocks } = runtime({ delayMs: 40, pageWaitMs: 1000 });
    const pages = await Promise.all(Array.from({ length: 50 }, () => loadOnDemandPage("ZZOD", isolated)));
    assert.equal(isolated.jobs.created, 1);
    assert.ok(isolated.jobs.joined >= 49);
    assert.equal(mocks.counters.prices, 2);
    assert.ok(pages.every((page) => page.snapshot?.price === 21));
  });

  it("keeps different tickers independent", async () => {
    const { runtime: isolated } = runtime({ delayMs: 20, pageWaitMs: 1000 });
    await Promise.all([loadOnDemandPage("ZZOD", isolated), loadOnDemandPage("ZZOE", isolated)]);
    assert.equal(isolated.jobs.created, 2);
    assert.deepEqual(
      isolated.jobs
        .list()
        .map((job) => job.ticker)
        .sort(),
      ["ZZOD", "ZZOE"],
    );
  });

  it("does not let on-demand requests consume the curated budget", async () => {
    const { runtime: isolated, budget } = runtime();
    await loadOnDemandPage("ZZOD", isolated);
    assert.equal(budget.current().curatedUsed, 0);
    assert.ok(budget.current().onDemandUsed >= 1);
    assert.equal(budget.config.curatedMonthly, 60);
  });
});

describe("SEC batch authorization", () => {
  it("succeeds for an authorized isolated batch", async () => {
    const store = new IsolatedMarketStore();
    const registry = new BoundedBatchExecutionRegistry();
    const manifest = batchManifest();
    const authorization = authorizeBoundedBatch({
      executionId: "batch-ok",
      manifest,
      curated: CURATED,
    });
    assert.equal(Object.isFrozen(authorization), true);
    assert.equal(authorization.identity, "sec_ticker_ingest");
    assert.equal(authorization.batchSize, 2);
    const report = await executeBoundedBatch({ authorization, manifest, store, registry, curated: CURATED });
    assert.equal(report.results.every((row) => row.status === "succeeded"), true);
    assert.equal(store.getFacts("AAPL").length, 1);
    assert.equal(store.getFacts("MSFT").length, 1);
    assert.equal(productionBatchExecutionAllowed(), false);
    assert.equal(DEFAULT_SEC_BATCH_MAX_SIZE, 25);
  });

  it("rejects a modified manifest", async () => {
    const store = new IsolatedMarketStore();
    const registry = new BoundedBatchExecutionRegistry();
    const manifest = batchManifest();
    const authorization = authorizeBoundedBatch({ executionId: "batch-mod", manifest, curated: CURATED });
    const modified = batchManifest();
    modified.manifests[0].candidates[0].value = 99;
    await assert.rejects(
      () => executeBoundedBatch({ authorization, manifest: modified, store, registry, curated: CURATED }),
      /manifest changed after authorization/,
    );
    assert.equal(store.getFacts("AAPL").length, 0);
  });

  it("rejects an unauthorized ticker", () => {
    const manifest = batchManifest(["AAPL", "ZZOD"]);
    assert.throws(() => authorizeBoundedBatch({ executionId: "batch-ticker", manifest, curated: CURATED }), /non-curated|unauthorized ticker/);
  });

  it("rejects an unauthorized candidate key", async () => {
    const store = new IsolatedMarketStore();
    const registry = new BoundedBatchExecutionRegistry();
    const manifest = batchManifest();
    const authorization = authorizeBoundedBatch({ executionId: "batch-key", manifest, curated: CURATED });
    const extra = batchManifest();
    extra.manifests[0].candidates.push(fact("AAPL", { concept: "Liabilities", accession: "AAPL-2" }));
    await assert.rejects(
      () => executeBoundedBatch({ authorization, manifest: extra, store, registry, curated: CURATED }),
      /unauthorized candidate key|manifest changed after authorization/,
    );
    assert.equal(store.factWrites, 0);
  });

  it("rejects the wrong filing cutoff", () => {
    const manifest = batchManifest();
    manifest.manifests[0].filingCutoff = "2026-01-01";
    assert.throws(() => authorizeBoundedBatch({ executionId: "batch-cutoff", manifest, curated: CURATED }), /wrong filing cutoff/);
    const late = batchManifest();
    late.manifests[0].candidates[0].filed = "2026-04-01";
    assert.throws(() => authorizeBoundedBatch({ executionId: "batch-late", manifest: late, curated: CURATED }), /wrong filing cutoff/);
  });

  it("enforces the batch-size limit", () => {
    const tickers = Array.from({ length: 26 }, (_, index) => `T${index}`);
    const curated = new Set(tickers);
    const manifest = batchManifest(tickers);
    assert.throws(
      () => authorizeBoundedBatch({ executionId: "batch-size", manifest, curated, maxBatchSize: 25 }),
      /batch size exceeds the configured maximum/,
    );
  });

  it("rejects duplicate execution", async () => {
    const store = new IsolatedMarketStore();
    const registry = new BoundedBatchExecutionRegistry();
    const manifest = batchManifest();
    const authorization = authorizeBoundedBatch({ executionId: "batch-dup", manifest, curated: CURATED });
    await executeBoundedBatch({ authorization, manifest, store, registry, curated: CURATED });
    await assert.rejects(
      () => executeBoundedBatch({ authorization, manifest, store, registry, curated: CURATED }),
      /duplicate batch execution rejected/,
    );
  });

  it("rejects overlapping execution of the same batch", async () => {
    const store = new IsolatedMarketStore();
    const registry = new BoundedBatchExecutionRegistry();
    const manifest = batchManifest();
    const first = authorizeBoundedBatch({ executionId: "batch-overlap-1", manifest, curated: CURATED });
    const second = authorizeBoundedBatch({ executionId: "batch-overlap-2", manifest, curated: CURATED });
    const running = executeBoundedBatch({ authorization: first, manifest, store, registry, curated: CURATED, holdMs: 40 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await assert.rejects(
      () => executeBoundedBatch({ authorization: second, manifest, store, registry, curated: CURATED }),
      /overlapping batch execution rejected/,
    );
    await running;
  });

  it("reports per-ticker reconciliation and isolates one ticker failure", async () => {
    const store = new IsolatedMarketStore();
    const registry = new BoundedBatchExecutionRegistry();
    const manifest = batchManifest(["AAPL", "MSFT", "ORCL"]);
    const authorization = authorizeBoundedBatch({ executionId: "batch-fail", manifest, curated: CURATED });
    const report = await executeBoundedBatch({
      authorization,
      manifest,
      store,
      registry,
      curated: CURATED,
      failTicker: "MSFT",
    });
    assert.equal(report.results.find((row) => row.ticker === "AAPL")?.status, "succeeded");
    assert.equal(report.results.find((row) => row.ticker === "MSFT")?.status, "failed");
    assert.equal(report.results.find((row) => row.ticker === "ORCL")?.status, "succeeded");
    assert.equal(report.results.find((row) => row.ticker === "AAPL")?.accounting.inserted, 1);
    assert.equal(store.getFacts("AAPL").length, 1);
    assert.equal(store.getFacts("MSFT").length, 0);
    assert.equal(store.getFacts("ORCL").length, 1);
  });

  it("keeps the single-ticker canary gate intact", () => {
    assert.throws(() => parseProductionCliArgs(["AAPL", "MSFT", "--manifest", "m.json"]), /multiple tickers are rejected/);
    const parsed = parseProductionCliArgs(["--ticker", "AAPL", "--manifest", "m.json"]);
    assert.equal(parsed.ticker, "AAPL");
    const runner = readFileSync(path.join(ROOT, "src/lib/sec-ticker-production.ts"), "utf8");
    assert.match(runner, /exactly one ticker is required/);
    assert.match(runner, /multiple tickers are rejected/);
  });

  it("preserves filed-date precedence", async () => {
    const store = new IsolatedMarketStore();
    store.upsertFact(fact("AAPL", { value: 10, filed: "2026-02-10", accession: "new" }));
    assert.equal(store.upsertFact(fact("AAPL", { value: 8, filed: "2026-02-01", accession: "old" })), "retained_older_or_invalid");
    assert.equal(store.upsertFact(fact("AAPL", { value: 7, filed: "2026-02-10", accession: "equal" })), "retained_equal_filed_conflict");
    assert.equal(store.upsertFact(fact("AAPL", { value: 6, filed: null, accession: "missing" })), "retained_older_or_invalid");
    assert.equal(store.getFacts("AAPL")[0]?.value, 10);
    assert.equal(store.upsertFact(fact("AAPL", { value: 12, filed: "2026-02-20", accession: "newer" })), "updated");
    assert.equal(store.getFacts("AAPL")[0]?.value, 12);

    const registry = new BoundedBatchExecutionRegistry();
    const manifest = batchManifest(["AAPL"]);
    manifest.manifests[0].candidates = [fact("AAPL", { value: 1, filed: "2026-01-15", accession: "older-batch" })];
    const authorization = authorizeBoundedBatch({ executionId: "batch-filed", manifest, curated: CURATED });
    const report = await executeBoundedBatch({ authorization, manifest, store, registry, curated: CURATED });
    assert.equal(report.results[0]?.accounting.retained_older_or_invalid, 1);
    assert.equal(store.getFacts("AAPL")[0]?.value, 12);
  });
});
