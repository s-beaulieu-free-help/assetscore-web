import type { Metadata } from "next";
import Link from "next/link";
import { FavoriteList } from "@/components/favorites-board";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { loadViewer } from "@/lib/viewer";

export const metadata: Metadata = { title: "Favorites · AssetScore" };

export default async function FavoritesPage() {
  const { user } = await loadViewer();

  return (
    <div>
      <SiteHeader />
      <main className="mx-auto w-full max-w-[100rem] px-6 pt-8 pb-16">
        <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase">Watchlist</p>
        <h1 className="mt-2 text-3xl font-medium tracking-[-0.045em]">Favorite stocks</h1>
        {user ? (
          <>
            <p className="mt-2 max-w-xl text-sm leading-6 text-muted">
              Stocks you save from a dashboard. A company in the daily ranking keeps that published AssetScore. Price and performance use the latest quote.
            </p>
            <FavoriteList userId={user.id} />
          </>
        ) : (
          <p className="mt-6 max-w-xl text-sm leading-6 text-muted">
            Favorites are available after you{" "}
            <Link href="/login" className="text-foreground hover:text-accent">
              log in
            </Link>
            . You can open 10 different stocks each calendar month without an account.
          </p>
        )}
      </main>
      <SiteFooter />
    </div>
  );
}
