import { FREE_EVALUATION_LIMIT_FALLBACK } from "@/lib/billing/plans";

const TICKER = /^[A-Z][A-Z0-9.-]{0,9}$/;

export const GUEST_STOCK_COOKIE = "as_guest_stock";
export const GUEST_STOCK_LIMIT = FREE_EVALUATION_LIMIT_FALLBACK;

export function tickerFromStockPath(path: string) {
  const pathname = path.split("?")[0] ?? "";
  let segment = pathname.match(/^\/stocks\/([^/]+)\/?$/)?.[1];
  if (!segment) return null;
  try {
    segment = decodeURIComponent(segment);
  } catch {
    return null;
  }
  const ticker = segment.trim().toUpperCase();
  if (!TICKER.test(ticker)) return null;
  return ticker;
}

function monthKey(now: Date) {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

function rememberedTickers(seenRaw: string | undefined, now: Date) {
  const month = monthKey(now);
  const [storedMonth, list] = (seenRaw ?? "").split(":");
  if (storedMonth !== month) return { month, tickers: [] as string[] };
  const tickers = [...new Set((list ?? "").split(",").map((item) => item.trim().toUpperCase()).filter((item) => TICKER.test(item)))];
  return { month, tickers };
}

export function guestStockGate(pathname: string, seenRaw: string | undefined, signedIn: boolean, now = new Date()) {
  const ticker = tickerFromStockPath(pathname);
  if (!ticker || signedIn) return { action: "continue" as const };
  const { month, tickers } = rememberedTickers(seenRaw, now);
  if (tickers.includes(ticker)) return { action: "continue" as const };
  if (tickers.length >= GUEST_STOCK_LIMIT) return { action: "register" as const, ticker };
  return { action: "remember" as const, ticker, cookie: `${month}:${[...tickers, ticker].join(",")}` };
}

export function isPrefetchRequest(getHeader: (name: string) => string | null) {
  const purpose = getHeader("purpose") ?? getHeader("sec-purpose");
  return (
    getHeader("next-router-prefetch") === "1" ||
    getHeader("next-router-segment-prefetch") === "1" ||
    getHeader("x-middleware-prefetch") === "1" ||
    purpose === "prefetch"
  );
}

export function afterSignupPath(next: string) {
  const ticker = tickerFromStockPath(next);
  if (!ticker) return next;
  return `/stocks/${ticker}?welcome=1`;
}
