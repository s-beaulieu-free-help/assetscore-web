import Link from "next/link";
import { FavoriteBrowser, type FavoriteCardModel } from "@/components/favorite-browser";
import { buildStockPage, type FmpSnapshot } from "@/lib/fmp";
import { getListedMarketQuote, getStockSnapshot } from "@/lib/stock-snapshot";
type ListedQuote = {
  price: number;
  marketCap: number | null;
  exchange: string | null;
  history: FmpSnapshot["history"];
};
import { favoriteReturns } from "@/lib/favorite-list";
import { historyForSymbol } from "@/lib/score-history";
import { loadScreenerDataset } from "@/lib/screener";
import { watchlistNotices } from "@/lib/watchlist";
import { loadViewer } from "@/lib/viewer";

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
          A favorite is flagged on this page when its stored AssetScore moves by 5 points or more, or a pillar falls by 8 points, compared with the last stored observation of the same methodology. If the methodology changed, the page explains that a comparable observation is not yet available. The notice appears here. No email is sent.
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
    .select("id, ticker, created_at")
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

  const published = new Map(loadScreenerDataset().rows.map((row) => [row.symbol, row]));
  const rows = await mapPool(data, 4, async (favorite) => {
    const saved = published.get(favorite.ticker) ?? null;
    if (saved) {
      const quote = await getListedMarketQuote(favorite.ticker).catch(() => null);
      return favoriteFromPublished(favorite, quote, saved);
    }
    let snapshot: FmpSnapshot | null = null;
    try {
      snapshot = await getStockSnapshot(favorite.ticker);
    } catch {
      snapshot = null;
    }
    return favoriteCard(favorite, snapshot, null);
  });

  return <FavoriteBrowser rows={rows} />;
}

function favoriteFromPublished(
  favorite: { id: string; ticker: string; created_at: string },
  quote: ListedQuote | null,
  saved: { name: string; score: number | null; band: string; price: number | null; marketCap: number | null; health: number | null; sector?: string | null; value: number | null; growth: number | null; quality: number | null; momentum: number | null; methodologyVersion?: string | null },
): FavoriteCardModel {
  const pillars = [
    ["Value", saved.value],
    ["Growth", saved.growth],
    ["Quality", saved.quality],
    ["Financial Health", saved.health],
    ["Momentum", saved.momentum],
  ].flatMap(([label, score]) => (typeof score === "number" ? [{ label: String(label), score }] : []));
  const previous = historyForSymbol(favorite.ticker).at(-1) ?? null;
  return {
    id: favorite.id,
    ticker: favorite.ticker,
    name: saved.name || favorite.ticker,
    addedAt: favorite.created_at,
    score: saved.score,
    health: typeof saved.health === "number" ? saved.health : null,
    marketCap: finiteOrNull(quote?.marketCap ?? saved.marketCap),
    exchange: quote?.exchange ?? null,
    sector: saved.sector ?? null,
    price: finiteOrNull(quote?.price ?? saved.price),
    band: saved.band || null,
    ...favoriteReturns(quote?.history ?? []),
    pillars,
    notices: watchlistNotices({ score: saved.score, pillars, methodologyVersion: saved.methodologyVersion }, previous),
  };
}

function favoriteCard(
  favorite: { id: string; ticker: string; created_at: string },
  snapshot: FmpSnapshot | null,
  saved: { name: string; score: number; band: string; price: number | null; marketCap: number | null; health: number | null; sector?: string | null; value: number | null; growth: number | null; quality: number | null; momentum: number | null } | null,
): FavoriteCardModel {
  const stock = snapshot ? buildStockPage(snapshot) : null;
  const returns = snapshot ? favoriteReturns(snapshot.history) : { daily: null, weekly: null, monthly: null, threeMonth: null, yearly: null };
  const health = stock?.pillars.find((pillar) => pillar.label === "Financial Health" && !pillar.omitted)?.score ?? saved?.health ?? null;
  const pillars = stock
    ? stock.pillars.filter((pillar) => !pillar.omitted).map((pillar) => ({ label: pillar.label, score: pillar.score }))
    : [
        ["Value", saved?.value],
        ["Growth", saved?.growth],
        ["Quality", saved?.quality],
        ["Financial Health", saved?.health],
        ["Momentum", saved?.momentum],
      ].flatMap(([label, score]) => (typeof score === "number" ? [{ label: String(label), score }] : []));
  const previous = historyForSymbol(favorite.ticker).at(-1) ?? null;
  return {
    id: favorite.id,
    ticker: favorite.ticker,
    name: stock?.name ?? saved?.name ?? favorite.ticker,
    addedAt: favorite.created_at,
    score: stock?.score ?? saved?.score ?? null,
    health: typeof health === "number" ? health : null,
    marketCap: finiteOrNull(snapshot?.marketCap ?? saved?.marketCap),
    exchange: snapshot && snapshot.exchange && snapshot.exchange !== "—" ? snapshot.exchange : null,
    sector: snapshot?.sector ?? saved?.sector ?? null,
    price: finiteOrNull(snapshot?.price ?? saved?.price),
    band: stock?.band ?? saved?.band ?? null,
    ...returns,
    pillars,
    notices: stock ? watchlistNotices({ score: stock.score, pillars: stock.pillars, methodologyVersion: stock.methodologyVersion }, previous) : [],
  };
}

function finiteOrNull(value: number | null | undefined) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function mapPool<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>) {
  const results = new Array<R>(items.length);
  let next = 0;
  async function run() {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => run()));
  return results;
}
