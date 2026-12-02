"use client";

import Link from "next/link";
import { useMemo, useState, type ReactNode } from "react";
import { RemoveFavorite } from "@/components/remove-favorite";
import { CountingNumber, ScoreGauge } from "@/components/score-gauge";
import {
  applyFavorites,
  CAP_CATEGORIES,
  EMPTY_FAVORITE_FILTERS,
  FAVORITE_SORTS,
  type CapCategoryId,
  type FavoriteFilters,
  type FavoriteRow,
  type FavoriteSort,
  type PerformancePeriod,
} from "@/lib/favorite-list";
import { scoreFillClass, scoreTextClass } from "@/lib/score";
import { GICS_SECTORS, type GicsSectorSlug } from "@/lib/sectors";
import { formatMoney } from "@/lib/stocks";

export type FavoriteCardModel = FavoriteRow & {
  price: number | null;
  band: string | null;
  pillars: Array<{ label: string; score: number | null }>;
  notices: string[];
};

const pillarShort: Record<string, string> = {
  Value: "Value",
  Growth: "Growth",
  Quality: "Quality",
  "Financial Health": "Health",
  Momentum: "Momentum",
};

const PERIODS: Array<{ id: PerformancePeriod; label: string }> = [
  { id: "daily", label: "Daily" },
  { id: "weekly", label: "Weekly" },
  { id: "monthly", label: "Monthly" },
  { id: "threeMonth", label: "3-month" },
  { id: "yearly", label: "Yearly" },
];

