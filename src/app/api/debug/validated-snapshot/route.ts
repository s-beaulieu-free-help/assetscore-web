import { NextResponse } from "next/server";
import { buildStockPage } from "@/lib/fmp";
import { parseTicker } from "@/lib/stocks";
import {
  buildValidatedSnapshot,
  createProductionValidatedStore,
  ValidatedSnapshotError,
} from "@/lib/validated-snapshot";

/**
 * Preview/debug only: forces the validated Marketstack/SEC adapter for a
 * single symbol. Does not enable production cutover and does not fall back to FMP.
 *
 * Allowed when ASSETSCORE_VALIDATED_DEBUG=1, or on Vercel preview, or outside
 * NODE_ENV=production.
 */
function debugAllowed() {
  if (process.env.ASSETSCORE_VALIDATED_DEBUG === "1") return true;
  if (process.env.VERCEL_ENV === "preview") return true;
  if (process.env.NODE_ENV !== "production") return true;
  return false;
}

export async function GET(request: Request) {
  if (!debugAllowed()) {
    return NextResponse.json({ error: "Validated snapshot debug is disabled." }, { status: 403 });
  }

  const url = new URL(request.url);
  const raw = url.searchParams.get("symbol") ?? url.searchParams.get("ticker") ?? "";
  const ticker = parseTicker(raw);
  if (!ticker) {
    return NextResponse.json({ error: "Provide a valid symbol query parameter." }, { status: 400 });
  }

  try {
    const snapshot = await buildValidatedSnapshot(ticker, createProductionValidatedStore());
    const stock = buildStockPage(snapshot);
    return NextResponse.json({
      source: "validated",
      symbol: ticker,
      snapshot: {
        symbol: snapshot.symbol,
        companyName: snapshot.companyName,
        price: snapshot.price,
        change: snapshot.change,
        pe: snapshot.pe,
        revenueGrowth: snapshot.revenueGrowth,
        netMargin: snapshot.netMargin,
        currentRatio: snapshot.currentRatio,
        debtToEquity: snapshot.debtToEquity,
        yearLow: snapshot.yearLow,
        yearHigh: snapshot.yearHigh,
        sector: snapshot.sector,
        statementDate: snapshot.statementDate,
        historyPoints: snapshot.history.length,
        fetchedAt: snapshot.fetchedAt,
      },
      score: stock.score,
      band: stock.band,
      pillars: stock.pillars.map((pillar) => ({
        label: pillar.label,
        score: pillar.score,
        omitted: Boolean(pillar.omitted),
      })),
      methodologyVersion: stock.methodologyVersion,
    });
  } catch (error) {
    if (error instanceof ValidatedSnapshotError) {
      return NextResponse.json(
        { source: "validated", error: error.message, code: error.code },
        { status: error.status },
      );
    }
    return NextResponse.json({ source: "validated", error: "Validated snapshot failed." }, { status: 500 });
  }
}
