"use client";

import Link from "next/link";
import { useState } from "react";
import { CountingNumber } from "@/components/score-gauge";
import { scoreFillClass, scoreTextClass } from "@/lib/score";
import type { GicsSectorSlug } from "@/lib/sectors";

type SectorList = {
  slug: GicsSectorSlug;
  name: string;
  eligible: number;
  entries: Array<{ rank: number; symbol: string; name: string; score: number; band: string }>;
};

export function SectorRankings({ sectors }: { sectors: SectorList[] }) {
  const [slug, setSlug] = useState<GicsSectorSlug>(sectors[0]?.slug ?? "information-technology");
  const selected = sectors.find((sector) => sector.slug === slug) ?? sectors[0];
  if (!selected) return null;

  return (
    <div className="mt-12">
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
        <div>
          <h3 className="text-xl font-medium tracking-[-0.03em]">Sectors</h3>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-muted">
            Each list uses the same AssetScore as the index rankings. A company is placed only when its published sector matches that classification.
          </p>
        </div>
      </div>
      <div className="mt-5 flex gap-2 overflow-x-auto pb-1" role="tablist" aria-label="Sector rankings">
        {sectors.map((sector) => {
          const active = sector.slug === selected.slug;
          return (
            <button
              key={sector.slug}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setSlug(sector.slug)}
              className={`inline-flex h-10 shrink-0 items-center gap-2 rounded-full border px-3 text-sm ${active ? "border-accent text-accent" : "border-line text-muted hover:text-foreground"}`}
            >
              <SectorIcon slug={sector.slug} />
              {sector.name}
            </button>
          );
        })}
      </div>
      <article className="mt-4 rounded-2xl border border-line bg-card px-6 py-7">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <h4 className="inline-flex items-center gap-2 text-xl font-medium tracking-[-0.03em]">
            <SectorIcon slug={selected.slug} />
            {selected.name}
          </h4>
          <Link href={`/rankings/${selected.slug}`} className="text-xs text-muted hover:text-accent">
            Full ranking
          </Link>
        </div>
        <p className="mt-2 text-sm text-muted">{selected.eligible} eligible {selected.eligible === 1 ? "company" : "companies"}</p>
        {selected.entries.length === 0 ? (
          <p className="mt-4 text-sm leading-6 text-muted">No eligible company in the published dataset has this sector.</p>
        ) : (
          <ol className="mt-5 divide-y divide-line">
            {selected.entries.slice(0, 8).map((entry) => (
              <li key={entry.symbol}>
                <Link href={`/stocks/${entry.symbol}`} className="flex items-baseline justify-between gap-3 py-3 transition hover:text-accent">
                  <span className="min-w-0">
                    <span className={`mr-2 inline-block size-1.5 rounded-full ${scoreFillClass(entry.score)}`} />
                    <span className="font-mono text-xs text-muted">{entry.rank}</span>
                    <span className="ml-3 font-medium">{entry.symbol}</span>
                    <span className="mt-1 block truncate text-sm text-muted">{entry.name}</span>
                  </span>
                  <span className="shrink-0 text-right">
                    <CountingNumber score={entry.score} className={`block font-mono text-sm tabular-nums ${scoreTextClass(entry.score)}`} />
                    <span className={`block text-xs ${scoreTextClass(entry.score)}`}>{entry.band}</span>
                  </span>
                </Link>
              </li>
            ))}
          </ol>
        )}
      </article>
    </div>
  );
}

function SectorIcon({ slug }: { slug: GicsSectorSlug }) {
  const common = { fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  return (
    <svg viewBox="0 0 16 16" className="size-4 shrink-0" aria-hidden="true">
      {slug === "information-technology" ? <path {...common} d="M6 2.5h4v3h3v5h-3v3H6v-3H3v-5h3z" /> : null}
      {slug === "health-care" ? <path {...common} d="M8 2.5v11M3.5 8h9" /> : null}
      {slug === "financials" ? <path {...common} d="M3 13.5h10M4 13.5V8M8 13.5V5M12 13.5V7M2.5 6.5 8 2.5l5.5 4" /> : null}
      {slug === "energy" ? <path {...common} d="M9 1.5 4.5 8H8l-1 6.5L12 7H8.5z" /> : null}
      {slug === "industrials" ? <path {...common} d="M2.5 11.5V7l3 1.5V7l3 1.5V6l3-1.5v7" /> : null}
      {slug === "consumer-discretionary" ? <path {...common} d="M3.5 5.5h9l-.8 7h-7.4zM6 5.5a2 2 0 0 1 4 0" /> : null}
      {slug === "consumer-staples" ? <path {...common} d="M3.5 6.5h9v6h-9zM6 6.5V4.8A1.2 1.2 0 0 1 7.2 3.5h1.6A1.2 1.2 0 0 1 10 4.8v1.7" /> : null}
      {slug === "communication-services" ? <path {...common} d="M4 11.5a4.5 4.5 0 0 1 0-7M6.2 9.8a2.2 2.2 0 0 1 0-3.6M12 4.5a4.5 4.5 0 0 1 0 7M9.8 6.2a2.2 2.2 0 0 1 0 3.6" /> : null}
      {slug === "materials" ? <path {...common} d="M8 2.5 13 5.2v5.6L8 13.5 3 10.8V5.2z" /> : null}
      {slug === "real-estate" ? <path {...common} d="M3 13.5h10M4.5 13.5V7L8 3.5 11.5 7v6.5M7 13.5v-3h2v3" /> : null}
      {slug === "utilities" ? <path {...common} d="M8 1.5v2M8 12.5v2M3.2 4.2l1.4 1.4M11.4 10.4l1.4 1.4M1.5 8h2M12.5 8h2M3.2 11.8l1.4-1.4M11.4 5.6l1.4-1.4M8 5.2a2.8 2.8 0 1 1 0 5.6 2.8 2.8 0 0 1 0-5.6z" /> : null}
    </svg>
  );
}
