import type { Metadata } from "next";
import { CenterHashTarget } from "@/components/center-hash-target";
import { FinancialNewsFeed } from "@/components/financial-news-feed";
import { PriceChart } from "@/components/price-chart";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { formatFetchedAt } from "@/components/market-data-status";
import { loadFinancialNews } from "@/lib/financial-news/load";
import { getIndexSeries, type IndexSeries } from "@/lib/fmp";
import { formatChange, formatMoney } from "@/lib/stocks";
import { shareMetadata } from "@/lib/seo";

export const metadata: Metadata = shareMetadata({
  title: "US Markets · AssetScore",
  description: "Latest levels and closing prices for the S&P 500, Dow Jones, Nasdaq, and Russell indexes, plus official financial releases.",
  path: "/markets",
  robots: { index: false, follow: true },
});

const INDEXES = [
  { symbol: "^GSPC", label: "SP500", anchor: "sp500" },
  { symbol: "^DJI", label: "Dow Jones", anchor: "dow" },
  { symbol: "^IXIC", label: "Nasdaq", anchor: "nasdaq" },
  { symbol: "^RUT", label: "Russell", anchor: "russell" },
] as const;

async function loadIndex(symbol: string): Promise<IndexSeries | null> {
  try {
    return await getIndexSeries(symbol);
  } catch {
    return null;
  }
}

export default async function MarketsPage() {
  const [series, news] = await Promise.all([
    Promise.all(INDEXES.map(async (index) => ({ index, data: await loadIndex(index.symbol) }))),
    loadFinancialNews(),
  ]);
  const updatedAt = latestUpdate(series);
  const latestRelease = news[0]?.publishedAt ?? null;

  return (
    <div>
      <SiteHeader />
      <CenterHashTarget />
      <main className="mx-auto w-full max-w-6xl px-6 pt-16 pb-24">
        <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase">Indexes</p>
        <h1 className="mt-4 text-4xl font-medium tracking-[-0.045em] sm:text-5xl">US Markets</h1>
        <p className="mt-4 max-w-xl text-sm leading-6 text-muted">
          Latest levels and closing prices for the major indexes. Prices come from the same market data as the stock pages.
        </p>
        {updatedAt ? (
          <p className="mt-3 text-xs text-muted">
            Last updated:{" "}
            <time className="font-mono text-foreground/85" dateTime={updatedAt}>
              {formatFetchedAt(updatedAt)}
            </time>
          </p>
        ) : null}
        <div className="mt-10 space-y-6">
          {series.map(({ index, data }) => {
            const positive = (data?.change ?? 0) >= 0;
            return (
              <section id={index.anchor} key={index.symbol} className="scroll-mt-28 rounded-2xl border border-line bg-card px-5 py-6 sm:px-6">
                <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
                  <div>
                    <h2 className="text-2xl font-medium tracking-[-0.03em]">{index.label}</h2>
                    <p className="mt-1 text-sm text-muted">{data?.name ?? index.symbol}</p>
                  </div>
                  {data ? (
                    <div className="sm:text-right">
                      <p className="font-mono text-2xl tracking-[-0.04em] tabular-nums">{formatMoney(data.price)}</p>
                      <p className={`mt-1 font-mono text-sm tabular-nums ${positive ? "text-accent-2" : "text-[#f0a3a8]"}`}>
                        {formatChange(data.change, data.price)}
                      </p>
                      <p className="mt-2 text-xs text-muted">
                        Last updated:{" "}
                        <time className="font-mono text-foreground/85" dateTime={data.fetchedAt}>
                          {formatFetchedAt(data.fetchedAt)}
                        </time>
                      </p>
                    </div>
                  ) : (
                    <p className="text-sm text-muted">This index could not be loaded.</p>
                  )}
                </div>
                {data && data.history.length > 1 ? (
                  <div className="mt-6">
                    <PriceChart points={data.history} ticker={index.symbol} />
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>
        <section className="mt-16" aria-labelledby="financial-news">
          <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase">News</p>
          <h2 id="financial-news" className="mt-4 text-3xl font-medium tracking-[-0.04em]">
            Latest Financial News
          </h2>
          <p className="mt-3 max-w-2xl text-sm leading-6 text-muted">
            Official releases from the Federal Reserve, the SEC, the Bureau of Labor Statistics, the Bureau of Economic Analysis, and the Energy Information Administration. Each headline links to the publisher.
          </p>
          {latestRelease ? (
            <p className="mt-3 text-xs text-muted">
              Latest release:{" "}
              <time className="font-mono text-foreground/85" dateTime={latestRelease}>
                {formatFetchedAt(latestRelease)}
              </time>
            </p>
          ) : null}
          <FinancialNewsFeed items={news} />
        </section>
      </main>
      <SiteFooter />
    </div>
  );
}

function latestUpdate(series: Array<{ data: IndexSeries | null }>) {
  const times = series.flatMap((item) => (item.data ? [item.data.fetchedAt] : []));
  return times.sort().at(-1) ?? null;
}
