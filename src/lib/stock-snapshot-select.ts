import { validatedDataSourceEnabled } from "@/lib/data-source";
import type { FmpSnapshot } from "@/lib/fmp";

/**
 * Pure selector used by getStockSnapshot and unit tests.
 * When validated is selected, callers must not fall back to FMP on failure.
 */
export async function selectStockSnapshot(
  symbol: string,
  loaders: {
    source?: string;
    loadFmp: (symbol: string) => Promise<FmpSnapshot>;
    loadValidated: (symbol: string) => Promise<FmpSnapshot>;
  },
): Promise<FmpSnapshot> {
  if (validatedDataSourceEnabled(loaders.source)) {
    return loaders.loadValidated(symbol);
  }
  return loaders.loadFmp(symbol);
}
