import { classifyPopulation } from "./universe-population";
import { loadMarketstackBudgetConfig } from "./marketstack-budget";
import { createSupabaseValidatedStore, type ValidatedStore, ValidatedSnapshotError } from "./validated-snapshot";
import { finitePrice } from "./data-eligibility";
import { parseTicker } from "./stocks";
import type { FmpSnapshot, PricePoint } from "./fmp";
import { scoreSnapshot } from "./score";
import type { OnDemandStatus } from "./on-demand-pipeline";
import type { OnDemandRuntime } from "./on-demand-pipeline";
import { FRESHNESS_POLICIES } from "./data-freshness-policy";
import { getProductionRpcStore } from "./shared-coordination-rpc";
import { loadSharedOnDemandPage } from "./shared-on-demand";
import { createSharedProductionProviders } from "./shared-production-providers";
import { annualStatementDate, isIsoPeriodDate } from "./annual-statement-date";
import { latestPeriodMetric, metricAlignedToStatement } from "./current-metric";
import { priceCacheIsFresh, quoteMarketDate } from "./on-demand-quote";

export type ProductionOnDemandPage = {
  ticker: string;
  status: OnDemandStatus;
  snapshot: FmpSnapshot | null;
  score: number | null;
  lastUpdated: string | null;
  stale: boolean;
  message: string;
};

function metric(
  facts: Awaited<ReturnType<ValidatedStore["getSecFacts"]>>,
  name: string,
  statementEnd?: string | null,
  mode: "not-stale" | "same-period" | "any" = "any",
): number | null {
  const row = latestPeriodMetric(facts, name);
  if (!row || row.value == null) return null;
  if (mode !== "any" && !metricAlignedToStatement(row.period_end, statementEnd ?? null, mode)) return null;
  return Number(row.value);
}

export async function buildStoredOnDemandSnapshot(ticker: string, store: ValidatedStore): Promise<FmpSnapshot | null> {
  const latest = await store.getLatestPrice(ticker);
  const price = finitePrice(latest ? Number(latest.close) : null);
  if (!latest || price == null) return null;
  const [bars, facts] = await Promise.all([store.getNormalizedBars(ticker), store.getSecFacts(ticker)]);
  const history: PricePoint[] = bars
    .map((bar) => {
      const value = finitePrice(bar.close);
      return value == null ? null : { date: bar.trading_date, price: value };
    })
    .filter((point): point is PricePoint => point != null);
  const eps = metric(facts, "ttm_diluted_eps");
  const shares = metric(facts, "shares_outstanding");
  const statementEnd = facts
    .filter((row) => row.concept === "metric:annual_revenue" && row.validation_status === "valid")
    .map((row) => row.period_end)
    .sort()
    .at(-1) ?? null;
  const highs = bars.map((bar) => bar.high).filter((value): value is number => value != null);
  const lows = bars.map((bar) => bar.low).filter((value): value is number => value != null);
  const yearHigh = highs.length ? Math.max(...highs) : null;
  const yearLow = lows.length ? Math.min(...lows) : null;
  return {
    symbol: ticker,
    companyName: ticker,
    exchange: latest.exchange && latest.exchange.trim() !== "" ? latest.exchange : "—",
    price,
    change: history.length >= 2 ? history[history.length - 1].price - history[history.length - 2].price : 0,
    marketCap: shares != null && shares > 0 ? shares * price : null,
    pe: eps != null && eps > 0 ? price / eps : null,
    annualPe: null,
    revenue: metric(facts, "annual_revenue"),
    revenueGrowth: metric(facts, "revenue_growth"),
    netMargin: metric(facts, "net_margin"),
    currentRatio: metric(facts, "current_ratio", statementEnd, "not-stale"),
    debtToEquity: metric(facts, "debt_to_equity", statementEnd, "not-stale"),
    operatingIncome: metric(facts, "operating_income", statementEnd, "same-period"),
    eps,
    shareholdersEquity: metric(facts, "shareholders_equity", statementEnd, "not-stale"),
    operatingCashFlow: metric(facts, "operating_cash_flow", statementEnd, "same-period"),
    cash: metric(facts, "cash", statementEnd, "not-stale"),
    currentLiabilities: metric(facts, "current_liabilities", statementEnd, "not-stale"),
    currentAssets: metric(facts, "current_assets", statementEnd, "not-stale"),
    inventory: metric(facts, "inventory", statementEnd, "not-stale"),
    totalDebt: metric(facts, "total_debt", statementEnd, "not-stale"),
    interestExpense: metric(facts, "interest_expense", statementEnd, "same-period"),
    exceptionalGainLoss: metric(facts, "exceptional_gain_loss", statementEnd, "same-period"),
    volume: null,
    yearLow: yearLow != null && yearHigh != null && yearHigh > yearLow ? yearLow : null,
    yearHigh: yearLow != null && yearHigh != null && yearHigh > yearLow ? yearHigh : null,
    sector: null,
    industry: null,
    isEtf: false,
    statementDate: annualStatementDate(facts),
    fetchedAt: latest.trading_date ? `${latest.trading_date}T00:00:00.000Z` : new Date().toISOString(),
    priceDate: isIsoPeriodDate(latest.trading_date) ? latest.trading_date : quoteMarketDate({ history }),
    providerUpdatedAt: null,
    cacheRetrievedAt: null,
    history,
  };
}

