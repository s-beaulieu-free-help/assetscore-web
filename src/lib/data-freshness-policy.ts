export type DataCategory =
  | "latest_price"
  | "historical_prices"
  | "sec_fundamentals"
  | "derived_metrics"
  | "stock_score";

export type FreshnessPolicy = {
  category: DataCategory;
  maxAgeMs: number;
};

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Separate freshness windows. Prices and fundamentals are not treated as the same. */
export const FRESHNESS_POLICIES: Record<DataCategory, FreshnessPolicy> = {
  latest_price: { category: "latest_price", maxAgeMs: 4 * DAY },
  historical_prices: { category: "historical_prices", maxAgeMs: 4 * DAY },
  sec_fundamentals: { category: "sec_fundamentals", maxAgeMs: 24 * HOUR },
  derived_metrics: { category: "derived_metrics", maxAgeMs: 24 * HOUR },
  stock_score: { category: "stock_score", maxAgeMs: 24 * HOUR },
};

export type CacheRecord = {
  ticker: string;
  provider: "marketstack" | "sec" | "derived";
  category: DataCategory;
  retrievedAt: string;
  asOf: string | null;
  expiresAt: string;
  status: "success" | "failure" | "partial";
};

export function expiresAtFor(category: DataCategory, retrievedAt: Date): string {
  return new Date(retrievedAt.getTime() + FRESHNESS_POLICIES[category].maxAgeMs).toISOString();
}

export function isFresh(record: CacheRecord | null | undefined, now: Date = new Date()): boolean {
  if (!record || record.status === "failure") return false;
  return Date.parse(record.expiresAt) > now.getTime();
}

export function cacheKey(ticker: string, category: DataCategory): string {
  return `${ticker}|${category}`;
}
