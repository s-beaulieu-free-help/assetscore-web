import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { recordDailyCount } from "@/lib/analytics";
import { loadAccess } from "@/lib/billing/access";
import { DeletePortfolioButton, PortfolioEditor, type HoldingView } from "@/components/portfolio-editor";
import { PortfolioHistoryChart } from "@/components/portfolio-history-chart";
import { PortfolioQualityView, type PortfolioHistoryPoint } from "@/components/portfolio-quality-view";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { buildStockPage } from "@/lib/fmp";
import { getStockSnapshot } from "@/lib/stock-snapshot";
import { entryShareUpdates, type AllocationStrategy, type InputMode } from "@/lib/portfolio-allocation";
import { shareFillWrite } from "@/lib/portfolio-holding-write";
import { applyShareFillDisplay, type ShareFillResult } from "@/lib/portfolio-share-fill";
import { portfolioHistory, type HoldingSnapshot } from "@/lib/portfolio-history";
import { analyzePortfolio, PORTFOLIO_METHODOLOGY_VERSION, presentPortfolio } from "@/lib/portfolio-quality";
import { recordPortfolioSnapshot } from "@/lib/portfolio-snapshots";
import { loadViewer } from "@/lib/viewer";

type PortfolioPageProps = {
  params: Promise<{ id: string }>;
};

type PortfolioRecord = {
  id: string;
  user_id: string;
  name: string;
  status: string;
  input_mode?: string | null;
  allocation_strategy?: string | null;
  base_value?: number | string | null;
};

type StoredHolding = {
  id: string;
  ticker: string;
  allocation: number | string;
  amount?: number | string | null;
  shares?: number | string | null;
  freeze_price?: number | string | null;
  freeze_price_date?: string | null;
  freeze_source?: string | null;
  freeze_currency?: string | null;
  freeze_exchange?: string | null;
};

type SnapshotRow = {
  snapshot_date: string;
  ops: number | null;
  cqs: number | null;
  pcs: number | null;
  coverage: number | null;
  sectors: { sector: string; allocation: number }[] | null;
  dimensions: { label: string; score: number | null }[] | null;
};

export async function generateMetadata(): Promise<Metadata> {
  return { title: "Portfolio analysis · AssetScore", robots: { index: false, follow: false } };
}