function storedIsFresh(snapshot: FmpSnapshot | null, now = new Date()): boolean {
  if (!snapshot) return false;
  const asOf = Date.parse(snapshot.providerUpdatedAt ?? snapshot.fetchedAt);
  if (!Number.isFinite(asOf)) return false;
  if (now.getTime() - asOf > FRESHNESS_POLICIES.latest_price.maxAgeMs) return false;
  return priceCacheIsFresh(
    {
      snapshot,
      price_expires_at: new Date(asOf + FRESHNESS_POLICIES.latest_price.maxAgeMs).toISOString(),
      history_expires_at: new Date(asOf + FRESHNESS_POLICIES.latest_price.maxAgeMs).toISOString(),
    },
    now,
  );
}

function sharedCacheFresh(
  cache: {
    snapshot: FmpSnapshot | null;
    price_expires_at: string | null;
    history_expires_at: string | null;
    fundamentals_expires_at: string | null;
  } | null,
  now = new Date(),
) {
  if (!cache?.snapshot) return false;
  const fundamentalsFresh = cache.fundamentals_expires_at != null && Date.parse(cache.fundamentals_expires_at) > now.getTime();
  return priceCacheIsFresh(cache, now) && fundamentalsFresh;
}

function fromStored(ticker: string, snapshot: FmpSnapshot, stale: boolean, message: string): ProductionOnDemandPage {
  const scored = scoreSnapshot({ ...snapshot });
  return {
    ticker,
    status: stale ? "stale" : scored.score == null ? "partial" : "ready",
    snapshot,
    score: scored.score,
    lastUpdated: snapshot.providerUpdatedAt ?? snapshot.priceDate ?? null,
    stale,
    message,
  };
}

/**
 * Production on-demand page loader.
 * Reads stored validated data when it is fresh.
 * Otherwise uses shared cache, leases, and quota accounting.
 * Process-local cache is not the distributed source of truth.
 * If shared coordination is unavailable, stored data is served and providers are not called.
 */
