import { MarketstackBudgetError, type MarketstackBudgetLedger } from "./marketstack-budget";
import type { IsolatedMarketStore, PriceBar } from "./isolated-market-store";
import { quoteCoversLatestSession } from "./on-demand-quote";

export type PriceProvider = {
  accountsRequests?: boolean;
  fetchLatest(ticker: string): Promise<{ trading_date: string; close: number; exchange: string | null }>;
  fetchHistory(ticker: string, fromDate: string): Promise<PriceBar[]>;
};

export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function ingestOnDemandPrices(options: {
  ticker: string;
  store: IsolatedMarketStore;
  provider: PriceProvider;
  budget: MarketstackBudgetLedger;
  historyFrom: string;
  timeoutMs: number;
  now?: Date;
}): Promise<{ marketstackCalls: number; usedCache: boolean; stale: boolean; quotaExhausted?: boolean }> {
  const now = options.now ?? new Date();
  const latestCache = options.store.getCache(options.ticker, "latest_price");
  const historyCache = options.store.getCache(options.ticker, "historical_prices");
  const latestRow = options.store.getLatest(options.ticker);
  const latestFresh = Boolean(
    latestCache &&
      Date.parse(latestCache.expiresAt) > now.getTime() &&
      latestRow &&
      quoteCoversLatestSession({ priceDate: latestRow.trading_date }, now),
  );
  const historyFresh = historyCache && Date.parse(historyCache.expiresAt) > now.getTime() && options.store.getBars(options.ticker).length > 0;
  if (latestFresh && historyFresh) {
    return { marketstackCalls: 0, usedCache: true, stale: false };
  }

  const estimated = (latestFresh ? 0 : 1) + (historyFresh ? 0 : options.provider.accountsRequests ? 2 : 1);
  if (options.provider.accountsRequests) {
    if (options.budget.remaining("on_demand", now) < estimated) {
      if (options.store.getLatest(options.ticker)) {
        return { marketstackCalls: 0, usedCache: true, stale: true, quotaExhausted: true };
      }
      throw new MarketstackBudgetError("quota-exhausted", "Marketstack on_demand budget is exhausted.");
    }
  } else {
    try {
      await options.budget.consume("on_demand", historyFresh ? 1 : 2, now);
    } catch (error) {
      if (error instanceof MarketstackBudgetError && options.store.getLatest(options.ticker)) {
        return { marketstackCalls: 0, usedCache: true, stale: true, quotaExhausted: true };
      }
      throw error;
    }
  }

  let calls = 0;
  if (!latestFresh) {
    let latest: { trading_date: string; close: number; exchange: string | null };
    try {
      latest = await withTimeout(options.provider.fetchLatest(options.ticker), options.timeoutMs, "Marketstack latest");
    } catch (error) {
      if (error instanceof MarketstackBudgetError && options.store.getLatest(options.ticker)) {
        return { marketstackCalls: calls, usedCache: true, stale: true, quotaExhausted: true };
      }
      throw error;
    }
    calls += 1;
    options.store.upsertLatest({
      ticker: options.ticker,
      trading_date: latest.trading_date,
      close: latest.close,
      currency: "USD",
      exchange: latest.exchange,
      validation_status: "valid",
    });
    options.store.markCache({
      ticker: options.ticker,
      provider: "marketstack",
      category: "latest_price",
      retrievedAt: now,
      asOf: latest.trading_date,
      status: "success",
    });
  }
  if (!historyFresh) {
    const bars = await withTimeout(
      options.provider.fetchHistory(options.ticker, options.historyFrom),
      options.timeoutMs,
      "Marketstack history",
    );
    calls += 1;
    options.store.upsertBars(options.ticker, bars);
    options.store.markCache({
      ticker: options.ticker,
      provider: "marketstack",
      category: "historical_prices",
      retrievedAt: now,
      asOf: bars.at(-1)?.trading_date ?? null,
      status: bars.length ? "success" : "partial",
    });
  }
  return { marketstackCalls: calls, usedCache: false, stale: false };
}
