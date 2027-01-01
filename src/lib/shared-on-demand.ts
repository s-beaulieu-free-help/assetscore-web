import { parseTicker } from "./stocks";
import { classifyPopulation } from "./universe-population";
import { FRESHNESS_POLICIES } from "./data-freshness-policy";
import { scoreSnapshot } from "./score";
import type { FmpSnapshot } from "./fmp";
import { isIsoPeriodDate } from "./annual-statement-date";
import { priceCacheIsFresh, quoteMarketDate } from "./on-demand-quote";
import { canonicalMarketCap, canonicalPe, yearRange } from "./scoring-inputs";
import { validateCanonicalSnapshot, type CanonicalSnapshotMetadata } from "./canonical-snapshot-integrity";
import {
  newOwnerToken,
  SharedCoordinationError,
  type CoordinationClient,
  type RefreshType,
  type SharedCacheRow,
} from "./shared-coordination";

export type SharedRefreshProviders = {
  fetchLatest(ticker: string): Promise<{ trading_date: string; close: number; exchange: string | null }>;
  fetchHistory(ticker: string): Promise<Array<{ trading_date: string; high: number | null; low: number | null; close: number }>>;
  fetchFundamentals(ticker: string): Promise<{
    name: string;
    sector: string | null;
    industry: string | null;
    revenueGrowth: number | null;
    netMargin: number | null;
    currentRatio: number | null;
    debtToEquity: number | null;
    eps: number | null;
    shares: number | null;
    accession: string | null;
    revenue?: number | null;
    operatingIncome?: number | null;
    shareholdersEquity?: number | null;
    operatingCashFlow?: number | null;
    cash?: number | null;
    currentLiabilities?: number | null;
    currentAssets?: number | null;
    inventory?: number | null;
    totalDebt?: number | null;
    interestExpense?: number | null;
    exceptionalGainLoss?: number | null;
    statementDate?: string | null;
    canonicalMetadata?: CanonicalSnapshotMetadata | null;
  }>;
};

export type SharedPageResult = {
  ticker: string;
  status: "ready" | "stale" | "partial" | "pending" | "quota-exhausted" | "unavailable" | "unsupported";
  snapshot: FmpSnapshot | null;
  score: number | null;
  stale: boolean;
  message: string;
  lastUpdated: string | null;
  cacheGeneration: number | null;
  operations: number;
  marketstackCalls: number;
  secCalls: number;
  refreshOwner: boolean;
};

export type SharedInstanceStats = {
  marketstackCalls: number;
  secCalls: number;
  refreshes: number;
};

function isFresh(expiresAt: string | null | undefined, now: Date) {
  if (!expiresAt) return false;
  return Date.parse(expiresAt) > now.getTime();
}

function validatedStatementDate(value: string | null | undefined): string | null {
  return isIsoPeriodDate(value) ? value : null;
}

function quoteUpdatedAt(cache: SharedCacheRow): string | null {
  return cache.snapshot?.providerUpdatedAt ?? cache.price_retrieved_at ?? quoteMarketDate(cache.snapshot) ?? null;
}

function cachedLatest(snapshot: FmpSnapshot | null): { trading_date: string; close: number; exchange: string | null } | null {
  if (!snapshot) return null;
  const tradingDate = quoteMarketDate(snapshot);
  if (!tradingDate || !Number.isFinite(snapshot.price) || snapshot.price <= 0) return null;
  return { trading_date: tradingDate, close: snapshot.price, exchange: snapshot.exchange };
}

function pageFromCache(
  ticker: string,
  cache: SharedCacheRow,
  extras: Partial<SharedPageResult>,
  operations: number,
): SharedPageResult {
  const snapshot = cache.snapshot;
  const canonical = snapshot ? validateCanonicalSnapshot(snapshot).accepted : false;
  const scored = snapshot && canonical ? scoreSnapshot({ ...snapshot }) : null;
  return {
    ticker,
    status: extras.status ?? (snapshot ? (scored?.score == null ? "partial" : "ready") : "unavailable"),
    snapshot,
    score: scored?.score ?? null,
    stale: extras.stale ?? false,
    message: extras.message ?? "Shared cache loaded.",
    lastUpdated: quoteUpdatedAt(cache),
    cacheGeneration: cache.cache_generation ?? null,
    operations,
    marketstackCalls: extras.marketstackCalls ?? 0,
    secCalls: extras.secCalls ?? 0,
    refreshOwner: extras.refreshOwner ?? false,
  };
}

