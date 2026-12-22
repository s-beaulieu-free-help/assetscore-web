import { cache } from "react";
import type { FmpSnapshot } from "@/lib/fmp";
import { selectStockSnapshot } from "@/lib/stock-snapshot-select";
import { getValidatedSnapshot, ValidatedSnapshotError } from "@/lib/validated-snapshot";
import { classifyPopulation } from "@/lib/universe-population";
import { loadProductionOnDemandPage } from "@/lib/on-demand-page";
import { parseTicker } from "@/lib/stocks";
import { refreshProductionCuratedQuote } from "@/lib/curated-quote-refresh-production";

async function loadMarketstackSnapshot(symbol: string): Promise<FmpSnapshot> {
  const ticker = parseTicker(symbol);
  if (!ticker) throw new ValidatedSnapshotError("invalid-ticker", "Ticker is invalid.", 404);
  if (classifyPopulation(ticker) === "on_demand") {
    const page = await loadProductionOnDemandPage(ticker);
    if (!page.snapshot) {
      throw new ValidatedSnapshotError("latest-price-unavailable", page.message, 404);
    }
    return page.snapshot;
  }
  await refreshProductionCuratedQuote(ticker);
  return getValidatedSnapshot(ticker);
}

/**
 * Production entry for stock snapshots.
 * Uses stored Marketstack prices and SEC fundamentals.
 * On-demand tickers are retrieved only when a page requests them.
 * Failures do not fall back to FMP.
 */
export const getStockSnapshot = cache(async (symbol: string): Promise<FmpSnapshot> => {
  return selectStockSnapshot(symbol, {
    loadValidated: loadMarketstackSnapshot,
  });
});

export async function getListedMarketQuote(symbol: string) {
  try {
    const snapshot = await getStockSnapshot(symbol);
    return {
      price: snapshot.price,
      marketCap: snapshot.marketCap,
      exchange: snapshot.exchange && snapshot.exchange !== "—" ? snapshot.exchange : null,
      history: snapshot.history,
    };
  } catch {
    return null;
  }
}
