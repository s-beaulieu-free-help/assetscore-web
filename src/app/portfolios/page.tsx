import type { Metadata } from "next";
import Link from "next/link";
import { ProEnables } from "@/components/pro-enables";
import { UpgradeLink } from "@/components/upgrade-link";
import { PromotionSlot } from "@/components/promotion-slot";
import { loadAccess } from "@/lib/billing/access";
import { PRO_MONTHLY_PRICE } from "@/lib/billing/plans";
import { CountingNumber, ScoreGauge } from "@/components/score-gauge";
import { CreatePortfolioForm } from "@/components/portfolio-editor";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { buildStockPage } from "@/lib/fmp";
import { getStockSnapshot } from "@/lib/stock-snapshot";
import { analyzePortfolio, PORTFOLIO_METHODOLOGY_VERSION, scoreBand } from "@/lib/portfolio-quality";
import { scoreFillClass, scoreTextClass } from "@/lib/score";
import { createSupabaseServer } from "@/lib/supabase/server";
import { loadViewer } from "@/lib/viewer";

type PortfolioDatabase = NonNullable<Awaited<ReturnType<typeof createSupabaseServer>>>;

type PortfolioRow = { id: string; name: string; status: string };
type SnapshotRow = { portfolio_id: string; snapshot_date: string; ops: number | null; cqs: number | null; pcs: number | null };
type HoldingRow = { portfolio_id: string; ticker: string; allocation: number | string };

type PortfolioCard = {
  id: string;
  name: string;
  status: string;
  holdings: number | null;
  note: string;
  overall: number | null;
  company: number | null;
  construction: number | null;
};

export const metadata: Metadata = {
  title: "Portfolio analysis · AssetScore",
  description: "Score an investment portfolio from the allocation-weighted average of each holding's AssetScore.",
  robots: { index: false, follow: false },
};

export default async function PortfoliosPage() {
  const [{ supabase, user }, access] = await Promise.all([loadViewer(), loadAccess()]);
  const portfolios = supabase && user ? await loadPortfolioCards(supabase, user.id) : [];

  return (
    <div>
      <SiteHeader />
      <main className="mx-auto w-full max-w-6xl px-6 pt-16 pb-24">
        <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase">Portfolios</p>
        <h1 className="mt-4 text-4xl font-medium tracking-[-0.045em] sm:text-5xl">Your portfolios</h1>
        {user ? (
          <>
            {access.canCreatePortfolio ? (
              <CreatePortfolioForm />
            ) : (
              <div className="mt-6 max-w-xl">
                <p className="text-sm leading-6 text-foreground">Understand your portfolio&apos;s strengths and weaknesses.</p>
                <p className="mt-3 text-sm leading-6 text-muted">
                  Creating another portfolio needs Pro. Portfolios you already saved stay available.
                </p>
                <ProEnables className="mt-4" />
                <p className="mt-4 text-sm leading-6 text-muted">
                  Pro is {PRO_MONTHLY_PRICE.label}. A paid plan starts only when you subscribe. A new account includes 30
                  days with no credit card and no automatic charge.
                </p>
                <UpgradeLink href="/pricing" className="mt-4 inline-flex h-11 items-center rounded-full bg-accent px-5 text-sm font-medium text-ink">
                  See AssetScore Pro
                </UpgradeLink>
              </div>
            )}
            {portfolios.length ? (
              <ul className="mt-10 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {portfolios.map((portfolio) => (
                  <li key={portfolio.id}>
                    <PortfolioCardLink portfolio={portfolio} />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-10 rounded-3xl border border-line bg-card px-6 py-8 text-sm text-muted">No portfolios yet.</p>
            )}
          </>
        ) : (
          <p className="mt-6 max-w-xl text-sm leading-6 text-muted">
            Portfolio creation is available after you{" "}
            <Link href="/login" className="text-foreground hover:text-accent">
              log in
            </Link>
            . You can open 10 different stocks each calendar month without an account.
          </p>
        )}
        <PromotionSlot placement="portfolio" enabled={access.shouldDisplayAds} />
      </main>
      <SiteFooter />
    </div>
  );
}