function buildSnapshot(
  ticker: string,
  latest: { trading_date: string; close: number; exchange: string | null },
  bars: Array<{ trading_date: string; high: number | null; low: number | null; close: number }>,
  fundamentals: Awaited<ReturnType<SharedRefreshProviders["fetchFundamentals"]>> | null,
  previous: FmpSnapshot | null,
  now: Date,
  priceRefreshed: boolean,
): FmpSnapshot | null {
  if (!Number.isFinite(latest.close) || latest.close <= 0) return null;
  const priceDate = isIsoPeriodDate(latest.trading_date) ? latest.trading_date : quoteMarketDate(previous);
  if (priceRefreshed && !priceDate) return null;
  const history = bars
    .filter((bar) => Number.isFinite(bar.close) && bar.close > 0)
    .map((bar) => ({ date: bar.trading_date, price: bar.close }));
  const { yearLow, yearHigh } = yearRange(bars);
  const priorCanonical = previous && validateCanonicalSnapshot(previous).accepted ? previous : null;
  const refreshed = <T,>(value: T | null | undefined, prior: T | null | undefined) =>
    fundamentals ? (value ?? null) : (prior ?? null);
  const eps = refreshed(fundamentals?.eps, priorCanonical?.eps);
  const shares = fundamentals ? (fundamentals.shares ?? null) : null;
  return {
    symbol: ticker,
    companyName: fundamentals?.name ?? previous?.companyName ?? ticker,
    exchange: latest.exchange && latest.exchange.trim() !== "" ? latest.exchange : previous?.exchange ?? "—",
    price: latest.close,
    change: history.length >= 2 ? history[history.length - 1].price - history[history.length - 2].price : previous?.change ?? 0,
    marketCap: canonicalMarketCap(latest.close, shares),
    pe: canonicalPe(latest.close, eps),
    annualPe: null,
    revenue: refreshed(fundamentals?.revenue, priorCanonical?.revenue),
    revenueGrowth: refreshed(fundamentals?.revenueGrowth, priorCanonical?.revenueGrowth),
    netMargin: refreshed(fundamentals?.netMargin, priorCanonical?.netMargin),
    currentRatio: refreshed(fundamentals?.currentRatio, priorCanonical?.currentRatio),
    debtToEquity: refreshed(fundamentals?.debtToEquity, priorCanonical?.debtToEquity),
    operatingIncome: refreshed(fundamentals?.operatingIncome, priorCanonical?.operatingIncome),
    eps,
    shareholdersEquity: refreshed(fundamentals?.shareholdersEquity, priorCanonical?.shareholdersEquity),
    operatingCashFlow: refreshed(fundamentals?.operatingCashFlow, priorCanonical?.operatingCashFlow),
    cash: refreshed(fundamentals?.cash, priorCanonical?.cash),
    currentLiabilities: refreshed(fundamentals?.currentLiabilities, priorCanonical?.currentLiabilities),
    currentAssets: refreshed(fundamentals?.currentAssets, priorCanonical?.currentAssets),
    inventory: refreshed(fundamentals?.inventory, priorCanonical?.inventory),
    totalDebt: refreshed(fundamentals?.totalDebt, priorCanonical?.totalDebt),
    interestExpense: refreshed(fundamentals?.interestExpense, priorCanonical?.interestExpense),
    exceptionalGainLoss: refreshed(fundamentals?.exceptionalGainLoss, priorCanonical?.exceptionalGainLoss),
    volume: null,
    yearLow: yearLow ?? previous?.yearLow ?? null,
    yearHigh: yearHigh ?? previous?.yearHigh ?? null,
    sector: fundamentals?.sector ?? previous?.sector ?? null,
    industry: fundamentals?.industry ?? previous?.industry ?? null,
    isEtf: false,
    statementDate: fundamentals
      ? validatedStatementDate(fundamentals.statementDate)
      : validatedStatementDate(priorCanonical?.statementDate),
    fetchedAt: now.toISOString(),
    priceDate,
    providerUpdatedAt: priceRefreshed ? now.toISOString() : previous?.providerUpdatedAt ?? null,
    cacheRetrievedAt: priceRefreshed ? now.toISOString() : previous?.cacheRetrievedAt ?? null,
    history: history.length ? history : previous?.history ?? [],
    canonicalMetadata: fundamentals?.canonicalMetadata ?? priorCanonical?.canonicalMetadata ?? null,
  };
}

