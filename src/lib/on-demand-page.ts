import { classifyPopulation } from "./universe-population";
import { loadMarketstackBudgetConfig } from "./marketstack-budget";
import { createProductionValidatedStore, type ValidatedStore, ValidatedSnapshotError } from "./validated-snapshot";
import { finitePrice } from "./data-eligibility";
import { parseTicker } from "./stocks";
import type { FmpSnapshot } from "./fmp";
import { scoreSnapshot } from "./score";
import type { OnDemandStatus } from "./on-demand-pipeline";
import type { OnDemandRuntime } from "./on-demand-pipeline";
import { FRESHNESS_POLICIES } from "./data-freshness-policy";
import { getProductionRpcStore } from "./shared-coordination-rpc";
import { loadSharedOnDemandPage } from "./shared-on-demand";
import { createSharedProductionProviders } from "./shared-production-providers";
import { isIsoPeriodDate } from "./annual-statement-date";
import { priceCacheIsFresh, quoteMarketDate } from "./on-demand-quote";
import { canonicalMetadataFromStoredScore, preloadCanonicalCompanyfacts, scoreCanonicalStoredData } from "./canonical-stored-data";
import { validateCanonicalSnapshot } from "./canonical-snapshot-integrity";

export type ProductionOnDemandPage = {
  ticker: string;
  status: OnDemandStatus;
  snapshot: FmpSnapshot | null;
  score: number | null;
  lastUpdated: string | null;
  stale: boolean;
  message: string;
};

export async function buildStoredOnDemandSnapshot(ticker: string, store: ValidatedStore): Promise<FmpSnapshot | null> {
  const latest = await store.getLatestPrice(ticker);
  const price = finitePrice(latest ? Number(latest.close) : null);
  if (!latest || price == null) return null;
  const [bars, facts, actions, decisions] = await Promise.all([
    store.getNormalizedBars(ticker),
    store.getSecFacts(ticker),
    store.getCorporateActions ? store.getCorporateActions(ticker) : Promise.resolve([]),
    store.getNormalizationDecisions ? store.getNormalizationDecisions(ticker) : Promise.resolve([]),
  ]);
  await preloadCanonicalCompanyfacts(ticker);
  const inputs = scoreCanonicalStoredData({
    ticker,
    price,
    bars,
    coverageGates: false,
    actions,
    decisions,
  });
  void facts;
  return {
    symbol: ticker,
    companyName: ticker,
    exchange: latest.exchange && latest.exchange.trim() !== "" ? latest.exchange : "—",
    price,
    change: inputs.history.length >= 2 ? inputs.history[inputs.history.length - 1].price - inputs.history[inputs.history.length - 2].price : 0,
    marketCap: inputs.marketCap,
    pe: inputs.pe,
    annualPe: null,
    revenue: inputs.revenue,
    revenueGrowth: inputs.revenueGrowth,
    netMargin: inputs.netMargin,
    currentRatio: inputs.currentRatio,
    debtToEquity: inputs.debtToEquity,
    operatingIncome: inputs.operatingIncome,
    eps: inputs.eps,
    shareholdersEquity: inputs.shareholdersEquity,
    operatingCashFlow: inputs.operatingCashFlow,
    cash: inputs.cash,
    currentLiabilities: inputs.currentLiabilities,
    currentAssets: inputs.currentAssets,
    inventory: inputs.inventory,
    totalDebt: inputs.totalDebt,
    interestExpense: inputs.interestExpense,
    exceptionalGainLoss: inputs.exceptionalGainLoss,
    volume: null,
    yearLow: inputs.yearLow,
    yearHigh: inputs.yearHigh,
    sector: null,
    industry: null,
    isEtf: false,
    statementDate: inputs.statementDate,
    fetchedAt: latest.trading_date ? `${latest.trading_date}T00:00:00.000Z` : new Date().toISOString(),
    priceDate: isIsoPeriodDate(latest.trading_date) ? latest.trading_date : quoteMarketDate({ history: inputs.history }),
    providerUpdatedAt: null,
    cacheRetrievedAt: null,
    history: inputs.history,
    canonicalMetadata: canonicalMetadataFromStoredScore(inputs),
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

function scoreValidatedSnapshot(snapshot: FmpSnapshot) {
  if (!validateCanonicalSnapshot(snapshot).accepted) return { score: null as number | null, canonical: false };
  return { score: scoreSnapshot({ ...snapshot }).score, canonical: true };
}

function fromStored(ticker: string, snapshot: FmpSnapshot, stale: boolean, message: string): ProductionOnDemandPage {
  const scored = scoreValidatedSnapshot(snapshot);
  return {
    ticker,
    status: stale ? "stale" : scored.score == null ? "partial" : "ready",
    snapshot,
    score: scored.score,
    lastUpdated: snapshot.providerUpdatedAt ?? snapshot.priceDate ?? null,
    stale,
    message: scored.canonical ? message : "Canonical snapshot metadata is absent or invalid. Score omitted.",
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
  store: ValidatedStore = createProductionValidatedStore(),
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
      const scored = scoreValidatedSnapshot(cached.snapshot);
      return {
        ticker,
        status: scored.score == null ? "partial" : "ready",
        snapshot: cached.snapshot,
        score: scored.score,
        lastUpdated: cached.snapshot.providerUpdatedAt ?? cached.price_retrieved_at ?? cached.snapshot.priceDate ?? null,
        stale: false,
        message: !scored.canonical
          ? "Canonical snapshot metadata is absent or invalid. Score omitted."
          : scored.score == null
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
        scoreValidatedSnapshot(stored).score == null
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
      scoreValidatedSnapshot(stored).score == null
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
