import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { LEARN_ARTICLES } from "@/lib/learn-articles";
import { RANKING_FAQS, rankedIndex, rankedSector, rankingPage, RANKING_PAGES, sectorRankingPage } from "@/lib/rankings";
import { GICS_SECTORS } from "@/lib/sectors";
import { scoreTextClass } from "@/lib/score";
import { jsonLd, shareMetadata } from "@/lib/seo";
import { TOPIC_PAGES } from "@/lib/topics";

type RankingPageProps = {
  params: Promise<{ slug: string }>;
};

export function generateStaticParams() {
  return [...RANKING_PAGES.map((page) => ({ slug: page.slug })), ...GICS_SECTORS.map((sector) => ({ slug: sector.slug }))];
}

export async function generateMetadata({ params }: RankingPageProps): Promise<Metadata> {
  const slug = (await params).slug;
  const page = rankingPage(slug) ?? sectorRankingPage(slug);
  if (!page) return { title: "Rankings · AssetScore" };
  return shareMetadata({
    title: `${page.title} · AssetScore`,
    description: page.description,
    path: `/rankings/${page.slug}`,
  });
}

export default async function RankingPage({ params }: RankingPageProps) {
  const slug = (await params).slug;
  if (sectorRankingPage(slug)) return <SectorRanking slug={slug} />;
  const page = rankingPage(slug);
  if (!page) notFound();
  const { publishedAt, rows } = rankedIndex(page.indexId);
  const updated = publishedAt
    ? new Intl.DateTimeFormat("en-US", {
        month: "long",
        day: "numeric",
        year: "numeric",
        timeZone: "America/New_York",
        timeZoneName: "short",
      }).format(new Date(publishedAt))
    : null;
  const faqs = RANKING_FAQS[page.slug];
  const schema = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "ItemList",
        name: page.title,
        numberOfItems: rows.length,
        itemListElement: rows.map((row, index) => ({
          "@type": "ListItem",
          position: index + 1,
          name: `${row.name} (${row.symbol})`,
          url: `https://assetscore.net/stocks/${row.symbol}`,
        })),
      },
      {
        "@type": "FAQPage",
        mainEntity: faqs.map((item) => ({
          "@type": "Question",
          name: item.question,
          acceptedAnswer: { "@type": "Answer", text: item.answer },
        })),
      },
    ],
  };

  return (
    <div>
      <SiteHeader />
      <main className="mx-auto w-full max-w-6xl px-6 pt-16 pb-24">
        <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase">Rankings</p>
        <h1 className="mt-4 max-w-3xl text-4xl font-medium tracking-[-0.045em] sm:text-5xl">{page.title}</h1>
        <p className="mt-4 max-w-3xl text-sm leading-7 text-muted">{page.lead}</p>
        <p className="mt-4 text-sm text-foreground">Last updated: {updated ?? "No ranking has been published yet."}</p>
        <nav className="mt-4 flex flex-wrap gap-x-4 gap-y-2 text-sm" aria-label="Related reading">
          <Link href="/methodology" className="text-foreground hover:text-accent">
            How the score is calculated
          </Link>
          <Link href="/screener" className="text-foreground hover:text-accent">
            Stock Screener
          </Link>
          <Link href="/topics" className="text-foreground hover:text-accent">
            Stock categories
          </Link>
          <Link href="/learn" className="text-foreground hover:text-accent">
            Guides
          </Link>
        </nav>
        <div className="mt-6 grid gap-6 sm:grid-cols-2">
          <div>
            <h2 className="text-sm font-medium">S&amp;P 500 by pillar</h2>
            <ul className="mt-2 space-y-2 text-sm">
              {TOPIC_PAGES.map((topic) => (
                <li key={topic.slug}>
                  <Link href={`/topics/${topic.slug}`} className="text-foreground hover:text-accent">
                    {topic.h1}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h2 className="text-sm font-medium">How the pillars are scored</h2>
            <ul className="mt-2 space-y-2 text-sm">
              {LEARN_ARTICLES.filter((article) => article.kind === "score").map((article) => (
                <li key={article.slug}>
                  <Link href={`/learn/${article.slug}`} className="text-foreground hover:text-accent">
                    {article.title}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        </div>
        <nav className="mt-8 flex flex-wrap gap-3 text-sm" aria-label="Index rankings">
          {RANKING_PAGES.map((item) => (
            <Link
              key={item.slug}
              href={`/markets#${item.marketAnchor}`}
              className={`rounded-full border px-3 py-2 text-accent ${item.slug === page.slug ? "border-accent" : "border-line hover:brightness-110"}`}
            >
              {item.name}
            </Link>
          ))}
        </nav>
        <SectorNav current={null} />
        {rows.length === 0 ? (
          <p className="mt-10 text-sm text-muted">No companies from this index are in the published dataset yet.</p>
        ) : (
          <div className="mt-8 overflow-x-auto rounded-2xl border border-line">
            <table className="w-full min-w-[36rem] text-left text-sm">
              <thead className="border-b border-line text-muted">
                <tr>
                  <th className="px-4 py-3 font-normal">Rank</th>
                  <th className="px-4 py-3 font-normal">Company</th>
                  <th className="px-4 py-3 font-normal">AssetScore</th>
                  <th className="px-4 py-3 font-normal">Band</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row, index) => {
                  const rank = row.score == null ? null : rows.slice(0, index + 1).filter((item) => item.score != null).length;
                  return (
                  <tr key={row.symbol} className="border-b border-line last:border-b-0">
                    <td className="px-4 py-3 font-mono text-muted tabular-nums">{rank ?? "—"}</td>
                    <td className="px-4 py-3">
                      <Link href={`/stocks/${row.symbol}`} className="font-medium hover:text-accent">
                        {row.name}
                      </Link>
                      <span className="mt-1 block font-mono text-xs text-muted">{row.symbol}</span>
                    </td>
                    <td className={`px-4 py-3 font-mono tabular-nums ${scoreTextClass(row.score)}`}>{row.score ?? "—"}</td>
                    <td className="px-4 py-3 text-muted">{row.score == null || row.scoreStatus === "unavailable" ? "Unavailable" : row.band}</td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <section className="mt-12 max-w-3xl">
          <h2 className="text-2xl font-medium tracking-[-0.03em]">Questions about this ranking</h2>
          <dl className="mt-6 space-y-6">
            {faqs.map((item) => (
              <div key={item.question}>
                <dt className="text-sm font-medium">{item.question}</dt>
                <dd className="mt-2 text-sm leading-7 text-muted">{item.answer}</dd>
              </div>
            ))}
          </dl>
        </section>
      </main>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(schema) }} />
      <SiteFooter />
    </div>
  );
}

const SECTOR_FAQS = [
  {
    question: "How are companies in a sector ranked?",
    answer:
      "Eligible companies in the daily published universe are ordered by the same AssetScore used for the S&P 500, Nasdaq 100, and Dow Jones rankings. The list shows the top 20.",
  },
  {
    question: "Which sector label is used?",
    answer:
      "The company's published sector is used. That label is matched to the corresponding GICS sector. A missing or unrecognized sector is left out rather than assigned to another sector.",
  },
  {
    question: "Does a high rank mean the shares will rise?",
    answer: "No. The rank describes the latest figures. It is not a forecast and it is not a recommendation to buy or sell.",
  },
];

function SectorRanking({ slug }: { slug: string }) {
  const page = sectorRankingPage(slug);
  const ranked = rankedSector(slug);
  if (!page || !ranked.sector) notFound();
  const rows = ranked.sector.entries;
  const updated = ranked.publishedAt
    ? new Intl.DateTimeFormat("en-US", {
        month: "long",
        day: "numeric",
        year: "numeric",
        timeZone: "America/New_York",
        timeZoneName: "short",
      }).format(new Date(ranked.publishedAt))
    : null;
  const schema = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "ItemList",
        name: page.title,
        numberOfItems: rows.length,
        itemListElement: rows.map((row) => ({
          "@type": "ListItem",
          position: row.rank,
          name: `${row.name} (${row.symbol})`,
          url: `https://assetscore.net/stocks/${row.symbol}`,
        })),
      },
      {
        "@type": "FAQPage",
        mainEntity: SECTOR_FAQS.map((item) => ({
          "@type": "Question",
          name: item.question,
          acceptedAnswer: { "@type": "Answer", text: item.answer },
        })),
      },
    ],
  };
  return (
    <div>
      <SiteHeader />
      <main className="mx-auto w-full max-w-6xl px-4 pt-16 pb-24 sm:px-6">
        <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase">Rankings</p>
        <h1 className="mt-4 max-w-3xl text-4xl font-medium tracking-[-0.045em] text-balance sm:text-5xl">{page.title}</h1>
        <p className="mt-4 max-w-3xl text-sm leading-7 text-muted">{page.lead}</p>
        <p className="mt-4 text-sm text-foreground">
          {ranked.sector.eligible} eligible {ranked.sector.eligible === 1 ? "company" : "companies"}. Last updated: {updated ?? "No ranking has been published yet."}
        </p>
        <nav className="mt-6 flex flex-wrap gap-3 text-sm" aria-label="Index rankings">
          {RANKING_PAGES.map((item) => (
            <Link key={item.slug} href={`/rankings/${item.slug}`} className="rounded-full border border-line px-3 py-2 text-accent hover:brightness-110">
              {item.name}
            </Link>
          ))}
        </nav>
        <SectorNav current={page.slug} />
        {rows.length === 0 ? (
          <p className="mt-10 text-sm text-muted">No eligible company in the published dataset has this sector.</p>
        ) : (
          <>
          <ol className="mt-8 divide-y divide-line rounded-2xl border border-line md:hidden">
            {rows.map((row) => (
              <li key={row.symbol}>
                <Link href={`/stocks/${row.symbol}`} className="flex items-baseline justify-between gap-3 px-4 py-3">
                  <span className="min-w-0">
                    <span className="font-mono text-xs text-muted">{row.rank}</span>
                    <span className="ml-3 font-medium">{row.symbol}</span>
                    <span className="mt-1 block truncate text-sm text-muted">{row.name}</span>
                  </span>
                  <span className="shrink-0 text-right">
                    <span className={`block font-mono text-sm tabular-nums ${scoreTextClass(row.score)}`}>{row.score ?? "—"}</span>
                    <span className="block text-xs text-muted">{row.band}</span>
                  </span>
                </Link>
              </li>
            ))}
          </ol>
          <div className="mt-8 hidden overflow-x-auto rounded-2xl border border-line md:block">
            <table className="w-full min-w-[36rem] text-left text-sm">
              <thead className="border-b border-line text-muted">
                <tr>
                  <th className="px-4 py-3 font-normal">Rank</th>
                  <th className="px-4 py-3 font-normal">Company</th>
                  <th className="px-4 py-3 font-normal">AssetScore</th>
                  <th className="px-4 py-3 font-normal">Band</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.symbol} className="border-b border-line last:border-b-0">
                    <td className="px-4 py-3 font-mono text-muted tabular-nums">{row.rank}</td>
                    <td className="px-4 py-3">
                      <Link href={`/stocks/${row.symbol}`} className="font-medium hover:text-accent">
                        {row.name}
                      </Link>
                      <span className="mt-1 block font-mono text-xs text-muted">{row.symbol}</span>
                    </td>
                    <td className={`px-4 py-3 font-mono tabular-nums ${scoreTextClass(row.score)}`}>{row.score ?? "—"}</td>
                    <td className="px-4 py-3 text-muted">{row.band}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </>
        )}
        <section className="mt-12 max-w-3xl">
          <h2 className="text-2xl font-medium tracking-[-0.03em]">Questions about this ranking</h2>
          <dl className="mt-6 space-y-6">
            {SECTOR_FAQS.map((item) => (
              <div key={item.question}>
                <dt className="text-sm font-medium">{item.question}</dt>
                <dd className="mt-2 text-sm leading-7 text-muted">{item.answer}</dd>
              </div>
            ))}
          </dl>
        </section>
      </main>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(schema) }} />
      <SiteFooter />
    </div>
  );
}

function SectorNav({ current }: { current: string | null }) {
  return (
    <nav className="mt-4 flex gap-2 overflow-x-auto pb-1 text-sm" aria-label="Sector rankings">
      {GICS_SECTORS.map((sector) => (
        <Link
          key={sector.slug}
          href={`/rankings/${sector.slug}`}
          className={`shrink-0 rounded-full border px-3 py-2 ${sector.slug === current ? "border-accent text-accent" : "border-line text-muted hover:text-foreground"}`}
        >
          {sector.name}
        </Link>
      ))}
    </nav>
  );
}