function quotaExhausted(error: unknown) {
  return error instanceof Error && /quota-exhausted|budget is exhausted/i.test(error.message);
}

function ambiguousFailure(error: unknown) {
  return error instanceof Error && /timed out|could not be reached|abort|unexpected/i.test(error.message);
}

async function sleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function countingClient(store: CoordinationClient): CoordinationClient {
  const operations = { db: 0 };
  const wrap = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => {
    return (...args: A) => {
      operations.db += 1;
      return fn(...args);
    };
  };
  return {
    operations,
    readCache: wrap(store.readCache.bind(store)),
    reserveQuota: wrap(store.reserveQuota.bind(store)),
    finalizeQuota: wrap(store.finalizeQuota.bind(store)),
    reconcileQuota: wrap(store.reconcileQuota.bind(store)),
    readUsage: wrap(store.readUsage.bind(store)),
    acquireLease: wrap(store.acquireLease.bind(store)),
    renewLease: wrap(store.renewLease.bind(store)),
    releaseLease: wrap(store.releaseLease.bind(store)),
    commitCache: wrap(store.commitCache.bind(store)),
    markFailed: wrap(store.markFailed.bind(store)),
  };
}

/**
 * Shared on-demand page load.
 * Fresh cache hits are read-only.
 * Refresh ownership, quota reservation, and cache commits are coordinated in Postgres.
 */
