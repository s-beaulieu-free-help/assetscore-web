"use client";

import { useMemo, useState } from "react";
import { formatFetchedAt } from "@/components/market-data-status";
import { NEWS_CATEGORIES, type NewsArticle, type NewsCategory } from "@/lib/financial-news/types";

const PAGE_SIZE = 6;

export function FinancialNewsFeed({ items }: { items: NewsArticle[] }) {
  const [category, setCategory] = useState<NewsCategory | "All">("All");
  const [visible, setVisible] = useState(PAGE_SIZE);
  const filtered = useMemo(
    () => (category === "All" ? items : items.filter((item) => item.category === category)),
    [category, items],
  );
  const shown = filtered.slice(0, visible);

  return (
    <div className="mt-8">
      <div className="flex flex-wrap gap-2" role="toolbar" aria-label="News categories">
        <FilterButton
          label="All"
          active={category === "All"}
          onClick={() => {
            setCategory("All");
            setVisible(PAGE_SIZE);
          }}
        />
        {NEWS_CATEGORIES.map((item) => (
          <FilterButton
            key={item}
            label={item}
            active={category === item}
            onClick={() => {
              setCategory(item);
              setVisible(PAGE_SIZE);
            }}
          />
        ))}
      </div>
      {shown.length === 0 ? (
        <p className="mt-6 text-sm leading-6 text-muted">No official releases are available in this category yet.</p>
      ) : (
        <div className="mt-2 divide-y divide-line">
          {shown.map((item) => (
            <article key={item.url} className="py-4">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted">
                <span className="rounded-full border border-line px-2 py-0.5 tracking-[0.08em] uppercase">{item.category}</span>
                <span>{item.publisher}</span>
                <time dateTime={item.publishedAt}>{formatFetchedAt(item.publishedAt)}</time>
              </div>
              <h3 className="mt-2 text-base leading-6 font-medium tracking-[-0.02em]">
                <a href={item.url} target="_blank" rel="noopener noreferrer" className="hover:text-accent">
                  {item.title}
                </a>
              </h3>
              {item.description ? <p className="mt-2 max-w-3xl text-sm leading-6 text-muted">{item.description}</p> : null}
              {item.tickers.length > 0 ? (
                <p className="mt-2 font-mono text-xs text-foreground/80">{item.tickers.join("  ")}</p>
              ) : null}
            </article>
          ))}
        </div>
      )}
      {visible < filtered.length ? (
        <button
          type="button"
          className="mt-4 inline-flex h-10 items-center rounded-full border border-line px-4 text-sm transition hover:bg-white/5"
          onClick={() => setVisible((count) => count + PAGE_SIZE)}
        >
          Load more
        </button>
      ) : null}
    </div>
  );
}

function FilterButton({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`inline-flex h-8 items-center rounded-full border px-3 text-xs transition ${
        active ? "border-accent/50 bg-accent/10 text-accent" : "border-line text-muted hover:bg-white/5 hover:text-foreground"
      }`}
    >
      {label}
    </button>
  );
}
