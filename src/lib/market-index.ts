import { createProductionValidatedStore } from "@/lib/validated-snapshot";
import { finitePrice } from "@/lib/data-eligibility";
import type { PricePoint } from "@/lib/fmp";

export type IndexSeries = {
  symbol: string;
  name: string;
  price: number;
  change: number;
  history: PricePoint[];
  fetchedAt: string;
};

/** Reads stored Marketstack index prices. Does not call FMP or invent missing levels. */
export async function getMarketIndexSeries(symbol: string): Promise<IndexSeries | null> {
  const store = createProductionValidatedStore();
  const latest = await store.getLatestPrice(symbol);
  const price = finitePrice(latest ? Number(latest.close) : null);
  if (!latest || price == null) return null;
  const bars = await store.getNormalizedBars(symbol);
  const history = bars
    .map((bar) => {
      const value = finitePrice(bar.close);
      return value == null ? null : { date: bar.trading_date, price: value };
    })
    .filter((point): point is PricePoint => point != null);
  const previous = history.length >= 2 ? history[history.length - 2].price : price;
  return {
    symbol,
    name: symbol,
    price,
    change: price - previous,
    history,
    fetchedAt: latest.trading_date ? `${latest.trading_date}T00:00:00.000Z` : new Date().toISOString(),
  };
}
