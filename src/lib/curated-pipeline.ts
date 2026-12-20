import { assertScheduledTicker, scheduledUniverse } from "./universe-population";
import type { MarketstackBudgetLedger } from "./marketstack-budget";

export type CuratedRefreshResult = {
  processed: string[];
  rejected: string[];
  failures: Array<{ ticker: string; error: string }>;
  marketstackCalls: number;
};

export async function runCuratedScheduledRefresh(options: {
  tickers?: string[];
  budget: MarketstackBudgetLedger;
  refreshTicker: (ticker: string) => Promise<{ calls: number }>;
  curated?: Set<string>;
}): Promise<CuratedRefreshResult> {
  const universe = options.curated ? [...options.curated].sort() : scheduledUniverse();
  const requested = options.tickers ?? universe;
  const processed: string[] = [];
  const rejected: string[] = [];
  const failures: Array<{ ticker: string; error: string }> = [];
  let marketstackCalls = 0;

  for (const raw of requested) {
    let ticker: string;
    try {
      ticker = options.curated ? assertScheduledTicker(raw, options.curated) : assertScheduledTicker(raw);
    } catch {
      rejected.push(raw);
      continue;
    }
    if (!universe.includes(ticker)) {
      rejected.push(ticker);
      continue;
    }
    try {
      if (options.budget.remaining("curated") < 1) {
        throw new Error("Marketstack curated budget is exhausted.");
      }
      await options.budget.consume("curated", 1);
      const result = await options.refreshTicker(ticker);
      marketstackCalls += result.calls;
      processed.push(ticker);
    } catch (error) {
      failures.push({ ticker, error: error instanceof Error ? error.message : "failed" });
    }
  }

  return { processed, rejected, failures, marketstackCalls };
}