export async function loadProductionOnDemandPage(
  rawTicker: string,
  store: ValidatedStore = createSupabaseValidatedStore(),
  runtime?: OnDemandRuntime,
): Promise<ProductionOnDemandPage> {
  void runtime;
  const ticker = parseTicker(rawTicker);
  if (!ticker) {
    return {
      ticker: String(rawTicker),
      status: "unsupported",
      snapshot: null,
      score: null,
      lastUpdated: null,
      stale: false,
      message: "Ticker is invalid.",
    };
  }
  if (classifyPopulation(ticker) !== "on_demand") {
    throw new ValidatedSnapshotError("invalid-ticker", "On-demand loader received a curated ticker.", 500);
  }

  let stored: FmpSnapshot | null = null;
  try {
    stored = await buildStoredOnDemandSnapshot(ticker, store);
  } catch (error) {
    if (!(error instanceof ValidatedSnapshotError)) throw error;
  }

  const shared = getProductionRpcStore();
  try {
    const cached = await shared.readCache(ticker);
    if (cached?.snapshot && sharedCacheFresh(cached)) {
      const scored = scoreSnapshot({ ...cached.snapshot });
      return {
        ticker,
        status: scored.score == null ? "partial" : "ready",
        snapshot: cached.snapshot,
        score: scored.score,
        lastUpdated: cached.snapshot.providerUpdatedAt ?? cached.price_retrieved_at ?? cached.snapshot.priceDate ?? null,
        stale: false,
        message: scored.score == null
          ? "Partial data is available. A score is omitted until the required inputs exist."
          : "Shared cache hit.",
      };
    }
  } catch {
    if (stored && storedIsFresh(stored)) {
      return fromStored(
        ticker,
        stored,
        false,
        scoreSnapshot({ ...stored }).score == null
          ? "Partial data is available. A score is omitted until the required inputs exist."
          : "Stored on-demand data loaded.",
      );
    }
    if (stored) return fromStored(ticker, stored, true, "Shared coordination is unavailable. Showing cached data.");
    return {
      ticker,
      status: "unavailable",
      snapshot: null,
      score: null,
      lastUpdated: null,
      stale: false,
      message: "Shared coordination is unavailable.",
    };
  }

  if (stored && storedIsFresh(stored)) {
    return fromStored(
      ticker,
      stored,
      false,
      scoreSnapshot({ ...stored }).score == null
        ? "Partial data is available. A score is omitted until the required inputs exist."
        : "Stored on-demand data loaded.",
    );
  }

  const budget = loadMarketstackBudgetConfig();
  if (!budget.productionExecutionEnabled) {
    if (stored) return fromStored(ticker, stored, true, "Marketstack on-demand retrieval is disabled. Showing cached data.");
    return {
      ticker,
      status: "unavailable",
      snapshot: null,
      score: null,
      lastUpdated: null,
      stale: false,
      message: "On-demand retrieval is disabled.",
    };
  }

  try {
    const page = await loadSharedOnDemandPage({
      ticker,
      store: shared,
      providers: createSharedProductionProviders(),
      stats: { marketstackCalls: 0, secCalls: 0, refreshes: 0 },
      waitMs: 4_000,
      leaseTtlMs: 90_000,
      providersAccountRequests: true,
    });
    if (page.snapshot) {
      return {
        ticker,
        status: page.status,
        snapshot: page.snapshot,
        score: page.score,
        lastUpdated: page.lastUpdated,
        stale: page.stale,
        message: page.message,
      };
    }
    if (stored) {
      return fromStored(
        ticker,
        stored,
        true,
        page.status === "quota-exhausted"
          ? "Marketstack on-demand budget is exhausted. Showing cached data."
          : "Showing cached data because a fresh retrieval was unavailable.",
      );
    }
    return {
      ticker,
      status: page.status,
      snapshot: null,
      score: null,
      lastUpdated: page.lastUpdated,
      stale: page.stale,
      message: page.message,
    };
  } catch {
    if (stored) return fromStored(ticker, stored, true, "Showing cached data because the provider request failed.");
    return {
      ticker,
      status: "unavailable",
      snapshot: null,
      score: null,
      lastUpdated: null,
      stale: false,
      message: "Market data is unavailable for this ticker.",
    };
  }
}
