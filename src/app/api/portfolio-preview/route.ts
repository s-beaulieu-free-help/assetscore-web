import { loadAccess } from "@/lib/billing/access";
import { buildStockPage } from "@/lib/fmp";
import { getStockSnapshot } from "@/lib/stock-snapshot";

export async function GET(request: Request) {
  const access = await loadAccess();
  if (!access.canUseAdvancedPortfolioAnalysis) {
    return Response.json({ error: "Portfolio previews are part of Pro." }, { status: 403 });
  }
  const ticker = new URL(request.url).searchParams.get("ticker")?.trim().toUpperCase() ?? "";
  if (!/^[A-Z0-9.-]{1,12}$/.test(ticker)) {
    return Response.json({ error: "Enter a ticker symbol." }, { status: 400 });
  }
  try {
    const stock = buildStockPage(await getStockSnapshot(ticker));
    return Response.json({
      ticker: stock.ticker,
      name: stock.name,
      score: stock.score,
      sector: stock.sector,
      industry: stock.industry,
      isEtf: stock.isEtf,
      statementDate: stock.statementDate,
      pillars: stock.pillars.map((pillar) => ({ label: pillar.label, score: pillar.score })),
    });
  } catch {
    return Response.json({ error: "That symbol could not be loaded." }, { status: 404 });
  }
}
