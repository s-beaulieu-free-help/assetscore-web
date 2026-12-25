import Link from "next/link";
import { HowItsScored } from "@/components/how-its-scored";
import { PromotionSlot } from "@/components/promotion-slot";
import { FavoriteControl } from "@/components/favorite-control";
import { formatFetchedAt, MarketDataSource } from "@/components/market-data-status";
import { DownloadReport } from "@/components/download-report";
import { PriceChart } from "@/components/price-chart";
import { ScoreEvolution } from "@/components/score-evolution";
import { ScoreGauge } from "@/components/score-gauge";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { StockReviews } from "@/components/stock-reviews";
import type { StockPageData } from "@/lib/fmp";
import { PILLAR_COPY } from "@/lib/pillar-copy";
import type { ScoreObservation } from "@/lib/score-history";
import { companyReportHtml } from "@/lib/research-report";
import { scoreFillClass, scoreTextClass } from "@/lib/score";
import { jsonLd } from "@/lib/seo";
import { scoreStory } from "@/lib/score-story";
import { formatChange, formatMoney } from "@/lib/stocks";
import { isIsoPeriodDate } from "@/lib/annual-statement-date";

function formatDay(isoDate: string) {
  const [year, month, day] = isoDate.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

const RELATED_GUIDES = [
  { href: "/methodology", label: "How the score is calculated" },
  { href: "/learn/reading-the-assetscore", label: "How to read an AssetScore" },
  { href: "/learn/price-to-earnings-ratio", label: "Price-to-earnings and valuation" },
  { href: "/learn/revenue-growth", label: "Revenue growth" },
  { href: "/learn/profit-margin-and-quality", label: "Profit margin and company quality" },
  { href: "/learn/current-ratio-and-debt", label: "Current ratio and debt" },
  { href: "/topics/sp500-quality", label: "Highest quality S&P 500 stocks" },
];

export function StockView({
  stock,
  ranks = [],
  scoreHistory = [],
  showAds = false,
  signedIn = false,
  welcome = false,
  dataNotice = null,
}: {
  stock: StockPageData;
  ranks?: Array<{ slug: string; name: string; rank: number }>;
  scoreHistory?: ScoreObservation[];
  showAds?: boolean;
  signedIn?: boolean;
  welcome?: boolean;
  dataNotice?: string | null;
}) {
  const positive = stock.change >= 0;
  const pageUrl = `https://assetscore.net/stocks/${stock.ticker}`;
  const schema = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "AssetScore", item: "https://assetscore.net/" },
          { "@type": "ListItem", position: 2, name: "S&P 500 ranking", item: "https://assetscore.net/rankings/sp500" },
          { "@type": "ListItem", position: 3, name: `${stock.name} (${stock.ticker})`, item: pageUrl },
        ],
      },
      {
        "@type": "WebPage",
        name: `${stock.name} (${stock.ticker}) stock analysis`,
        url: pageUrl,
        about: { "@type": "Corporation", name: stock.name, tickerSymbol: stock.ticker },
      },
    ],
  };
  const priceHistory = stock.history;
  const closes = priceHistory.map((point) => point.price);
  const hasHistory = closes.length >= 2;
  const story = scoreStory(stock.pillars);

  return (
    <div>
      <SiteHeader />
      <main className="mx-auto w-full max-w-6xl px-4 pt-10 pb-24 sm:px-6">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase">
            <Link href="/" className="transition-colors hover:text-foreground">
              AssetScore
            </Link>
            <span className="px-2 text-white/20">/</span>
            Stocks
          </p>
        </div>

        {welcome ? (
          <section className="mt-6 rounded-2xl border border-line bg-card px-6 py-6">
            <h2 className="text-xl font-medium tracking-[-0.03em]">Your account is ready.</h2>
            <p className="mt-3 max-w-2xl text-sm leading-6 text-muted">
              Compare {stock.ticker} with another company, or add {stock.ticker} as a favorite to come back to it.
            </p>
            <Link
              href={`/compare/${stock.ticker}`}
              className="mt-5 inline-flex h-11 items-center rounded-full bg-accent px-5 text-sm font-medium text-ink transition hover:brightness-110"
            >
              Compare {stock.ticker}
            </Link>
          </section>
        ) : null}

        <div className="mt-6 flex flex-col justify-between gap-6 sm:flex-row sm:items-end">
          <div>
            <h1 className="text-3xl font-medium tracking-[-0.045em] break-words sm:text-5xl">{stock.name}</h1>
            <p className="mt-2 text-base text-muted">
              {stock.ticker}
              <span className="px-2 text-white/20">·</span>
              {stock.exchange}
            </p>
            <FavoriteControl ticker={stock.ticker} />
          </div>
          <div className="sm:text-right">
            <div className="flex flex-wrap gap-2">
              <Link
                href={`/compare/${stock.ticker}`}
                className="inline-flex h-11 items-center rounded-full bg-accent px-5 text-sm font-medium text-ink transition hover:brightness-110"
              >
                Compare
              </Link>
              <DownloadReport filename={`${stock.ticker}-assetscore-report.html`} html={companyReportHtml(stock)} />
            </div>
            <p className="mt-4 font-mono text-3xl tracking-[-0.04em] tabular-nums">{formatMoney(stock.price)}</p>
            <p className={`mt-1 font-mono text-sm tabular-nums ${positive ? "text-accent-2" : "text-[#f0a3a8]"}`}>
              {formatChange(stock.change, stock.price)}
            </p>
            <p className="mt-1 text-xs text-muted">
              {stock.quoteKind === "eod-close" ? "Latest available end-of-day close in US dollars" : "Price in US dollars"}
            </p>
          </div>
        </div>

        <MarketDataSource fetchedAt={stock.cacheRetrievedAt} />
        {dataNotice ? <p className="mt-3 max-w-xl text-sm leading-6 text-muted">{dataNotice}</p> : null}
        <dl className="mt-4 grid gap-3 text-xs leading-5 text-muted sm:grid-cols-2 lg:grid-cols-3">
          <div>
            <dt className="font-mono tracking-[0.14em] uppercase">Market session</dt>
            <dd className="mt-1 text-foreground/85">{isIsoPeriodDate(stock.priceDate) ? formatDay(stock.priceDate) : "Market session date was not returned"}</dd>
          </div>
          <div>
            <dt className="font-mono tracking-[0.14em] uppercase">Provider update</dt>
            <dd className="mt-1 text-foreground/85">{stock.providerUpdatedAt ? formatFetchedAt(stock.providerUpdatedAt) : "Provider update time was not returned"}</dd>
          </div>
          <div>
            <dt className="font-mono tracking-[0.14em] uppercase">Cache retrieval</dt>
            <dd className="mt-1 text-foreground/85">{stock.cacheRetrievedAt ? formatFetchedAt(stock.cacheRetrievedAt) : "Cache retrieval time was not returned"}</dd>
          </div>
          <div>
            <dt className="font-mono tracking-[0.14em] uppercase">Financial statement</dt>
            <dd className="mt-1 text-foreground/85">{isIsoPeriodDate(stock.statementDate) ? formatDay(stock.statementDate) : "Annual period date was not returned"}</dd>
          </div>
          <div>
            <dt className="font-mono tracking-[0.14em] uppercase">Score calculated</dt>
            <dd className="mt-1 text-foreground/85">{formatFetchedAt(stock.fetchedAt)}</dd>
          </div>
        </dl>
        {stock.industry ? <p className="mt-3 max-w-2xl text-xs leading-5 text-muted">{stock.industry}</p> : null}

        <section className="mt-10 grid items-center gap-6 rounded-2xl border border-line bg-card px-6 py-8 lg:grid-cols-[240px_1fr] lg:px-10">
          <div className="flex justify-center">
            {stock.score == null ? (
              <p className="font-mono text-sm text-muted">Score unavailable</p>
            ) : (
              <ScoreGauge score={stock.score} size={220} id={`${stock.ticker}-score`} />
            )}
          </div>
          <div>
            <p className="font-mono text-[11px] tracking-[0.18em] text-muted uppercase">AssetScore</p>
            <h2 className="mt-3 text-3xl font-medium tracking-[-0.03em] sm:text-4xl">
              {stock.score == null ? "Not enough inputs for a score." : `${stock.score} of 100`}
            </h2>
            {stock.band ? <p className="score-band mt-2 text-lg text-foreground">{stock.band}</p> : null}
            {stock.score == null ? (
              <p className="mt-2 text-sm leading-6 text-muted">
                Rating unavailable
                {stock.unscoredReason ? ` · ${stock.unscoredReason}` : ""}. Available pillars: {stock.availablePillars?.length ? stock.availablePillars.join(", ") : "none"}. Missing pillars: {stock.missingPillars?.length ? stock.missingPillars.join(", ") : "none"}.
              </p>
            ) : (
              <p className="mt-2 text-sm leading-6 text-muted">Full coverage: {stock.coverage?.available ?? 5} of 5 pillars. Methodology {stock.methodologyVersion}.</p>
            )}
            <HowItsScored
              className="mt-4 max-w-xl"
              summary="AssetScore integrates five analytical pillars: Value, Growth, Quality, Financial Health, and Momentum. A median-based normalization model adjusts individual components to account for relative dispersion and central tendency."
            />
            <p className="mt-3 flex flex-wrap gap-x-4 gap-y-2 text-sm">
              {ranks.map((entry) => (
                <Link key={entry.slug} href={`/rankings/${entry.slug}`} className="text-foreground hover:text-accent">
                  {entry.name} rank {entry.rank}
                </Link>
              ))}
              {ranks.length === 0 ? (
                <Link href="/rankings/sp500" className="text-foreground hover:text-accent">
                  S&amp;P 500 rankings
                </Link>
              ) : null}
              <Link href={`/compare/${stock.ticker}`} className="text-foreground hover:text-accent">
                Compare {stock.ticker}
              </Link>
            </p>
            <p className="mt-3 max-w-xl text-xs leading-5 text-muted">
              AssetScore provides financial research and informational tools. It does not provide individualized
              investment advice.
            </p>
          </div>
        </section>

        {welcome ? null : (
        <section className="mt-4 rounded-2xl border border-line bg-card px-6 py-6">
          <h2 className="text-xl font-medium tracking-[-0.03em]">What to do next</h2>
          <p className="mt-3 max-w-2xl text-sm leading-6 text-muted">
            {signedIn
              ? `Compare ${stock.ticker} with another company, or open a daily ranking built from the same scores.`
              : `Without an account you can open 10 different stocks each calendar month. Create a free account and evaluate without that limit for 30 days. No credit card is required, and the trial does not charge you when it ends.`}
          </p>
          <div className="mt-5 flex flex-wrap gap-3">
            {signedIn ? null : (
              <Link
                href={`/register?next=${encodeURIComponent(`/stocks/${stock.ticker}`)}`}
                className="inline-flex h-11 items-center rounded-full bg-accent px-5 text-sm font-medium text-ink transition hover:brightness-110"
              >
                Create a free account
              </Link>
            )}
            <Link
              href={`/compare/${stock.ticker}`}
              className={`inline-flex h-11 items-center rounded-full px-5 text-sm font-medium ${signedIn ? "bg-accent text-ink transition hover:brightness-110" : "border border-line"}`}
            >
              Compare {stock.ticker}
            </Link>
            <Link href="/rankings/sp500" className="inline-flex h-11 items-center rounded-full border border-line px-5 text-sm">
              S&P 500 rankings
            </Link>
          </div>
        </section>
        )}

        <nav className="mt-4 rounded-2xl border border-line bg-card px-6 py-6" aria-label="Related research">
          <h2 className="text-xl font-medium tracking-[-0.03em]">Related research</h2>
          <ul className="mt-4 flex flex-wrap gap-x-4 gap-y-2 text-sm">
            {RELATED_GUIDES.map((guide) => (
              <li key={guide.href}>
                <Link href={guide.href} className="text-foreground hover:text-accent">
                  {guide.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>

        <section className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-5" aria-label="Scoring categories">
          {stock.pillars.map((pillar) => (
            <article key={pillar.label} className="rounded-2xl border border-line bg-card p-5">
              <div className="flex items-baseline justify-between gap-3">
                <h3 className="text-sm tracking-[-0.01em]">{pillar.label}</h3>
                <span className={`font-mono text-lg tabular-nums ${pillar.score == null ? "text-muted" : scoreTextClass(pillar.score)}`}>{pillar.score ?? "—"}</span>
              </div>
              <div
                className="mt-4 h-1 overflow-hidden rounded-full bg-white/8"
                role={pillar.score == null ? undefined : "meter"}
                aria-label={pillar.label}
                aria-valuemin={pillar.score == null ? undefined : 0}
                aria-valuemax={pillar.score == null ? undefined : 100}
                aria-valuenow={pillar.score ?? undefined}
              >
                <div className={`h-full rounded-full ${scoreFillClass(pillar.score)}`} style={{ width: `${pillar.score ?? 0}%` }} />
              </div>
              <p className="mt-3 text-xs leading-5 text-muted">{pillar.note}</p>
            </article>
          ))}
        </section>

        <section className="mt-10">
          <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase">Score explanation</p>
          <h2 className="mt-3 text-2xl font-medium tracking-[-0.03em] sm:text-3xl">What&apos;s driving this score?</h2>
          <p className="mt-4 max-w-3xl text-sm leading-7 text-muted">{story.summary}</p>
          <div className="mt-6 grid gap-4 lg:grid-cols-3">
            <article className="rounded-2xl border border-line bg-card p-5">
              <h3 className="text-lg font-medium">Strengths</h3>
              {story.strengths.length === 0 ? (
                <p className="mt-3 text-sm leading-6 text-muted">None of the available pillars reached 70, where the Solid band begins.</p>
              ) : (
                <ul className="mt-3 space-y-3">
                  {story.strengths.map((pillar) => (
                    <li key={pillar.label} className="text-sm leading-6 text-muted">
                      <span className="text-foreground">{`${pillar.label} ${pillar.score}.`}</span>{" "}
                      {pillar.why}
                    </li>
                  ))}
                </ul>
              )}
            </article>
            <article className="rounded-2xl border border-line bg-card p-5">
              <h3 className="text-lg font-medium">Weaknesses</h3>
              {story.weaknesses.length === 0 ? (
                <p className="mt-3 text-sm leading-6 text-muted">None of the available pillars scored below 60, where the Weak band begins.</p>
              ) : (
                <ul className="mt-3 space-y-3">
                  {story.weaknesses.map((pillar) => (
                    <li key={pillar.label} className="text-sm leading-6 text-muted">
                      <span className="text-foreground">{`${pillar.label} ${pillar.score}.`}</span>{" "}
                      {pillar.why}
                    </li>
                  ))}
                </ul>
              )}
            </article>
            <article className="rounded-2xl border border-line bg-card p-5">
              <h3 className="text-lg font-medium">What to monitor</h3>
              <ul className="mt-3 space-y-3">
                {story.monitor.map((item) => (
                  <li key={item.label} className="text-sm leading-6 text-muted">
                    <span className="text-foreground">{item.label}.</span> {item.detail}
                  </li>
                ))}
              </ul>
            </article>
          </div>
          {story.between.length > 0 ? (
            <p className="mt-4 text-sm leading-6 text-muted">
              In between: {story.between.map((pillar) => `${pillar.label} ${pillar.score}`).join(", ")}.
            </p>
          ) : null}
        </section>

        <section className="mt-10 grid gap-4 lg:grid-cols-2">
          {stock.pillars.map((pillar) => {
            const copy = PILLAR_COPY[pillar.label];
            return (
              <article key={pillar.label} className="rounded-2xl border border-line bg-card p-6">
                <div className="flex items-baseline justify-between gap-4">
                  <h2 className="text-xl font-medium tracking-[-0.03em]">{pillar.label}</h2>
                  <span className={`font-mono text-lg tabular-nums ${pillar.score == null ? "text-muted" : scoreTextClass(pillar.score)}`}>{pillar.score ?? "—"}</span>
                </div>
                <p className="mt-3 text-sm leading-6 text-muted">{copy.measures}</p>
                <p className="mt-3 text-sm leading-6 text-muted">{copy.matters}</p>
                <p className="mt-3 text-sm leading-6 text-muted">{pillar.omitted ? pillar.note : copy.indicators}</p>
                <p className="mt-3 text-sm leading-6 text-foreground">{pillar.note}</p>
                <p className="mt-3 text-sm leading-6 text-muted">
                  {copy.high} {copy.low}
                </p>
              </article>
            );
          })}
        </section>

        <section className="mt-10 rounded-2xl border border-line bg-card p-6 sm:p-8">
          <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase">Reported figures</p>
          <h2 className="mt-3 text-2xl font-medium tracking-[-0.03em]">The inputs behind the pillars.</h2>
          <p className="mt-3 max-w-2xl text-sm leading-6 text-muted">
            Market cap, price, and the 52-week range are from the latest quote, in US dollars. Revenue is the latest
            annual total. A dash means that figure was unavailable.
          </p>
          <dl className="mt-8 grid grid-cols-2 gap-x-6 gap-y-6 sm:grid-cols-3">
            {stock.metrics.map((metric) => (
              <div key={metric.label}>
                <dt className="text-[11px] tracking-[0.14em] text-muted uppercase">{metric.label}</dt>
                <dd className="mt-1 font-mono text-lg tracking-tight tabular-nums">{metric.value}</dd>
                <dd className="mt-1 text-xs text-muted">{metric.hint}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section className="mt-4 rounded-2xl border border-line bg-card p-6 sm:p-8">
          <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
            <div>
              <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase">Price path</p>
              <h2 className="mt-3 text-2xl font-medium tracking-[-0.03em]">Closing prices.</h2>
            </div>
            {hasHistory ? (
              <p className="font-mono text-sm text-muted tabular-nums">
                {formatDay(priceHistory[0].date)} – {formatDay(priceHistory[priceHistory.length - 1].date)}
                <span className="px-2 text-white/20">·</span>
                {formatMoney(Math.min(...closes))} – {formatMoney(Math.max(...closes))}
              </p>
            ) : null}
          </div>
          <div className="mt-6">
            {hasHistory ? (
              <PriceChart points={priceHistory} ticker={stock.ticker} />
            ) : (
              <p className="text-sm leading-6 text-muted">Price history is unavailable for this symbol.</p>
            )}
          </div>
        </section>

        <section className="mt-4 rounded-2xl border border-line bg-card p-6 sm:p-8">
          <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase">Score evolution</p>
          <h2 className="mt-3 text-2xl font-medium tracking-[-0.03em]">Stored AssetScore observations.</h2>
          <p className="mt-3 max-w-2xl text-sm leading-6 text-muted">
            Each stored observation keeps the methodology version it was recorded with. Scores from different methodology
            versions are not directly comparable. Earlier observations are preserved and are not recalculated.
          </p>
          <ScoreEvolution rows={scoreHistory} />
          {scoreHistory.length === 0 ? (
            <p className="mt-4 max-w-2xl text-sm leading-6 text-muted">
              No stored score is available for {stock.ticker} yet. History is recorded from the daily dataset. Missing
              days are left blank. They are not filled with a guess.
            </p>
          ) : (
            <>
            <ul className="mt-4 space-y-3 md:hidden">
              {scoreHistory.map((row) => (
                <li key={`${row.asOf}-${row.methodologyVersion}-card`} className="rounded-xl border border-line p-3 text-sm">
                  <p className="font-mono text-xs text-muted">{formatDay(row.asOf)}</p>
                  <p className="mt-1 font-mono tabular-nums">
                    Score <span className={scoreTextClass(row.score)}>{row.score}</span>
                    <span className="px-2 text-white/20">·</span>
                    Methodology {row.methodologyVersion || "—"}
                  </p>
                  <p className="mt-1 text-xs leading-5 text-muted">
                    Value {row.value ?? "—"} · Growth {row.growth ?? "—"} · Quality {row.quality ?? "—"} · Health {row.health ?? "—"} · Momentum {row.momentum ?? "—"}
                  </p>
                </li>
              ))}
            </ul>
            <div className="mt-4 hidden overflow-x-auto md:block">
              <table className="w-full text-left text-sm">
                <thead className="text-xs tracking-[0.12em] text-muted uppercase">
                  <tr>
                    <th className="py-2 pr-4 font-normal">Date</th>
                    <th className="py-2 pr-4 font-normal">Methodology</th>
                    <th className="py-2 pr-4 font-normal">Score</th>
                    <th className="py-2 pr-4 font-normal">Value</th>
                    <th className="py-2 pr-4 font-normal">Growth</th>
                    <th className="py-2 pr-4 font-normal">Quality</th>
                    <th className="py-2 pr-4 font-normal">Health</th>
                    <th className="py-2 font-normal">Momentum</th>
                  </tr>
                </thead>
                <tbody>
                  {scoreHistory.map((row) => (
                    <tr key={`${row.asOf}-${row.methodologyVersion}`} className="border-t border-line">
                      <td className="py-2 pr-4 font-mono tabular-nums">{formatDay(row.asOf)}</td>
                      <td className="py-2 pr-4 font-mono tabular-nums">{row.methodologyVersion || "—"}</td>
                      <td className="py-2 pr-4 font-mono tabular-nums">{row.score}</td>
                      <td className="py-2 pr-4 font-mono tabular-nums">{row.value ?? "—"}</td>
                      <td className="py-2 pr-4 font-mono tabular-nums">{row.growth ?? "—"}</td>
                      <td className="py-2 pr-4 font-mono tabular-nums">{row.quality ?? "—"}</td>
                      <td className="py-2 pr-4 font-mono tabular-nums">{row.health ?? "—"}</td>
                      <td className="py-2 font-mono tabular-nums">{row.momentum ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {scoreHistory.length < 2 ? (
                <p className="mt-4 max-w-2xl text-sm leading-6 text-muted">
                  One observation is not enough to show a change over 1, 3, 6, or 12 months. The next daily publish adds another date.
                </p>
              ) : null}
            </div>
            </>
          )}
        </section>

        <section className="mt-4 rounded-2xl border border-line bg-card p-6 sm:p-8">
          <h2 className="text-2xl font-medium tracking-[-0.03em]">Understanding the Limitations</h2>
          <ul className="mt-4 max-w-2xl space-y-3 text-sm leading-6 text-muted">
            <li>AssetScore measures financial characteristics. It does not measure future stock returns.</li>
            <li>Annual financial statements describe a past reporting period. The quote can be from a later date.</li>
            <li>Market prices change throughout the session. This page uses the quote retrieved above.</li>
            <li>A high AssetScore does not mean the shares are a good investment.</li>
            <li>The score does not replace your own research.</li>
          </ul>
        </section>

        {signedIn ? null : (
          <section className="mt-8 rounded-2xl border border-line bg-card px-6 py-6">
            <h2 className="text-xl font-medium tracking-[-0.03em]">Evaluate more stocks</h2>
            <p className="mt-3 max-w-2xl text-sm leading-6 text-muted">
              Without an account you can open 10 different stocks each calendar month. Create a free account to evaluate
              without that limit for 30 days. No credit card is required, and the trial does not charge you when it ends.
            </p>
            <div className="mt-5 flex flex-wrap gap-3">
              <Link
                href={`/register?next=${encodeURIComponent(`/stocks/${stock.ticker}`)}`}
                className="inline-flex h-11 items-center rounded-full bg-accent px-5 text-sm font-medium text-ink transition hover:brightness-110"
              >
                Create a free account
              </Link>
              <Link
                href={`/compare/${stock.ticker}`}
                className="inline-flex h-11 items-center rounded-full border border-line px-5 text-sm"
              >
                Compare {stock.ticker} with another company
              </Link>
            </div>
          </section>
        )}

        <PromotionSlot placement="stock" enabled={showAds} />
        <StockReviews ticker={stock.ticker} />
      </main>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(schema) }} />
      <SiteFooter />
    </div>
  );
}
