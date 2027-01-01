import { parseTicker } from "./stocks";
import { isFresh } from "./data-freshness-policy";
import { quoteCoversLatestSession } from "./on-demand-quote";
import { assertOnDemandTicker, classifyPopulation, curatedTickerSet } from "./universe-population";
import { IsolatedMarketStore } from "./isolated-market-store";
import { RefreshJobRegistry, type RefreshJob } from "./refresh-jobs";
import { MarketstackBudgetError, MarketstackBudgetLedger, MARKETSTACK_REQUEST_TIMEOUT_MS } from "./marketstack-budget";
import { ingestOnDemandSec, type CompanyIdentity, type SecProvider } from "./on-demand-sec";
import { ingestOnDemandPrices, type PriceProvider } from "./on-demand-prices";
import { preloadCanonicalCompanyfacts } from "./canonical-stored-data";
import { buildOnDemandSnapshot, scoreOnDemandSnapshot } from "./on-demand-snapshot";
import { barHistorySinceDate } from "./validated-snapshot";
import type { FmpSnapshot } from "./fmp";

export type OnDemandStatus =
  | "ready"
  | "stale"
  | "partial"
  | "pending"
  | "quota-exhausted"
  | "unavailable"
  | "unsupported";

export type OnDemandPageResult = {
  ticker: string;
  population: "on_demand";
  status: OnDemandStatus;
  snapshot: FmpSnapshot | null;
  score: number | null;
  lastUpdated: string | null;
  stale: boolean;
  job: RefreshJob | null;
  message: string;
  metrics: {
    marketstackCalls: number;
    secRequests: number;
    duplicateCallsPrevented: number;
    cacheHit: boolean;
  };
};

export type OnDemandRuntime = {
  store: IsolatedMarketStore;
  jobs: RefreshJobRegistry;
  budget: MarketstackBudgetLedger;
  sec: SecProvider;
  prices: PriceProvider;
  identities: Map<string, CompanyIdentity>;
  executionEnabled: boolean;
  pageWaitMs: number;
  curated?: Set<string>;
};

const UNSUPPORTED = new Set<string>();

export function createIsolatedOnDemandRuntime(partial: Partial<OnDemandRuntime> & Pick<OnDemandRuntime, "sec" | "prices" | "budget">): OnDemandRuntime {
  return {
    store: partial.store ?? new IsolatedMarketStore(),
    jobs: partial.jobs ?? new RefreshJobRegistry(),
    budget: partial.budget,
    sec: partial.sec,
    prices: partial.prices,
    identities: partial.identities ?? new Map(),
    executionEnabled: partial.executionEnabled ?? true,
    pageWaitMs: partial.pageWaitMs ?? 25,
    curated: partial.curated,
  };
}

function lastUpdated(runtime: OnDemandRuntime, ticker: string): string | null {
  const stamps = [
    runtime.store.getCache(ticker, "latest_price")?.retrievedAt,
    runtime.store.getCache(ticker, "sec_fundamentals")?.retrievedAt,
  ].filter((value): value is string => Boolean(value));
  return stamps.sort().at(-1) ?? null;
}

