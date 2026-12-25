import Link from "next/link";
import { CountingNumber } from "@/components/score-gauge";
import { SectorRankings } from "@/components/sector-rankings";
import { RANK_CHANGE_UNAVAILABLE, RANKING_PAGES, rankChangeComparison, rankedIndex, rankedSectors } from "@/lib/rankings";
import { scoreFillClass, scoreTextClass } from "@/lib/score";

export function TopRatedLists() {
  const lists = RANKING_PAGES.map((page) => {
    const ranked = rankedIndex(page.indexId);
    const comparison = rankChangeComparison(page.indexId, ranked.rows);
    return {
      id: page.slug,
      name: page.name,
      href: `/rankings/${page.slug}`,
      marketHref: `/markets#${page.marketAnchor}`,
      publishedAt: ranked.publishedAt,
      rankChangesAvailable: comparison.available,
      entries: ranked.rows.slice(0, 8).map((row, index) => ({
        rank: index + 1,
        symbol: row.symbol,
        name: row.name,
        score: row.score,
        band: row.band,
        change: comparison.available ? comparison.changes.get(row.symbol) ?? null : null,
      })),
    };
  });
  const sectors = rankedSectors().sectors;
  const publishedAt = lists.find((list) => list.publishedAt)?.publishedAt ?? null;
  const publishedLabel = publishedAt
    ? new Intl.DateTimeFormat("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
        timeZone: "America/New_York",
      }).format(new Date(publishedAt))
    : null;

  return (
    <section id="top-rated" className="scroll-mt-24 border-t border-line">
      <div className="mx-auto w-full max-w-6xl px-6 py-16 lg:py-20">
        <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase">Discover</p>
        <h2 className="mt-4 max-w-xl text-[2rem] leading-[1.1] font-medium tracking-[-0.035em] text-balance sm:text-4xl">
          Top Rated
        </h2>
        <p className="mt-4 max-w-xl text-sm leading-6 text-muted">
          These lists are published from the daily ranking.
          {publishedLabel ? ` Published ${publishedLabel}.` : ""} Scores use the same annual figures and quote as the stock page.
          {lists.some((list) => !list.rankChangesAvailable) ? ` ${RANK_CHANGE_UNAVAILABLE}` : ""}
        </p>
        <div className="mt-12 grid gap-6 lg:grid-cols-3">
          {lists.map((list) => (
            <article key={list.id} className="rounded-2xl border border-line bg-card px-6 py-7">
              <div className="flex items-baseline justify-between gap-3">
                <h3 className="text-xl font-medium tracking-[-0.03em]">
                  <Link href={list.marketHref} className="text-accent hover:brightness-110">
                    {list.name}
                  </Link>
                </h3>
                <Link href={list.href} className="text-xs text-muted hover:text-accent">
                  Full ranking
                </Link>
              </div>
              {list.entries.length === 0 ? (
                <p className="mt-4 text-sm leading-6 text-muted">No ranking has been published yet.</p>
              ) : (
                <ol className="mt-5 divide-y divide-line">
                  {list.entries.map((entry) => (
                    <li key={entry.symbol}>
                      <Link
                        href={`/stocks/${entry.symbol}`}
                        className="flex items-baseline justify-between gap-3 py-3 transition hover:text-accent"
                      >
                        <span className="min-w-0">
                          <span className={`mr-2 inline-block size-1.5 rounded-full ${scoreFillClass(entry.score)}`} />
                          <span className="font-mono text-xs text-muted">{entry.rank}</span>
                          <span className="ml-3 font-medium">{entry.symbol}</span>
                          <span className="mt-1 block truncate text-sm text-muted">{entry.name}</span>
                        </span>
                        <span className="shrink-0 text-right">
                          <CountingNumber
                            score={entry.score}
                            className={`block font-mono text-sm tabular-nums ${scoreTextClass(entry.score)}`}
                          />
                          <span className={`block text-xs ${scoreTextClass(entry.score)}`}>{entry.band}</span>
                          {entry.change ? (
                            <span
                              className={`mt-0.5 block font-mono text-[10px] tabular-nums ${entry.change.direction === "down" ? "text-[#c47b3a]" : entry.change.direction === "new" ? "text-accent" : "text-accent-2"}`}
                              title={entry.change.title}
                            >
                              {entry.change.label}
                            </span>
                          ) : null}
                        </span>
                      </Link>
                    </li>
                  ))}
                </ol>
              )}
            </article>
          ))}
        </div>
        <SectorRankings sectors={sectors} />
      </div>
    </section>
  );
}