export default async function PortfolioPage({ params }: PortfolioPageProps) {
  const { id } = await params;
  await recordDailyCount("portfolio_page_view");
  const [{ supabase, user }, access] = await Promise.all([loadViewer(), loadAccess()]);
  if (!supabase) notFound();

  const portfolioResult = await supabase
    .from("portfolios")
    .select("id, user_id, name, status, input_mode, allocation_strategy, base_value")
    .eq("id", id)
    .maybeSingle();
  const legacyPortfolio = portfolioResult.error
    ? await supabase.from("portfolios").select("id, user_id, name, status").eq("id", id).maybeSingle()
    : null;
  const portfolio = (portfolioResult.data ?? legacyPortfolio?.data) as PortfolioRecord | null;
  if (!portfolio) notFound();
  const inputMode: InputMode = portfolio.input_mode === "dollar" ? "dollar" : "percent";
  const strategy: AllocationStrategy = portfolio.allocation_strategy === "market" ? "market" : "fixed";
  const baseValue = numberOrNull(portfolio.base_value);

  const holdingResult = await supabase
    .from("portfolio_stocks")
    .select("id, ticker, allocation, amount, shares, freeze_price, freeze_price_date, freeze_source, freeze_currency, freeze_exchange")
    .eq("portfolio_id", portfolio.id)
    .order("created_at", { ascending: true });
  const shareHoldings = holdingResult.error
    ? await supabase.from("portfolio_stocks").select("id, ticker, allocation, amount, shares").eq("portfolio_id", portfolio.id).order("created_at", { ascending: true })
    : null;
  const legacyHoldings = holdingResult.error && shareHoldings?.error
    ? await supabase.from("portfolio_stocks").select("id, ticker, allocation").eq("portfolio_id", portfolio.id).order("created_at", { ascending: true })
    : null;
  const storedRows = (holdingResult.data ?? shareHoldings?.data ?? legacyHoldings?.data ?? []) as StoredHolding[];
  const freezeKnown = !holdingResult.error;

  const snapshotResult = await supabase
    .from("portfolio_analysis_snapshots")
    .select("snapshot_date, ops, cqs, pcs, coverage, sectors, dimensions")
    .eq("portfolio_id", portfolio.id)
    .eq("methodology_version", PORTFOLIO_METHODOLOGY_VERSION)
    .order("snapshot_date", { ascending: true });

  const quoted: HoldingView[] = await Promise.all(
    storedRows.map(async (row) => {
      const allocation = Number(row.allocation);
      const amount = numberOrNull(row.amount);
      const shares = numberOrNull(row.shares);
      try {
        const stock = buildStockPage(await getStockSnapshot(row.ticker));
        return {
          id: row.id,
          ticker: row.ticker,
          allocation,
          amount,
          shares,
          freezePrice: numberOrNull(row.freeze_price),
          freezePriceDate: row.freeze_price_date ?? null,
          freezeSource: row.freeze_source ?? null,
          freezeCurrency: row.freeze_currency ?? null,
          freezeExchange: row.freeze_exchange ?? null,
          freezeKnown,
          price: stock.price,
          name: stock.name,
          score: stock.score,
          band: stock.band,
          pillars: stock.pillars.map((pillar) => ({ label: pillar.label, score: pillar.score })),
          sector: stock.sector,
          industry: stock.industry,
          isEtf: stock.isEtf,
          statementDate: stock.statementDate,
        };
      } catch {
        return {
          id: row.id,
          ticker: row.ticker,
          allocation,
          amount,
          shares,
          freezePrice: numberOrNull(row.freeze_price),
          freezePriceDate: row.freeze_price_date ?? null,
          freezeSource: row.freeze_source ?? null,
          freezeCurrency: row.freeze_currency ?? null,
          freezeExchange: row.freeze_exchange ?? null,
          freezeKnown,
          price: null,
          name: "Market data unavailable",
          score: null,
          band: null,
          pillars: [],
          sector: null,
          industry: null,
          isEtf: false,
          statementDate: null,
        };
      }
    }),
  );
  const owner = user?.id === portfolio.user_id;
  const shareUpdates = owner ? entryShareUpdates(quoted, { mode: inputMode, baseValue }) : [];
  const fillResults: ShareFillResult[] = [];
  if (shareUpdates.length > 0) {
    for (const update of shareUpdates) {
      const current = quoted.find((holding) => holding.id === update.id);
      const payload = current ? shareFillWrite(current, update, null) : null;
      if (!payload) {
        fillResults.push({
          id: update.id,
          error: { code: null, message: "Share count was not saved because a complete freeze set is unavailable." },
          updatedIds: [],
        });
        continue;
      }
      const written = await supabase.from("portfolio_stocks").update(payload).eq("id", update.id).select("id");
      fillResults.push({
        id: update.id,
        error: written.error,
        updatedIds: (written.data ?? []).map((row) => String(row.id)),
      });
    }
  }
  const holdings = applyShareFillDisplay(quoted, shareUpdates, fillResults);

  const stored = snapshotResult.error ? [] : ((snapshotResult.data ?? []) as SnapshotRow[]);
  const today = new Date().toISOString().slice(0, 10);
  const previousRow = [...stored].reverse().find((row) => row.snapshot_date < today);
  const analysis = analyzePortfolio(
    holdings.map((holding) => ({
      ticker: holding.ticker,
      name: holding.name,
      allocation: holding.allocation,
      score: holding.score,
      sector: holding.sector,
      industry: holding.industry,
      isEtf: holding.isEtf,
      statementDate: holding.statementDate,
      pillars: holding.pillars,
    })),
    previousRow ? { snapshotDate: previousRow.snapshot_date, ops: previousRow.ops, cqs: previousRow.cqs, pcs: previousRow.pcs } : null,
  );
  const todayRow = stored.find((row) => row.snapshot_date === today);
  const unchanged =
    todayRow != null &&
    todayRow.ops === analysis.overall.score &&
    todayRow.cqs === analysis.company.score &&
    todayRow.pcs === analysis.construction.score &&
    (todayRow.coverage == null ? analysis.company.coverage == null : Math.abs(Number(todayRow.coverage) - (analysis.company.coverage ?? Number.NaN)) < 0.05);
  const recorded = owner && !unchanged ? await recordPortfolioSnapshot(user?.id, portfolio.user_id, portfolio.id, analysis) : false;
  const advanced = owner && access.canUseAdvancedPortfolioAnalysis;
  const visible = presentPortfolio(analysis, advanced);
  const history: PortfolioHistoryPoint[] = advanced
    ? stored.map((row) => ({
        snapshotDate: row.snapshot_date,
        ops: row.ops,
        cqs: row.cqs,
        pcs: row.pcs,
        coverage: row.coverage == null ? null : Number(row.coverage),
        sectors: Array.isArray(row.sectors) ? row.sectors : [],
        dimensions: Array.isArray(row.dimensions) ? row.dimensions : [],
      }))
    : [];
  if (recorded) {
    const fresh: PortfolioHistoryPoint = {
      snapshotDate: today,
      ops: analysis.overall.score,
      cqs: analysis.company.score,
      pcs: analysis.construction.score,
      coverage: analysis.company.coverage,
      sectors: analysis.construction.sector.allocations,
      dimensions: analysis.company.pillars,
    };
    const existing = history.findIndex((point) => point.snapshotDate === today);
    if (existing >= 0) history[existing] = fresh;
    else history.push(fresh);
  }

  const guideCreation = portfolio.status !== "complete" && owner && access.canUseAdvancedPortfolioAnalysis;

  return (
    <div>
      <SiteHeader />
      <main
        className={
          guideCreation
            ? "mx-auto flex min-h-[calc(100dvh-4.25rem)] w-full max-w-6xl flex-col items-center justify-center px-6 py-10 text-center"
            : "mx-auto w-full max-w-6xl px-6 pt-16 pb-24"
        }
      >
        <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase">
          <Link href="/portfolios" className="hover:text-foreground">
            Portfolios
          </Link>
        </p>
        <h1 className="mt-4 text-4xl font-medium tracking-[-0.045em] sm:text-5xl">{portfolio.name}</h1>
        <p className="mt-4 text-sm text-muted">{portfolio.status === "complete" ? "Complete" : "Draft"}</p>
        {guideCreation ? null : (
          <PortfolioQualityView
            name={portfolio.name}
            analysis={visible}
            advanced={advanced}
            history={history}
            holdings={
              advanced
                ? holdings.map((holding) => ({
                    ticker: holding.ticker,
                    name: holding.name,
                    allocation: holding.allocation,
                    score: holding.score,
                    sector: holding.sector,
                    industry: holding.industry,
                    isEtf: holding.isEtf,
                    statementDate: holding.statementDate,
                    pillars: holding.pillars,
                  }))
                : []
            }
          />
        )}
        {guideCreation ? null : <PortfolioHistorySection portfolioId={portfolio.id} />}
        <PortfolioEditor
          id={portfolio.id}
          name={portfolio.name}
          status={portfolio.status}
          canEdit={owner && access.canUseAdvancedPortfolioAnalysis}
          holdings={holdings}
          inputMode={inputMode}
          strategy={strategy}
          baseValue={baseValue}
        />
        {owner ? <DeletePortfolioButton id={portfolio.id} /> : null}
      </main>
      <SiteFooter />
    </div>
  );
}