async function pageFromStore(runtime: OnDemandRuntime, ticker: string, extras: Partial<OnDemandPageResult> = {}): Promise<OnDemandPageResult> {
  await preloadCanonicalCompanyfacts(ticker);
  const identity = runtime.identities.get(ticker);
  const snapshot = buildOnDemandSnapshot(ticker, runtime.store, identity);
  const scored = snapshot ? scoreOnDemandSnapshot(snapshot) : null;
  const latestCache = runtime.store.getCache(ticker, "latest_price");
  const secCache = runtime.store.getCache(ticker, "sec_fundamentals");
  const latestFresh = isFresh(latestCache) && quoteCoversLatestSession(snapshot);
  const secFresh = isFresh(secCache);
  const stale = Boolean(snapshot) && ((latestCache != null && !latestFresh) || (secCache != null && !secFresh));
  let status: OnDemandStatus = "unavailable";
  if (snapshot && scored?.score != null && !stale && secFresh) status = "ready";
  else if (snapshot && stale) status = "stale";
  else if (snapshot) status = "partial";
  return {
    ticker,
    population: "on_demand",
    status: extras.status ?? status,
    snapshot,
    score: scored?.score ?? null,
    lastUpdated: lastUpdated(runtime, ticker),
    stale: extras.stale ?? stale,
    job: extras.job ?? runtime.jobs.get(`on_demand:${ticker}:bundle`) ?? null,
    message: extras.message ?? (snapshot ? "On-demand data loaded." : "No stored data is available yet."),
    metrics: extras.metrics ?? {
      marketstackCalls: 0,
      secRequests: 0,
      duplicateCallsPrevented: 0,
      cacheHit: Boolean(snapshot) && latestFresh && secFresh,
    },
  };
}

async function refreshTicker(
  runtime: OnDemandRuntime,
  ticker: string,
): Promise<{ marketstackCalls: number; secRequests: number; stale: boolean; quotaExhausted: boolean }> {
  const sec = await ingestOnDemandSec({ ticker, store: runtime.store, provider: runtime.sec });
  runtime.identities.set(ticker, sec.identity);
  const prices = await ingestOnDemandPrices({
    ticker,
    store: runtime.store,
    provider: runtime.prices,
    budget: runtime.budget,
    historyFrom: barHistorySinceDate(),
    timeoutMs: MARKETSTACK_REQUEST_TIMEOUT_MS,
  });
  await preloadCanonicalCompanyfacts(ticker);
  const snapshot = buildOnDemandSnapshot(ticker, runtime.store, sec.identity);
  if (snapshot) {
    const scored = scoreOnDemandSnapshot(snapshot);
    runtime.store.scores.set(ticker, { ticker, score: scored.score, retrievedAt: new Date().toISOString() });
    runtime.store.markCache({
      ticker,
      provider: "derived",
      category: "stock_score",
      retrievedAt: new Date(),
      asOf: snapshot.statementDate,
      status: scored.score == null ? "partial" : "success",
    });
  }
  return {
    marketstackCalls: prices.marketstackCalls,
    secRequests: sec.secRequests,
    stale: prices.stale,
    quotaExhausted: Boolean(prices.quotaExhausted),
  };
}