export function FavoriteBrowser({ rows }: { rows: FavoriteCardModel[] }) {
  const [sort, setSort] = useState<FavoriteSort>("added-desc");
  const [filters, setFilters] = useState<FavoriteFilters>(EMPTY_FAVORITE_FILTERS);
  const exchanges = [...new Set(rows.flatMap((row) => (row.exchange ? [row.exchange] : [])))].sort((left, right) => left.localeCompare(right));
  const visible = useMemo(() => applyFavorites(rows, filters, sort), [rows, filters, sort]);
  const active = activeFilters(filters);
  const sortMetric = metricForSort(sort);

  function update(patch: Partial<FavoriteFilters>) {
    setFilters((current) => ({ ...current, ...patch }));
  }

  return (
    <div className="mt-6">
      <div className="flex flex-col gap-3 rounded-2xl border border-line bg-card p-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:flex-wrap lg:items-end">
          <Field label="Sort">
            <select aria-label="Sort favorites" value={sort} onChange={(event) => setSort(event.target.value as FavoriteSort)} className={selectClass}>
              {FAVORITE_SORTS.map((option) => (
                <option key={option.id} value={option.id}>{option.label}</option>
              ))}
            </select>
          </Field>
          <Field label="Sector">
            <select aria-label="Filter by sector" value={filters.sector ?? ""} onChange={(event) => update({ sector: (event.target.value || null) as GicsSectorSlug | null })} className={selectClass}>
              <option value="">All sectors</option>
              {GICS_SECTORS.map((sector) => (
                <option key={sector.slug} value={sector.slug}>{sector.name}</option>
              ))}
            </select>
          </Field>
          <Field label="Exchange">
            <select aria-label="Filter by exchange" value={filters.exchange ?? ""} onChange={(event) => update({ exchange: event.target.value || null })} className={selectClass}>
              <option value="">All exchanges</option>
              {exchanges.map((exchange) => (
                <option key={exchange} value={exchange}>{exchange}</option>
              ))}
            </select>
          </Field>
          <Field label="Market cap">
            <select aria-label="Filter by market cap" value={filters.cap ?? ""} onChange={(event) => update({ cap: (event.target.value || null) as CapCategoryId | null })} className={selectClass}>
              <option value="">All sizes</option>
              {CAP_CATEGORIES.map((category) => (
                <option key={category.id} value={category.id}>{category.label}</option>
              ))}
            </select>
          </Field>
          <Field label="Performance">
            <select
              aria-label="Filter by performance"
              value={filters.performancePeriod && filters.performanceDirection ? `${filters.performancePeriod}:${filters.performanceDirection}` : ""}
              onChange={(event) => {
                const [period, direction] = event.target.value.split(":");
                update({
                  performancePeriod: (period || null) as PerformancePeriod | null,
                  performanceDirection: direction === "positive" || direction === "negative" ? direction : null,
                });
              }}
              className={selectClass}
            >
              <option value="">Any performance</option>
              {PERIODS.flatMap((period) => [
                <option key={`${period.id}:positive`} value={`${period.id}:positive`}>{period.label} gain</option>,
                <option key={`${period.id}:negative`} value={`${period.id}:negative`}>{period.label} loss</option>,
              ])}
            </select>
          </Field>
          <Range label="AssetScore" min={filters.scoreMin} max={filters.scoreMax} onChange={(scoreMin, scoreMax) => update({ scoreMin, scoreMax })} />
          <Range label="Financial Health" min={filters.healthMin} max={filters.healthMax} onChange={(healthMin, healthMax) => update({ healthMin, healthMax })} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm text-muted">{visible.length} of {rows.length} {rows.length === 1 ? "favorite" : "favorites"}</p>
          {active.map((item) => (
            <span key={item} className="rounded-full border border-line px-3 py-1 text-xs text-foreground">{item}</span>
          ))}
          {active.length > 0 || sort !== "added-desc" ? (
            <button type="button" onClick={() => { setFilters(EMPTY_FAVORITE_FILTERS); setSort("added-desc"); }} className="text-sm text-foreground hover:text-accent">
              Clear all
            </button>
          ) : null}
        </div>
      </div>
      {visible.length === 0 ? (
        <p className="mt-4 text-sm leading-6 text-muted">No favorites match these filters.</p>
      ) : (
        <ul className="mt-4 divide-y divide-line overflow-hidden rounded-2xl border border-line bg-card">
          {visible.map((row) => (
            <li key={row.id} className="relative flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1 pl-4">
              <span className={`absolute inset-y-0 left-0 w-1 ${scoreFillClass(row.score)}`} />
              <Link href={`/stocks/${row.ticker}`} className="w-14 shrink-0 text-sm font-medium tracking-[-0.03em] hover:text-accent">{row.ticker}</Link>
              <Link href={`/stocks/${row.ticker}`} className="min-w-0 flex-1 truncate text-sm text-muted hover:text-foreground">{row.name}</Link>
              <p className="hidden w-[7.5rem] min-w-[7.5rem] max-w-[7.5rem] shrink-0 text-right font-mono text-xs tabular-nums sm:block">{row.price == null ? "—" : formatMoney(row.price)}</p>
              {sortMetric ? (
                <p className="w-16 shrink-0 text-right font-mono text-xs tabular-nums text-muted">{formatMetric(row, sortMetric)}</p>
              ) : null}
              <div className="flex w-9 min-w-9 max-w-9 shrink-0 justify-center">
                {row.score == null ? <span className="font-mono text-xs text-muted">—</span> : <ScoreGauge score={row.score} size={32} id={`favorite-${row.ticker}`} />}
              </div>
              <p className="hidden w-24 min-w-24 max-w-24 shrink-0 truncate text-xs text-muted md:block">{row.band ?? "Not scored"}</p>
              <div className="hidden shrink-0 items-center gap-2 lg:flex">
                {row.pillars.map((pillar) => (
                  <span key={pillar.label} className="flex w-[4.75rem] min-w-[4.75rem] max-w-[4.75rem] items-baseline justify-between gap-1" title={pillar.label}>
                    <span className="text-[10px] text-muted">{pillarShort[pillar.label] ?? pillar.label}</span>
                    <CountingNumber score={pillar.score} className={`font-mono text-xs tabular-nums ${pillar.score == null ? "text-muted" : scoreTextClass(pillar.score)}`} />
                  </span>
                ))}
              </div>
              <RemoveFavorite ticker={row.ticker} className="shrink-0 text-xs" />
              {row.notices.length > 0 ? <p className="basis-full text-xs leading-5 text-foreground">{row.notices.join(" ")}</p> : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const selectClass = "h-10 w-full rounded-full border border-line bg-background px-3 text-sm text-foreground lg:w-auto";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block min-w-0 flex-1 text-xs text-muted lg:min-w-40 lg:flex-none">
      <span className="mb-1 block">{label}</span>
      {children}
    </label>
  );
}

function Range({ label, min, max, onChange }: { label: string; min: number | null; max: number | null; onChange: (min: number | null, max: number | null) => void }) {
  return (
    <fieldset className="min-w-0 flex-1 lg:flex-none">
      <legend className="mb-1 text-xs text-muted">{label}</legend>
      <div className="flex gap-2">
        <input aria-label={`${label} minimum`} inputMode="decimal" value={min ?? ""} placeholder="Min" onChange={(event) => onChange(numberOrNull(event.target.value), max)} className="h-10 w-20 rounded-full border border-line bg-background px-3 text-sm" />
        <input aria-label={`${label} maximum`} inputMode="decimal" value={max ?? ""} placeholder="Max" onChange={(event) => onChange(min, numberOrNull(event.target.value))} className="h-10 w-20 rounded-full border border-line bg-background px-3 text-sm" />
      </div>
    </fieldset>
  );
}

function numberOrNull(value: string) {
  if (!value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function metricForSort(sort: FavoriteSort): PerformancePeriod | "cap" | null {
  if (sort.startsWith("daily")) return "daily";
  if (sort.startsWith("weekly")) return "weekly";
  if (sort.startsWith("monthly")) return "monthly";
  if (sort.startsWith("threeMonth")) return "threeMonth";
  if (sort.startsWith("yearly")) return "yearly";
  if (sort.startsWith("cap")) return "cap";
  return null;
}

function formatMetric(row: FavoriteCardModel, metric: PerformancePeriod | "cap") {
  if (metric === "cap") {
    if (row.marketCap == null) return "—";
    return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 1 }).format(row.marketCap);
  }
  const value = row[metric];
  if (value == null) return "—";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(1)}%`;
}

function activeFilters(filters: FavoriteFilters) {
  const items: string[] = [];
  const sector = GICS_SECTORS.find((item) => item.slug === filters.sector);
  if (sector) items.push(sector.name);
  if (filters.scoreMin != null || filters.scoreMax != null) items.push(`AssetScore ${rangeLabel(filters.scoreMin, filters.scoreMax)}`);
  if (filters.healthMin != null || filters.healthMax != null) items.push(`Financial Health ${rangeLabel(filters.healthMin, filters.healthMax)}`);
  const cap = CAP_CATEGORIES.find((item) => item.id === filters.cap);
  if (cap) items.push(cap.label);
  if (filters.exchange) items.push(filters.exchange);
  if (filters.performancePeriod && filters.performanceDirection) {
    const period = PERIODS.find((item) => item.id === filters.performancePeriod)?.label ?? filters.performancePeriod;
    items.push(`${period} ${filters.performanceDirection === "positive" ? "gain" : "loss"}`);
  }
  return items;
}

function rangeLabel(min: number | null, max: number | null) {
  if (min != null && max != null) return `${min}–${max}`;
  if (min != null) return `${min}+`;
  return `up to ${max}`;
}
