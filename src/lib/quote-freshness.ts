import { FRESHNESS_POLICIES } from "./data-freshness-policy";
import { etCalendarDate, isUsEquityTradingDay, lastExpectedUsSession, sessionCloseMinutesEt, etMinutesSinceMidnight } from "./us-market-calendar";
import { isIsoPeriodDate } from "./annual-statement-date";

export type QuoteFreshnessStatus = "current" | "stale" | "unavailable";

export type CachedQuote = {
  trading_date: string;
  close: number;
  retrieved_at: string | null;
  validation_status: string;
};

export type ProviderEodQuote = {
  symbol: string;
  trading_date: string;
  close: number;
  exchange: string | null;
  currency: string | null;
  providerTimestamp: string | null;
};

export function quoteCoversLatestCompletedSession(tradingDate: string | null | undefined, now = new Date()): boolean {
  if (!isIsoPeriodDate(tradingDate)) return false;
  return tradingDate >= lastExpectedUsSession(now);
}

export function retrievalTimestampIsFresh(retrievedAt: string | null | undefined, now = new Date()): boolean {
  if (!retrievedAt) return false;
  const parsed = Date.parse(retrievedAt);
  if (!Number.isFinite(parsed)) return false;
  return parsed + FRESHNESS_POLICIES.latest_price.maxAgeMs > now.getTime();
}

export function cachedQuoteIsCurrent(quote: CachedQuote | null | undefined, now = new Date()): boolean {
  if (!quote || quote.validation_status !== "valid" || !(quote.close > 0)) return false;
  if (!retrievalTimestampIsFresh(quote.retrieved_at, now)) return false;
  return quoteCoversLatestCompletedSession(quote.trading_date, now);
}

export function quoteFreshnessStatus(quote: CachedQuote | null | undefined, now = new Date()): QuoteFreshnessStatus {
  if (!quote || quote.validation_status !== "valid" || !(quote.close > 0) || !isIsoPeriodDate(quote.trading_date)) return "unavailable";
  return cachedQuoteIsCurrent(quote, now) ? "current" : "stale";
}

/**
 * Marketstack EOD dates are session dates. A timestamp is preserved only when
 * the payload includes a time that is not the midnight session stamp.
 */
export function providerTimestampFromEodDate(value: string | null | undefined): string | null {
  if (!value) return null;
  if (/T00:00:00/.test(value) || !value.includes("T")) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function validateProviderEodQuote(
  ticker: string,
  row: Record<string, unknown> | null | undefined,
  now = new Date(),
): ProviderEodQuote | null {
  if (!row) return null;
  const symbol = typeof row.symbol === "string" ? row.symbol.toUpperCase() : "";
  if (symbol && symbol !== ticker) return null;
  const close = typeof row.close === "number" ? row.close : typeof row.close === "string" ? Number(row.close) : NaN;
  const rawDate = typeof row.date === "string" ? row.date : "";
  const tradingDate = rawDate.slice(0, 10);
  if (!Number.isFinite(close) || close <= 0 || !isIsoPeriodDate(tradingDate)) return null;
  if (!isUsEquityTradingDay(tradingDate)) return null;
  const today = etCalendarDate(now);
  if (tradingDate > today) return null;
  if (tradingDate === today && etMinutesSinceMidnight(now) < sessionCloseMinutesEt(today)) return null;
  return {
    symbol: ticker,
    trading_date: tradingDate,
    close,
    exchange: typeof row.exchange_code === "string" ? row.exchange_code : typeof row.exchange === "string" ? row.exchange : null,
    currency: typeof row.price_currency === "string" ? row.price_currency : null,
    providerTimestamp: providerTimestampFromEodDate(rawDate),
  };
}

/** A fundamentals write must not replace the quote retrieval timestamp. */
export function preserveQuoteTimestamps<T extends { retrieved_at: string | null; trading_date: string; close: number }>(
  quote: T,
  _fundamentalsRetrievedAt: string,
): T {
  void _fundamentalsRetrievedAt;
  return quote;
}