async function PortfolioHistorySection({ portfolioId }: { portfolioId: string }) {
  const { supabase } = await loadViewer();
  if (!supabase) return <PortfolioHistoryChart points={[]} />;
  const [days, holdings] = await Promise.all([
    supabase.from("portfolio_history_days").select("snapshot_date").eq("portfolio_id", portfolioId).order("snapshot_date"),
    supabase.from("portfolio_holding_history").select("portfolio_id,snapshot_date,ticker,shares,close_price,price_date,market_value,allocation_percent,currency").eq("portfolio_id", portfolioId),
  ]);
  if (days.error || holdings.error) return <PortfolioHistoryChart points={[]} />;
  const snapshots: HoldingSnapshot[] = ((holdings.data ?? []) as Array<Record<string, unknown>>).flatMap((row) => {
    const shares = Number(row.shares);
    const closePrice = row.close_price == null ? null : Number(row.close_price);
    const marketValue = row.market_value == null ? null : Number(row.market_value);
    if (!(shares > 0)) return [];
    return [{
      portfolioId: String(row.portfolio_id),
      snapshotDate: String(row.snapshot_date),
      ticker: String(row.ticker),
      shares,
      closePrice: closePrice != null && Number.isFinite(closePrice) ? closePrice : null,
      priceDate: row.price_date == null ? null : String(row.price_date),
      marketValue: marketValue != null && Number.isFinite(marketValue) ? marketValue : null,
      allocationPercent: row.allocation_percent == null ? null : Number(row.allocation_percent),
      currency: typeof row.currency === "string" ? row.currency : "USD",
    }];
  });
  const dates = ((days.data ?? []) as { snapshot_date: string }[]).map((row) => row.snapshot_date);
  return <PortfolioHistoryChart points={portfolioHistory(snapshots, dates)} />;
}

function numberOrNull(value: number | string | null | undefined) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}
