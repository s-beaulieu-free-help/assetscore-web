import type { FmpSnapshot } from "@/lib/fmp";

/**
 * Production selector. Always uses the Marketstack/SEC adapter.
 * Failures never fall back to FMP.
 */
export async function selectStockSnapshot(
  symbol: string,
  loaders: {
    source?: string;
    loadFmp?: (symbol: string) => Promise<FmpSnapshot>;
    loadValidated: (symbol: string) => Promise<FmpSnapshot>;
  },
): Promise<FmpSnapshot> {
  void loaders.loadFmp;
  void loaders.source;
  return loaders.loadValidated(symbol);
}