export async function loadSharedOnDemandPage(options: {
  ticker: string;
  store: CoordinationClient;
  providers: SharedRefreshProviders;
  stats: SharedInstanceStats;
  curated?: Set<string>;
  now?: Date;
  waitMs?: number;
  leaseTtlMs?: number;
  refreshType?: RefreshType;
  providersAccountRequests?: boolean;
}): Promise<SharedPageResult> {
  const store = countingClient(options.store);
  const startedOps = store.operations.db;
  const now = options.now ?? new Date();
  const waitMs = options.waitMs ?? 1500;
  const leaseTtlMs = options.leaseTtlMs ?? 15_000;
  const refreshType = options.refreshType ?? "bundle";
  const parsed = parseTicker(options.ticker);
  const ops = () => store.operations.db - startedOps;

  if (!parsed) {
    return {
      ticker: String(options.ticker),
      status: "unsupported",
      snapshot: null,
      score: null,
      stale: false,
      message: "Ticker is invalid.",
      lastUpdated: null,
      cacheGeneration: null,
      operations: ops(),
      marketstackCalls: 0,
      secCalls: 0,
      refreshOwner: false,
    };
  }
  if (classifyPopulation(parsed, options.curated) !== "on_demand") {
    return {
      ticker: parsed,
      status: "unsupported",
      snapshot: null,
      score: null,
      stale: false,
      message: "On-demand pipeline cannot process curated tickers.",
      lastUpdated: null,
      cacheGeneration: null,
      operations: ops(),
      marketstackCalls: 0,
      secCalls: 0,
      refreshOwner: false,
    };
  }

  const cache = await store.readCache(parsed);
  const priceFresh = priceCacheIsFresh(cache, now);
  const fundamentalsFresh = Boolean(cache && isFresh(cache.fundamentals_expires_at, now));
  if (cache?.snapshot && priceFresh && fundamentalsFresh) {
    return pageFromCache(parsed, cache, { message: "Shared cache hit." }, ops());
  }

  const ownerToken = newOwnerToken();
  const jobId = `on_demand:${parsed}:${refreshType}`;
  const lease = await store.acquireLease({
    ticker: parsed,
    refreshType,
    ownerToken,
    jobId,
    ttlMs: leaseTtlMs,
    now,
  });

  if (!lease.acquired) {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await sleep(25);
      const latest = await store.readCache(parsed);
      if (latest?.snapshot && Number(latest.cache_generation) > Number(cache?.cache_generation ?? 0) && latest.refresh_status !== "refreshing") {
        const freshNow = priceCacheIsFresh(latest, new Date()) && isFresh(latest.fundamentals_expires_at, new Date());
        return pageFromCache(
          parsed,
          latest,
          {
            status: freshNow ? "ready" : "stale",
            stale: !freshNow,
            message: freshNow ? "Shared refresh completed." : "Showing cached data while refresh coordination completed.",
          },
          ops(),
        );
      }
    }
    const latest = await store.readCache(parsed);
    if (latest?.snapshot) {
      return pageFromCache(
        parsed,
        latest,
        { status: "stale", stale: true, message: "Showing cached data while another refresh is in progress." },
        ops(),
      );
    }
    return {
      ticker: parsed,
      status: "pending",
      snapshot: null,
      score: null,
      stale: false,
      message: "Refresh is already in progress.",
      lastUpdated: latest?.last_attempted_refresh ?? null,
      cacheGeneration: latest?.cache_generation ?? null,
      operations: ops(),
      marketstackCalls: 0,
      secCalls: 0,
      refreshOwner: false,
    };
  }

  const fencing = Number(lease.fencing_token);
  let marketstackCalls = 0;
  let secCalls = 0;
  const reservations: string[] = [];

  try {
    const rechecked = await store.readCache(parsed);
    const priceStillFresh = priceCacheIsFresh(rechecked, now);
    const fundamentalsStillFresh = Boolean(rechecked && isFresh(rechecked.fundamentals_expires_at, now));
    if (rechecked?.snapshot && priceStillFresh && fundamentalsStillFresh) {
      return pageFromCache(parsed, rechecked, { message: "Shared cache became fresh after lease acquisition." }, ops());
    }

    const needsFundamentals = refreshType !== "price" && !fundamentalsStillFresh;
    const needsPrices = refreshType !== "sec" && !priceStillFresh;

    if (needsFundamentals || needsPrices) {
      await store.renewLease({
        ticker: parsed,
        refreshType,
        ownerToken,
        fencingToken: fencing,
        ttlMs: leaseTtlMs,
        now: options.now ?? new Date(),
      });
    }
    let fundamentals: Awaited<ReturnType<SharedRefreshProviders["fetchFundamentals"]>> | null = null;

    let latestPrice: { trading_date: string; close: number; exchange: string | null } | null = cachedLatest(rechecked?.snapshot ?? null);
    let bars =
      rechecked?.snapshot?.history.map((point) => ({
        trading_date: point.date,
        high: null as number | null,
        low: null as number | null,
        close: point.price,
      })) ?? [];

    if (needsPrices && options.providersAccountRequests) {
      try {
        options.stats.marketstackCalls += 1;
        marketstackCalls += 1;
        latestPrice = await options.providers.fetchLatest(parsed);
        options.stats.marketstackCalls += 1;
        marketstackCalls += 1;
        bars = await options.providers.fetchHistory(parsed);
      } catch (error) {
        if (quotaExhausted(error)) {
          try {
            await store.markFailed({
              ticker: parsed,
              refreshType,
              ownerToken,
              fencingToken: fencing,
            });
          } catch {
            // Ownership may already have moved.
          }
          if (rechecked?.snapshot) {
            return pageFromCache(
              parsed,
              rechecked,
              {
                status: "stale",
                stale: true,
                message: "Marketstack on-demand budget is exhausted. Showing cached data.",
                marketstackCalls: 0,
                secCalls,
                refreshOwner: true,
              },
              ops(),
            );
          }
          return {
            ticker: parsed,
            status: "quota-exhausted",
            snapshot: null,
            score: null,
            stale: false,
            message: "Marketstack on-demand budget is exhausted.",
            lastUpdated: rechecked ? quoteUpdatedAt(rechecked) : null,
            cacheGeneration: rechecked?.cache_generation ?? null,
            operations: ops(),
            marketstackCalls: 0,
            secCalls,
            refreshOwner: true,
          };
        }
        throw error;
      }
    } else if (needsPrices) {
      const reserveOne = async (endpoint: string, attempt: number) => {
        const reservation = await store.reserveQuota({
          idempotencyKey: `${jobId}:${ownerToken}:${endpoint}:${attempt}`,
          pipeline: "on_demand",
          endpoint,
          count: 1,
          jobId,
          now,
        });
        reservations.push(reservation.id);
        return reservation.id;
      };

      try {
        const latestId = await reserveOne("/v2/eod/latest", 1);
        options.stats.marketstackCalls += 1;
        marketstackCalls += 1;
        const latest = await options.providers.fetchLatest(parsed);
        await store.finalizeQuota(latestId, "consumed");
        latestPrice = latest;

        const historyId = await reserveOne("/v2/eod", 1);
        options.stats.marketstackCalls += 1;
        marketstackCalls += 1;
        bars = await options.providers.fetchHistory(parsed);
        await store.finalizeQuota(historyId, "consumed");
      } catch (error) {
        const outcome = ambiguousFailure(error) ? "ambiguous" : "failed";
        for (const id of reservations) {
          try {
            await store.finalizeQuota(id, outcome);
          } catch {
            // Already finalized reservations stay charged.
          }
        }
        if (quotaExhausted(error)) {
          try {
            await store.markFailed({
              ticker: parsed,
              refreshType,
              ownerToken,
              fencingToken: fencing,
            });
          } catch {
            // Ownership may already have moved.
          }
          if (rechecked?.snapshot) {
            return pageFromCache(
              parsed,
              rechecked,
              {
                status: "stale",
                stale: true,
                message: "Marketstack on-demand budget is exhausted. Showing cached data.",
                marketstackCalls,
                secCalls,
                refreshOwner: true,
              },
              ops(),
            );
          }
          return {
            ticker: parsed,
            status: "quota-exhausted",
            snapshot: null,
            score: null,
            stale: false,
            message: "Marketstack on-demand budget is exhausted.",
            lastUpdated: rechecked ? quoteUpdatedAt(rechecked) : null,
            cacheGeneration: rechecked?.cache_generation ?? null,
            operations: ops(),
            marketstackCalls,
            secCalls,
            refreshOwner: true,
          };
        }
        throw error;
      }
    }

    if (needsFundamentals) {
      fundamentals = await options.providers.fetchFundamentals(parsed);
      secCalls += 1;
      options.stats.secCalls += 1;
    }

    if (!latestPrice || latestPrice.close <= 0) {
      throw new Error("Marketstack latest price is unavailable.");
    }

    const snapshot = buildSnapshot(parsed, latestPrice, bars, fundamentals, rechecked?.snapshot ?? null, now, needsPrices);
    if (!snapshot) throw new Error("Marketstack latest price is unavailable.");

    await store.renewLease({
      ticker: parsed,
      refreshType,
      ownerToken,
      fencingToken: fencing,
      ttlMs: leaseTtlMs,
      now: options.now ?? new Date(),
    });

    const scored = validateCanonicalSnapshot(snapshot).accepted ? scoreSnapshot({ ...snapshot }) : { score: null };
    await store.commitCache({
      ticker: parsed,
      refreshType,
      ownerToken,
      fencingToken: fencing,
      snapshot,
      availability: scored.score == null ? "partial" : "ready",
      priceTtlMs: FRESHNESS_POLICIES.latest_price.maxAgeMs,
      fundamentalsTtlMs: FRESHNESS_POLICIES.sec_fundamentals.maxAgeMs,
      metadata: {
        priceProvider: "marketstack",
        fundamentalsProvider: "sec",
        accession: fundamentals?.accession ?? null,
        refreshScope: needsPrices && needsFundamentals ? "bundle" : needsPrices ? "price" : needsFundamentals ? "sec" : refreshType,
      },
      now: options.now ?? new Date(),
    });
    options.stats.refreshes += 1;

    const saved = await store.readCache(parsed);
    if (!saved?.snapshot) throw new Error("shared cache commit was not readable");
    return pageFromCache(
      parsed,
      saved,
      {
        status: scored.score == null ? "partial" : "ready",
        message: "Shared on-demand refresh completed.",
        marketstackCalls,
        secCalls,
        refreshOwner: true,
      },
      ops(),
    );
  } catch (error) {
    try {
      await store.markFailed({
        ticker: parsed,
        refreshType,
        ownerToken,
        fencingToken: fencing,
      });
    } catch {
      // Ownership may already have moved. Stale workers must not write.
    }
    const latest = await store.readCache(parsed);
    if (latest?.snapshot) {
      return pageFromCache(
        parsed,
        latest,
        {
          status: "stale",
          stale: true,
          message: "Showing cached data because the refresh failed.",
          marketstackCalls,
          secCalls,
          refreshOwner: true,
        },
        ops(),
      );
    }
    return {
      ticker: parsed,
      status: quotaExhausted(error) ? "quota-exhausted" : "unavailable",
      snapshot: null,
      score: null,
      stale: false,
      message: quotaExhausted(error)
        ? "Marketstack on-demand budget is exhausted."
        : error instanceof SharedCoordinationError
          ? "Shared refresh failed."
          : "Market data is unavailable for this ticker.",
      lastUpdated: null,
      cacheGeneration: latest?.cache_generation ?? null,
      operations: ops(),
      marketstackCalls,
      secCalls,
      refreshOwner: true,
    };
  } finally {
    try {
      await store.releaseLease({
        ticker: parsed,
        refreshType,
        ownerToken,
        fencingToken: fencing,
      });
    } catch {
      // Expired or stolen leases are left for expiry recovery.
    }
  }
}
