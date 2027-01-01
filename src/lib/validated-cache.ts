/**
 * Cache tags and revalidation helpers for validated market data.
 * Call revalidate helpers from ingest jobs after successful writes (separate authorization).
 */

export const VALIDATED_SNAPSHOT_CACHE_VERSION = "v1";
export const SCORE_HISTORY_CACHE_VERSION = "v1";

/** Snapshot TTL: quotes/prices update intraday; 5 minutes keeps pages fresh enough. */
export const VALIDATED_SNAPSHOT_REVALIDATE_SECONDS = 300;

/** Score history updates on a daily-ish cadence; 1 hour is conservative. */
export const SCORE_HISTORY_REVALIDATE_SECONDS = 3600;

export function validatedSnapshotTag(ticker: string): string {
  return `validated-snapshot:${ticker.toUpperCase()}`;
}

export function scoreHistoryTag(ticker: string): string {
  return `score-history:${ticker.toUpperCase()}`;
}

export function validatedSnapshotCacheKey(ticker: string): string[] {
  return ["validated-snapshot", VALIDATED_SNAPSHOT_CACHE_VERSION, "m5-phase11-reconciliation-1", ticker.toUpperCase()];
}

export function scoreHistoryCacheKey(ticker: string): string[] {
  return ["score-history", SCORE_HISTORY_CACHE_VERSION, ticker.toUpperCase()];
}
