import Link from "next/link";
import { RemoveFavorite } from "@/components/remove-favorite";
import { CountingNumber, ScoreGauge } from "@/components/score-gauge";
import { buildStockPage, getFmpSnapshot, type StockPageData } from "@/lib/fmp";
import { historyForSymbol } from "@/lib/score-history";
import { scoreFillClass, scoreTextClass, type Pillar } from "@/lib/score";
import { watchlistNotices } from "@/lib/watchlist";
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
        <p className="mt-4 max-w-2xl text-sm leading-6 text-muted">
          A favorite is flagged on this page when its stored AssetScore moves by 5 points or more, or a pillar falls by 8 points, compared with the last stored observation. The notice appears here. No email is sent.
        </p>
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
    <ul className="mt-4 divide-y divide-line overflow-hidden rounded-2xl border border-line bg-card">
      {rows.map((row) => (
        <FavoriteCard key={row.id} ticker={row.ticker} stock={row.stock} />
      ))}
    </ul>
  );
}

const pillarShort: Record<string, string> = {
  Value: "Value",
  Growth: "Growth",
  Quality: "Quality",
  "Financial Health": "Health",
  Momentum: "Momentum",
};

function FavoriteCard({ ticker, stock }: { ticker: string; stock: StockPageData | null }) {
  const score = stock?.score ?? null;
  const pillars = stock?.pillars.filter((pillar) => !pillar.omitted) ?? [];
  const previous = historyForSymbol(ticker).at(-1) ?? null;
  const notices = stock ? watchlistNotices({ score: stock.score, pillars: stock.pillars }, previous) : [];
  return (
    <li className="relative flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1 pl-4">
      <span className={`absolute inset-y-0 left-0 w-1 ${scoreFillClass(score)}`} />
      <Link href={`/stocks/${ticker}`} className="w-14 shrink-0 text-sm font-medium tracking-[-0.03em] hover:text-accent">
        {ticker}
      </Link>
      <Link href={`/stocks/${ticker}`} className="min-w-0 flex-1 truncate text-sm text-muted hover:text-foreground">
        {stock?.name ?? "Market data unavailable"}
      </Link>
      <p className="hidden w-[7.5rem] min-w-[7.5rem] max-w-[7.5rem] shrink-0 text-right font-mono text-xs tabular-nums sm:block">{stock ? formatMoney(stock.price) : "—"}</p>
      <div className="flex w-9 min-w-9 max-w-9 shrink-0 justify-center">
        {score == null ? (
          <span className="font-mono text-xs text-muted">—</span>
        ) : (
          <ScoreGauge score={score} size={32} id={`favorite-${ticker}`} />
        )}
      </div>
      <p className="hidden w-24 min-w-24 max-w-24 shrink-0 truncate text-xs text-muted md:block">{stock?.band ?? "Not scored"}</p>
      <div className="hidden shrink-0 items-center gap-2 lg:flex">
        {pillars.map((pillar) => (
          <PillarStat key={pillar.label} pillar={pillar} />
        ))}
      </div>
      <RemoveFavorite ticker={ticker} className="shrink-0 text-xs" />
      {notices.length > 0 ? <p className="basis-full text-xs leading-5 text-foreground">{notices.join(" ")}</p> : null}
    </li>
  );
}

function PillarStat({ pillar }: { pillar: Pillar }) {
  return (
    <span className="flex w-[4.75rem] min-w-[4.75rem] max-w-[4.75rem] items-baseline justify-between gap-1" title={pillar.label}>
      <span className="text-[10px] text-muted">{pillarShort[pillar.label] ?? pillar.label}</span>
      <CountingNumber
        score={pillar.score}
        className={`font-mono text-xs tabular-nums ${pillar.score == null ? "text-muted" : scoreTextClass(pillar.score)}`}
      />
    </span>
  );
}
