import type { Metadata } from "next";
import Link from "next/link";
import { ProEnables } from "@/components/pro-enables";
import { UpgradeLink } from "@/components/upgrade-link";
import { PromotionSlot } from "@/components/promotion-slot";
import { loadAccess } from "@/lib/billing/access";
import { PRO_MONTHLY_PRICE } from "@/lib/billing/plans";
import { CreatePortfolioForm } from "@/components/portfolio-editor";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { PORTFOLIO_METHODOLOGY_VERSION, scoreBand } from "@/lib/portfolio-quality";
import { scoreFillClass, scoreTextClass } from "@/lib/score";
import { createSupabaseServer } from "@/lib/supabase/server";
import { loadViewer } from "@/lib/viewer";

type PortfolioDatabase = NonNullable<Awaited<ReturnType<typeof createSupabaseServer>>>;

type PortfolioRow = { id: string; name: string; status: string };
type SnapshotRow = { portfolio_id: string; snapshot_date: string; ops: number | null; cqs: number | null; pcs: number | null };
type HoldingRow = { portfolio_id: string };

type PortfolioCard = {
  id: string;
  name: string;
  status: string;
  holdings: number | null;
  scoredOn: string | null;
  scoresUnavailable: boolean;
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
            <p className="mt-4 max-w-xl text-sm leading-6 text-muted">
              A new portfolio starts as a draft. Each card shows the last score saved for that portfolio.
            </p>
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
              <ul className="mt-10 grid gap-4 sm:grid-cols-2">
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
            . The first stock you open stays available without an account.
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
    supabase.from("portfolio_stocks").select("portfolio_id").in("portfolio_id", ids),
  ]);
  const latest = new Map<string, SnapshotRow>();
  if (!snapshots.error) {
    for (const row of (snapshots.data ?? []) as SnapshotRow[]) {
      if (!latest.has(row.portfolio_id)) latest.set(row.portfolio_id, row);
    }
  }
  const counts = new Map<string, number>();
  if (!holdings.error) {
    for (const row of (holdings.data ?? []) as HoldingRow[]) {
      counts.set(row.portfolio_id, (counts.get(row.portfolio_id) ?? 0) + 1);
    }
  }
  return portfolios.map((portfolio) => {
    const snapshot = latest.get(portfolio.id);
    return {
      id: portfolio.id,
      name: portfolio.name,
      status: portfolio.status,
      holdings: holdings.error ? null : (counts.get(portfolio.id) ?? 0),
      scoredOn: snapshot?.snapshot_date ?? null,
      scoresUnavailable: Boolean(snapshots.error),
      overall: numberOrNull(snapshot?.ops),
      company: numberOrNull(snapshot?.cqs),
      construction: numberOrNull(snapshot?.pcs),
    };
  });
}

function numberOrNull(value: number | null | undefined) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function scoredOnLabel(value: string | null) {
  if (!value) return null;
  const date = new Date(`${value}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(date);
}

function PortfolioCardLink({ portfolio }: { portfolio: PortfolioCard }) {
  const band = scoreBand(portfolio.overall);
  const scoredOn = scoredOnLabel(portfolio.scoredOn);
  const holdings =
    portfolio.holdings == null ? "Holdings unavailable" : `${portfolio.holdings} ${portfolio.holdings === 1 ? "holding" : "holdings"}`;
  return (
    <Link
      href={`/portfolios/${portfolio.id}`}
      className="group relative flex h-full flex-col overflow-hidden rounded-3xl border border-line bg-card p-5 transition hover:border-white/20"
    >
      <span className={`absolute inset-y-0 left-0 w-1 ${scoreFillClass(portfolio.overall)}`} />
      <div className="flex items-start justify-between gap-3 pl-2">
        <div className="min-w-0">
          <h2 className="truncate text-xl font-medium tracking-[-0.03em]">{portfolio.name}</h2>
          <p className="mt-1 text-sm text-muted">{holdings}</p>
        </div>
        <span className={`shrink-0 rounded-full px-3 py-1 text-xs ${portfolio.status === "complete" ? "bg-accent text-ink" : "border border-line text-muted"}`}>
          {portfolio.status === "complete" ? "Complete" : "Draft"}
        </span>
      </div>
      <div className="mt-6 pl-2">
        <p className="text-[11px] tracking-[0.16em] text-muted uppercase">Overall</p>
        <p className={`mt-1 font-mono text-5xl tabular-nums tracking-[-0.04em] ${portfolio.overall == null ? "text-muted" : scoreTextClass(portfolio.overall)}`}>
          {portfolio.overall ?? "—"}
        </p>
        <p className="mt-1 text-sm text-muted">{portfolio.scoresUnavailable ? "Score unavailable" : (band ?? "Not scored yet")}</p>
        <ScoreMeter score={portfolio.overall} />
      </div>
      <div className="mt-6 grid grid-cols-2 gap-3 pl-2">
        <ScoreStat label="Company quality" score={portfolio.company} />
        <ScoreStat label="Construction" score={portfolio.construction} />
      </div>
      <p className="mt-5 pl-2 text-sm text-muted">
        {portfolio.scoresUnavailable
          ? "The saved score could not be read."
          : scoredOn
            ? `Last scored ${scoredOn}`
            : "Open this portfolio to calculate its score."}{" "}
        <span className="text-foreground group-hover:text-accent">Open</span>
      </p>
    </Link>
  );
}

function ScoreStat({ label, score }: { label: string; score: number | null }) {
  return (
    <div className="rounded-2xl bg-white/[0.03] px-3 py-3">
      <p className="text-xs text-muted">{label}</p>
      <p className={`mt-1 font-mono text-2xl tabular-nums ${score == null ? "text-muted" : scoreTextClass(score)}`}>{score ?? "—"}</p>
      <ScoreMeter score={score} />
    </div>
  );
}

function ScoreMeter({ score }: { score: number | null }) {
  return (
    <span className="mt-3 block h-1.5 overflow-hidden rounded-full bg-white/10">
      <span className={`block h-full rounded-full ${scoreFillClass(score)}`} style={{ width: score == null ? "0%" : `${Math.max(0, Math.min(100, score))}%` }} />
    </span>
  );
}
