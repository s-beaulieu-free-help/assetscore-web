import { parseTicker } from "./stocks";
import { classifyPopulation } from "./universe-population";
import { cachedQuoteIsCurrent, validateProviderEodQuote, type CachedQuote } from "./quote-freshness";
import { newOwnerToken, type CoordinationClient } from "./shared-coordination";

export type CuratedQuoteStore = {
  readQuote(ticker: string): Promise<(CachedQuote & { currency: string | null; exchange: string | null }) | null>;
  writeQuote(quote: {
    ticker: string;
    trading_date: string;
    close: number;
    currency: string | null;
    exchange: string | null;
    retrieved_at: string;
  }): Promise<void>;
};

export type CuratedQuoteRefreshDeps = {
  store: CuratedQuoteStore;
  coordination: Pick<CoordinationClient, "acquireLease" | "releaseLease"> | null;
  fetchLatest(ticker: string): Promise<Record<string, unknown> | null>;
  now?: Date;
  leaseTtlMs?: number;
  curated?: Set<string>;
};

export type CuratedQuoteRefreshResult = {
  ticker: string;
  refreshed: boolean;
  requestedProvider: boolean;
  quote: (CachedQuote & { currency: string | null; exchange: string | null }) | null;
  reason: string;
};

const inflight = new Map<string, Promise<CuratedQuoteRefreshResult>>();

export function resetCuratedQuoteRefreshForTests() {
  inflight.clear();
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function refreshOnce(ticker: string, deps: CuratedQuoteRefreshDeps): Promise<CuratedQuoteRefreshResult> {
  const now = deps.now ?? new Date();
  const previous = await deps.store.readQuote(ticker);
  if (cachedQuoteIsCurrent(previous, now)) {
    return { ticker, refreshed: false, requestedProvider: false, quote: previous, reason: "cached quote covers the latest completed session" };
  }

  const coordination = deps.coordination;
  if (!coordination) {
    return { ticker, refreshed: false, requestedProvider: false, quote: previous, reason: "quote coordination is unavailable" };
  }

  const ownerToken = newOwnerToken();
  const jobId = `curated:${ticker}:price`;
  let acquired = false;
  let fencing = 0;
  try {
    const lease = await coordination.acquireLease({
      ticker,
      refreshType: "price",
      ownerToken,
      jobId,
      ttlMs: deps.leaseTtlMs ?? 15_000,
      now,
    });
    acquired = lease.acquired;
    fencing = Number(lease.fencing_token ?? 0);
    if (!acquired) {
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        await sleep(25);
        const latest = await deps.store.readQuote(ticker);
        if (latest && cachedQuoteIsCurrent(latest, deps.now ?? new Date())) {
          return { ticker, refreshed: false, requestedProvider: false, quote: latest, reason: "another refresh completed" };
        }
      }
      const latest = await deps.store.readQuote(ticker);
      return { ticker, refreshed: false, requestedProvider: false, quote: latest ?? previous, reason: "another refresh is in progress" };
    }

    const rechecked = await deps.store.readQuote(ticker);
    if (cachedQuoteIsCurrent(rechecked, now)) {
      return { ticker, refreshed: false, requestedProvider: false, quote: rechecked, reason: "cached quote became current after the lease" };
    }

    let payload: Record<string, unknown> | null = null;
    try {
      payload = await deps.fetchLatest(ticker);
    } catch (error) {
      const quota = error instanceof Error && /quota-exhausted|budget is exhausted/i.test(error.message);
      return {
        ticker,
        refreshed: false,
        requestedProvider: !quota,
        quote: rechecked ?? previous,
        reason: quota ? "curated quote budget is exhausted" : "provider quote refresh failed",
      };
    }

    const validated = validateProviderEodQuote(ticker, payload, now);
    if (!validated) {
      return { ticker, refreshed: false, requestedProvider: true, quote: rechecked ?? previous, reason: "provider quote response was invalid" };
    }

    const retrievedAt = (deps.now ?? new Date()).toISOString();
    try {
      await deps.store.writeQuote({
        ticker,
        trading_date: validated.trading_date,
        close: validated.close,
        currency: validated.currency,
        exchange: validated.exchange,
        retrieved_at: retrievedAt,
      });
    } catch {
      return { ticker, refreshed: false, requestedProvider: true, quote: rechecked ?? previous, reason: "quote cache commit failed" };
    }

    return {
      ticker,
      refreshed: true,
      requestedProvider: true,
      quote: {
        trading_date: validated.trading_date,
        close: validated.close,
        retrieved_at: retrievedAt,
        validation_status: "valid",
        currency: validated.currency,
        exchange: validated.exchange,
      },
      reason: "latest available end-of-day close stored",
    };
  } catch (error) {
    const quota = error instanceof Error && /quota-exhausted|budget is exhausted/i.test(error.message);
    return {
      ticker,
      refreshed: false,
      requestedProvider: false,
      quote: previous,
      reason: quota ? "curated quote budget is exhausted" : "quote refresh could not be coordinated",
    };
  } finally {
    if (acquired) {
      try {
        await coordination.releaseLease({
          ticker,
          refreshType: "price",
          ownerToken,
          fencingToken: fencing,
        });
      } catch {
        // Lease expiry releases ownership if the explicit release fails.
      }
    }
  }
}

/**
 * Refreshes a curated latest quote only when the stored quote is stale or
 * does not cover the latest completed US session. Failures keep the previous quote.
 */
export async function refreshCuratedQuoteIfNeeded(rawTicker: string, deps: CuratedQuoteRefreshDeps): Promise<CuratedQuoteRefreshResult> {
  const ticker = parseTicker(rawTicker);
  if (!ticker) {
    return { ticker: String(rawTicker), refreshed: false, requestedProvider: false, quote: null, reason: "ticker is invalid" };
  }
  if (classifyPopulation(ticker, deps.curated) !== "curated") {
    return { ticker, refreshed: false, requestedProvider: false, quote: null, reason: "ticker is not curated" };
  }
  const existing = inflight.get(ticker);
  if (existing) return existing;
  const pending = refreshOnce(ticker, deps).finally(() => {
    inflight.delete(ticker);
  });
  inflight.set(ticker, pending);
  return pending;
}