export async function loadOnDemandPage(rawTicker: string, runtime: OnDemandRuntime): Promise<OnDemandPageResult> {
  const parsed = parseTicker(rawTicker);
  if (!parsed) {
    return {
      ticker: String(rawTicker),
      population: "on_demand",
      status: "unsupported",
      snapshot: null,
      score: null,
      lastUpdated: null,
      stale: false,
      job: null,
      message: "Ticker is invalid.",
      metrics: { marketstackCalls: 0, secRequests: 0, duplicateCallsPrevented: 0, cacheHit: false },
    };
  }
  const curated = runtime.curated ?? curatedTickerSet();
  if (classifyPopulation(parsed, curated) !== "on_demand") {
    return {
      ticker: parsed,
      population: "on_demand",
      status: "unsupported",
      snapshot: null,
      score: null,
      lastUpdated: null,
      stale: false,
      job: null,
      message: "On-demand pipeline cannot process curated tickers.",
      metrics: { marketstackCalls: 0, secRequests: 0, duplicateCallsPrevented: 0, cacheHit: false },
    };
  }
  const ticker = assertOnDemandTicker(parsed, curated);
  if (UNSUPPORTED.has(ticker)) {
    return await pageFromStore(runtime, ticker, { status: "unsupported", message: "Ticker is unsupported." });
  }

  const cached = await pageFromStore(runtime, ticker);
  if (cached.snapshot && !cached.stale && (cached.status === "ready" || cached.status === "partial")) {
    return { ...cached, metrics: { ...cached.metrics, cacheHit: true } };
  }

  if (!runtime.executionEnabled) {
    if (cached.snapshot) {
      return {
        ...cached,
        status: cached.stale ? "stale" : cached.status,
        message: "Showing stored data. On-demand provider execution is disabled.",
      };
    }
    return await pageFromStore(runtime, ticker, {
      status: "unavailable",
      message: "On-demand retrieval is disabled until Marketstack limits are verified.",
    });
  }

  const beforeCreated = runtime.jobs.created;
  let refreshError: string | null = null;
  let callMetrics = { marketstackCalls: 0, secRequests: 0, stale: false, quotaExhausted: false };
  const work = runtime.jobs.joinOrCreate({ ticker, population: "on_demand" }, async () => {
    try {
      callMetrics = await refreshTicker(runtime, ticker);
    } catch (error) {
      refreshError = error instanceof Error ? error.message : "refresh failed";
      if (/missing CIK|unsupported/i.test(refreshError)) UNSUPPORTED.add(ticker);
      throw error;
    }
  });

  const waited = await Promise.race([
    work.then((job) => ({ job, timedOut: false })),
    new Promise<{ job: RefreshJob | null; timedOut: boolean }>((resolve) => {
      setTimeout(() => resolve({ job: runtime.jobs.get(`on_demand:${ticker}:bundle`) ?? null, timedOut: true }), runtime.pageWaitMs);
    }),
  ]);

  if (waited.timedOut) {
    return await pageFromStore(runtime, ticker, {
      status: cached.snapshot ? cached.status : "pending",
      job: waited.job,
      message: cached.snapshot ? "Refreshing stored data." : "Retrieving data for this ticker.",
    });
  }

  const job = waited.job;
  const duplicateCallsPrevented = runtime.jobs.created === beforeCreated ? 1 : Math.max(0, runtime.jobs.joined);
  if (job?.state === "quarantined") {
    return await pageFromStore(runtime, ticker, {
      status: "unsupported",
      job,
      message: job.error ?? "Ticker is unsupported.",
      metrics: { marketstackCalls: 0, secRequests: 0, duplicateCallsPrevented, cacheHit: false },
    });
  }
  if (refreshError && /quota-exhausted|budget is exhausted/i.test(refreshError)) {
    const stored = await pageFromStore(runtime, ticker);
    return {
      ...stored,
      status: stored.snapshot ? "stale" : "quota-exhausted",
      stale: Boolean(stored.snapshot),
      job,
      message: stored.snapshot
        ? "Marketstack on-demand budget is exhausted. Showing cached data."
        : "Marketstack on-demand budget is exhausted.",
      metrics: { marketstackCalls: 0, secRequests: 0, duplicateCallsPrevented, cacheHit: Boolean(stored.snapshot) },
    };
  }
  if (job?.state === "failed") {
    const stored = await pageFromStore(runtime, ticker);
    return {
      ...stored,
      status: stored.snapshot ? stored.status : "unavailable",
      job,
      message: job.error ?? "Refresh failed.",
      metrics: { ...callMetrics, duplicateCallsPrevented, cacheHit: Boolean(stored.snapshot) },
    };
  }
  return await pageFromStore(runtime, ticker, {
    job,
    status: callMetrics.stale ? "stale" : undefined,
    stale: callMetrics.stale ? true : undefined,
    message: callMetrics.quotaExhausted
      ? "Marketstack on-demand budget is exhausted. Showing cached data."
      : callMetrics.stale
        ? "Showing cached data because a fresh retrieval was unavailable."
        : undefined,
    metrics: {
      marketstackCalls: callMetrics.marketstackCalls,
      secRequests: callMetrics.secRequests,
      duplicateCallsPrevented,
      cacheHit: false,
    },
  });
}

export function resetUnsupportedTickers() {
  UNSUPPORTED.clear();
}

export { MarketstackBudgetError };
