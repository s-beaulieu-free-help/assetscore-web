import { revalidateTag } from "next/cache";
import { accountedMarketstackPage } from "@/lib/marketstack-accounted";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { getProductionRpcStore } from "@/lib/shared-coordination-rpc";
import { validatedSnapshotTag } from "@/lib/validated-cache";
import { refreshCuratedQuoteIfNeeded, type CuratedQuoteStore } from "@/lib/curated-quote-refresh";
import { classifyPopulation } from "@/lib/universe-population";
import { parseTicker } from "@/lib/stocks";

function productionStore(): CuratedQuoteStore | null {
  const db = createSupabaseAdmin();
  if (!db) return null;
  return {
    async readQuote(ticker) {
      const { data, error } = await db
        .from("latest_prices")
        .select("ticker,trading_date,close,currency,exchange,validation_status,retrieved_at")
        .eq("ticker", ticker)
        .maybeSingle();
      if (error || !data) return null;
      return {
        trading_date: String(data.trading_date).slice(0, 10),
        close: Number(data.close),
        retrieved_at: data.retrieved_at == null ? null : String(data.retrieved_at),
        validation_status: String(data.validation_status),
        currency: data.currency == null ? null : String(data.currency),
        exchange: data.exchange == null ? null : String(data.exchange),
      };
    },
    async writeQuote(quote) {
      const { data: existing, error: readError } = await db
        .from("latest_prices")
        .select("retrieved_at,validation_status,trading_date")
        .eq("ticker", quote.ticker)
        .maybeSingle();
      if (readError) throw new Error("latest price read failed");
      if (
        existing?.validation_status === "valid" &&
        existing.retrieved_at &&
        String(existing.retrieved_at) > quote.retrieved_at &&
        String(existing.trading_date).slice(0, 10) >= quote.trading_date
      ) {
        return;
      }
      const { error } = await db.from("latest_prices").upsert(
        {
          ticker: quote.ticker,
          trading_date: quote.trading_date,
          close: quote.close,
          currency: quote.currency,
          exchange: quote.exchange,
          retrieved_at: quote.retrieved_at,
          validation_status: "valid",
        },
        { onConflict: "ticker" },
      );
      if (error) throw new Error("latest price commit failed");
    },
  };
}

/** Stock-page quote refresh for curated tickers. Failures leave the stored quote unchanged. */
export async function refreshProductionCuratedQuote(rawTicker: string): Promise<void> {
  const ticker = parseTicker(rawTicker);
  if (!ticker || classifyPopulation(ticker) !== "curated") return;
  const store = productionStore();
  if (!store) return;
  try {
    const coordination = getProductionRpcStore();
    const result = await refreshCuratedQuoteIfNeeded(ticker, {
      store,
      coordination,
      async fetchLatest(symbol) {
        const page = await accountedMarketstackPage<Record<string, unknown>>("curated", "/v2/eod/latest", { symbols: symbol });
        return page.data[0] ?? null;
      },
    });
    if (result.refreshed) {
      try {
        revalidateTag(validatedSnapshotTag(ticker));
      } catch {
        // Cache revalidation is unavailable outside a Next.js request.
      }
    }
  } catch {
    // The stock page continues with the previously stored quote.
  }
}
