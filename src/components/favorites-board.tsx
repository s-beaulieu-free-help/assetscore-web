import Link from "next/link";
import { RemoveFavorite } from "@/components/remove-favorite";
import { CountingNumber, ScoreGauge } from "@/components/score-gauge";
import { buildStockPage, getFmpSnapshot, type StockPageData } from "@/lib/fmp";
import { scoreFillClass, scoreTextClass, type Pillar } from "@/lib/score";
import { loadViewer } from "@/lib/viewer";
import { formatMoney } from "@/lib/stocks";

export async function FavoritesBoard() {
  const { supabase, user } = await loadViewer();

  return (
    <section id="favorites" className="border-t border-line">
      <div className="mx-auto w-full max-w-6xl px-6 py-24 lg:py-32">
        <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase">Watchlist</p>
        <h2 className="mt-4 text-[2rem] leading-[1.1] font-medium tracking-[-0.035em] sm:text-4xl">
          Favorite stocks
        </h2>
        {!user || !supabase ? (
          <p className="mt-6 max-w-xl text-sm leading-6 text-muted">
            Sign in to save US-listed stocks here and open their dashboards later.{" "}
            <Link href="/login" className="text-foreground hover:text-accent">
              Log in
            </Link>{" "}
            or{" "}
            <Link href="/register" className="text-foreground hover:text-accent">
              register
            </Link>
            .
          </p>
        ) : (
          <FavoriteList userId={user.id} />
        )}
      </div>
    </section>
  );
}

export async function FavoriteList({ userId }: { userId: string }) {
  const { supabase } = await loadViewer();
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("favorite_stocks")
    .select("id, ticker")
    .eq("user_id", userId)
    .order("created_at", { ascending: false });

  if (error) {
    return <p className="mt-6 text-sm text-[#f0a3a8]">{error.message}</p>;
  }
  if (!data?.length) {
    return (
      <p className="mt-6 max-w-xl text-sm leading-6 text-muted">
        No favorites yet. Open a stock and choose Add favorite.
      </p>
    );
  }

  const rows = await Promise.all(
    data.map(async (favorite) => {
      try {
        const stock = buildStockPage(await getFmpSnapshot(favorite.ticker));
        return { ...favorite, stock };
      } catch {
        return { ...favorite, stock: null };
      }
    }),
  );

  return (
    <ul className="mt-8 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {rows.map((row) => (
        <FavoriteCard key={row.id} ticker={row.ticker} stock={row.stock} />
      ))}
    </ul>
  );
}

function FavoriteCard({ ticker, stock }: { ticker: string; stock: StockPageData | null }) {
  const score = stock?.score ?? null;
  const pillars = stock?.pillars.filter((pillar) => !pillar.omitted) ?? [];
  return (
    <li className="relative flex h-full flex-col overflow-hidden rounded-2xl border border-line bg-card p-4">
      <span className={`absolute inset-y-0 left-0 w-1 ${scoreFillClass(score)}`} />
      <div className="flex items-start justify-between gap-2 pl-2">
        <div className="min-w-0">
          <Link href={`/stocks/${ticker}`} className="text-base font-medium tracking-[-0.03em] hover:text-accent">
            {ticker}
          </Link>
          <p className="mt-0.5 truncate text-xs text-muted">{stock?.name ?? "Market data unavailable"}</p>
        </div>
        <p className="shrink-0 font-mono text-xs tabular-nums">{stock ? formatMoney(stock.price) : "—"}</p>
      </div>
      <div className="mt-3 flex flex-col items-center pl-2">
        <p className="text-[10px] tracking-[0.16em] text-muted uppercase">AssetScore</p>
        {score == null ? (
          <p className="mt-2 font-mono text-3xl text-muted">—</p>
        ) : (
          <ScoreGauge score={score} size={104} id={`favorite-${ticker}`} />
        )}
        <p className="mt-1 text-xs text-muted">{stock?.band ?? "Not scored yet"}</p>
      </div>
      {pillars.length ? (
        <div className="mt-3 grid grid-cols-2 gap-2 pl-2">
          {pillars.map((pillar) => (
            <PillarStat key={pillar.label} pillar={pillar} />
          ))}
        </div>
      ) : null}
      <div className="mt-3 flex items-center justify-between gap-3 pl-2">
        <Link href={`/stocks/${ticker}`} className="text-sm text-foreground hover:text-accent">
          Open
        </Link>
        <RemoveFavorite ticker={ticker} />
      </div>
    </li>
  );
}

function PillarStat({ pillar }: { pillar: Pillar }) {
  return (
    <div className="rounded-xl bg-white/[0.03] px-2 py-1.5">
      <p className="truncate text-[11px] text-muted">{pillar.label}</p>
      <CountingNumber
        score={pillar.score}
        className={`mt-0.5 block font-mono text-sm tabular-nums ${pillar.score == null ? "text-muted" : scoreTextClass(pillar.score)}`}
      />
      <ScoreMeter score={pillar.score} />
    </div>
  );
}

function ScoreMeter({ score }: { score: number | null }) {
  return (
    <span className="mt-1.5 block h-1 overflow-hidden rounded-full bg-white/10">
      <span
        className={`bar-fill block h-full rounded-full ${scoreFillClass(score)}`}
        style={{ width: score == null ? "0%" : `${Math.max(0, Math.min(100, score))}%` }}
      />
    </span>
  );
}
