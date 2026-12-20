import type { Metadata } from "next";
import { CenterHashTarget } from "@/components/center-hash-target";
import { FinancialNewsFeed } from "@/components/financial-news-feed";
import { PriceChart } from "@/components/price-chart";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { formatFetchedAt } from "@/components/market-data-status";
import { loadFinancialNews } from "@/lib/financial-news/load";
import { getMarketIndexSeries, type IndexSeries } from "@/lib/market-index";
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
    return await getMarketIndexSeries(symbol);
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
        <div className="mt-8 grid gap-4 xl:grid-cols-4 lg:grid-cols-2">
          {series.map(({ index, data }) => {
            const positive = (data?.change ?? 0) >= 0;
            return (
              <section id={index.anchor} key={index.symbol} className="scroll-mt-28 rounded-2xl border border-line bg-card px-4 py-4">
                <div className="flex items-baseline justify-between gap-2">
                  <h2 className="text-base font-medium tracking-[-0.03em]">{index.label}</h2>
                  {data ? (
                    <p className="font-mono text-base tracking-[-0.04em] tabular-nums">{formatMoney(data.price)}</p>
                  ) : (
                    <p className="text-xs text-muted">Unavailable</p>
                  )}
                </div>
                {data ? (
                  <p className={`mt-0.5 text-right font-mono text-[11px] tabular-nums ${positive ? "text-accent-2" : "text-[#f0a3a8]"}`}>
                    {formatChange(data.change, data.price)}
                  </p>
                ) : null}
                <p className="mt-1 truncate text-xs text-muted">{data?.name ?? index.symbol}</p>
                {data ? (
                  <p className="mt-0.5 truncate text-[11px] text-muted">
                    Last updated:{" "}
                    <time className="font-mono text-foreground/85" dateTime={data.fetchedAt}>
                      {formatFetchedAt(data.fetchedAt)}
                    </time>
                  </p>
                ) : null}
                {data && data.history.length > 1 ? (
                  <div className="mt-3">
                    <PriceChart points={data.history} ticker={index.symbol} compact />
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>
        <section className="mt-10" aria-labelledby="financial-news">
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