async function loadPortfolioCards(supabase: PortfolioDatabase, userId: string): Promise<PortfolioCard[]> {
  const { data } = await supabase.from("portfolios").select("id, name, status").eq("user_id", userId).order("updated_at", { ascending: false });
  const portfolios = (data ?? []) as PortfolioRow[];
  if (portfolios.length === 0) return [];
  const ids = portfolios.map((portfolio) => portfolio.id);
  const [snapshots, holdings] = await Promise.all([
    supabase
      .from("portfolio_analysis_snapshots")
      .select("portfolio_id, snapshot_date, ops, cqs, pcs")
      .in("portfolio_id", ids)
      .eq("methodology_version", PORTFOLIO_METHODOLOGY_VERSION)
      .order("snapshot_date", { ascending: false }),
    supabase.from("portfolio_stocks").select("portfolio_id, ticker, allocation").in("portfolio_id", ids),
  ]);
  const latest = new Map<string, SnapshotRow>();
  if (!snapshots.error) {
    for (const row of (snapshots.data ?? []) as SnapshotRow[]) {
      if (!latest.has(row.portfolio_id)) latest.set(row.portfolio_id, row);
    }
  }
  const rows = holdings.error ? [] : ((holdings.data ?? []) as HoldingRow[]);
  const quotes = new Map<string, Awaited<ReturnType<typeof buildStockPage>> | null>();
  await Promise.all(
    [...new Set(rows.map((row) => row.ticker))].map(async (ticker) => {
      try {
        quotes.set(ticker, buildStockPage(await getStockSnapshot(ticker)));
      } catch {
        quotes.set(ticker, null);
      }
    }),
  );
  return portfolios.map((portfolio) => {
    const members = rows.filter((row) => row.portfolio_id === portfolio.id);
    const analysis = analyzePortfolio(
      members.map((row) => {
        const stock = quotes.get(row.ticker);
        return {
          ticker: row.ticker,
          name: stock?.name ?? row.ticker,
          allocation: Number(row.allocation),
          score: stock?.score ?? null,
          sector: stock?.sector ?? null,
          industry: stock?.industry ?? null,
          isEtf: stock?.isEtf ?? false,
          statementDate: stock?.statementDate ?? null,
          pillars: stock?.pillars.map((pillar) => ({ label: pillar.label, score: pillar.score })) ?? [],
        };
      }),
    );
    const snapshot = latest.get(portfolio.id);
    const liveMissing = members.length > 0 && members.every((row) => quotes.get(row.ticker) == null);
    const overall = liveMissing ? numberOrNull(snapshot?.ops) : analysis.overall.score;
    const company = liveMissing ? numberOrNull(snapshot?.cqs) : analysis.company.score;
    const construction = liveMissing ? numberOrNull(snapshot?.pcs) : analysis.construction.score;
    const scoredOn = scoredOnLabel(snapshot?.snapshot_date ?? null);
    return {
      id: portfolio.id,
      name: portfolio.name,
      status: portfolio.status,
      holdings: holdings.error ? null : members.length,
      overall,
      company,
      construction,
      note: holdings.error
        ? "Holdings could not be read."
        : members.length === 0
          ? "Add a holding to calculate a score."
          : liveMissing && scoredOn
            ? `Last scored ${scoredOn}`
            : liveMissing
              ? "Market data is unavailable, so this score could not be calculated."
              : (analysis.overall.reason ?? "Calculated from the current holdings."),
    };
  });
}

function numberOrNull(value: number | string | null | undefined) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function scoredOnLabel(value: string | null) {
  if (!value) return null;
  const date = new Date(`${value}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(date);
}

function PortfolioCardLink({ portfolio }: { portfolio: PortfolioCard }) {
  const band = scoreBand(portfolio.overall);
  const holdings =
    portfolio.holdings == null ? "Holdings unavailable" : `${portfolio.holdings} ${portfolio.holdings === 1 ? "holding" : "holdings"}`;
  return (
    <Link
      href={`/portfolios/${portfolio.id}`}
      className="group relative flex h-full flex-col overflow-hidden rounded-xl border border-line bg-card p-2.5 transition hover:border-white/20"
    >
      <span className={`absolute inset-y-0 left-0 w-0.5 ${scoreFillClass(portfolio.overall)}`} />
      <div className="flex items-start justify-between gap-2 pl-1.5">
        <div className="min-w-0">
          <h2 className="truncate text-sm font-medium tracking-[-0.03em]">{portfolio.name}</h2>
          <p className="mt-0.5 text-[10px] text-muted">{holdings}</p>
        </div>
        <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] ${portfolio.status === "complete" ? "bg-accent text-ink" : "border border-line text-muted"}`}>
          {portfolio.status === "complete" ? "Complete" : "Draft"}
        </span>
      </div>
      <div className="mt-2 flex flex-col items-center pl-1.5">
        <p className="text-[10px] tracking-[0.14em] text-muted uppercase">Overall</p>
        {portfolio.overall == null ? (
          <p className="mt-1.5 font-mono text-2xl text-muted">—</p>
        ) : (
          <ScoreGauge score={portfolio.overall} size={66} id={`portfolio-${portfolio.id}`} />
        )}
        <p className="mt-0.5 text-[10px] text-muted">{band ?? "Not scored yet"}</p>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-1.5 pl-1.5">
        <ScoreStat label="Company quality" score={portfolio.company} />
        <ScoreStat label="Construction" score={portfolio.construction} />
      </div>
      <p className="mt-2 line-clamp-2 pl-1.5 text-[10px] leading-4 text-muted">
        {portfolio.note}{" "}
        <span className="text-foreground group-hover:text-accent">Open</span>
      </p>
    </Link>
  );
}

function ScoreStat({ label, score }: { label: string; score: number | null }) {
  return (
    <div className="rounded-lg bg-white/[0.03] px-2 py-1.5">
      <p className="truncate text-[10px] text-muted">{label}</p>
      <CountingNumber
        score={score}
        className={`mt-0.5 block font-mono text-sm tabular-nums ${score == null ? "text-muted" : scoreTextClass(score)}`}
      />
      <ScoreMeter score={score} />
    </div>
  );
}

function ScoreMeter({ score }: { score: number | null }) {
  return (
    <span className="mt-1 block h-0.5 overflow-hidden rounded-full bg-white/10">
      <span
        className={`bar-fill block h-full rounded-full ${scoreFillClass(score)}`}
        style={{ width: score == null ? "0%" : `${Math.max(0, Math.min(100, score))}%` }}
      />
    </span>
  );
}
