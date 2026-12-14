import { cache } from "react";
import { getFmpSnapshot, type FmpSnapshot } from "@/lib/fmp";
import { selectStockSnapshot } from "@/lib/stock-snapshot-select";
import { getValidatedSnapshot } from "@/lib/validated-snapshot";

/**
 * Production entry for stock snapshots.
 * Default (flag off / unset): FMP.
 * ASSETSCORE_DATA_SOURCE=validated: Supabase Marketstack/SEC adapter only —
 * no silent FMP fallback on validated failures.
 */
export const getStockSnapshot = cache(async (symbol: string): Promise<FmpSnapshot> => {
  return selectStockSnapshot(symbol, {
    loadFmp: getFmpSnapshot,
    loadValidated: getValidatedSnapshot,
  });
});
