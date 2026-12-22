import { lastExpectedUsSession } from "./us-market-calendar";
import { isIsoPeriodDate } from "./annual-statement-date";

export type QuoteSnapshot = {
  priceDate?: string | null;
  history?: Array<{ date: string; price?: number }> | null;
};

export function quoteMarketDate(snapshot: QuoteSnapshot | null | undefined): string | null {
  if (!snapshot) return null;
  if (isIsoPeriodDate(snapshot.priceDate)) return snapshot.priceDate;
  const last = snapshot.history?.at(-1)?.date;
  return isIsoPeriodDate(last) ? last : null;
}

export function quoteCoversLatestSession(snapshot: QuoteSnapshot | null | undefined, now = new Date()): boolean {
  const marketDate = quoteMarketDate(snapshot);
  if (!marketDate) return false;
  return marketDate >= lastExpectedUsSession(now);
}

export function priceCacheIsFresh(
  cache: {
    snapshot: QuoteSnapshot | null;
    price_expires_at: string | null;
    history_expires_at: string | null;
  } | null,
  now = new Date(),
): boolean {
  if (!cache?.snapshot) return false;
  const priceTtl = cache.price_expires_at != null && Date.parse(cache.price_expires_at) > now.getTime();
  const historyTtl = cache.history_expires_at != null && Date.parse(cache.history_expires_at) > now.getTime();
  return priceTtl && historyTtl && quoteCoversLatestSession(cache.snapshot, now);
}
