"use client";

import { useMemo, useState, type PointerEvent } from "react";
import { filterHistory, tickerColor, type HistoryPoint, type HistoryRange } from "@/lib/portfolio-history";
import { formatMoney } from "@/lib/stocks";

const RANGES: HistoryRange[] = ["1W", "1M", "3M", "6M", "YTD", "1Y", "ALL"];

export function PortfolioHistoryChart({ points }: { points: HistoryPoint[] }) {
  const [range, setRange] = useState<HistoryRange>("ALL");
  const [hidden, setHidden] = useState<string[]>([]);
  const [hover, setHover] = useState<number | null>(null);
  const [view, setView] = useState<"value" | "holdings">("value");
  const [allocationMode, setAllocationMode] = useState<"percent" | "dollar">("percent");
  const visible = useMemo(() => filterHistory(points, range), [points, range]);
  const tickers = [...new Set(points.flatMap((point) => point.holdings.map((holding) => holding.ticker)))].sort();
  const active = hover != null ? visible[hover] : visible[visible.length - 1];

  if (points.length === 0) {
    return (
      <section className="mt-10 rounded-2xl border border-line bg-card p-6 sm:p-8">
        <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase">Portfolio History</p>
        <h2 className="mt-3 text-2xl font-medium tracking-[-0.03em]">Stored portfolio valuations.</h2>
        <p className="mt-4 max-w-2xl text-sm leading-6 text-muted">
          No daily valuation is stored yet. History is recorded after the market close from the shares held that day. Earlier days are not rebuilt from the current holdings.
        </p>
      </section>
    );
  }

  return (
    <section className="mt-10 rounded-2xl border border-line bg-card p-6 sm:p-8">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase">Portfolio History</p>
          <h2 className="mt-3 text-2xl font-medium tracking-[-0.03em]">Stored portfolio valuations.</h2>
        </div>
        <div className="flex flex-wrap gap-2">
          {RANGES.map((item) => (
            <button key={item} type="button" aria-pressed={range === item} onClick={() => { setRange(item); setHover(null); }} className={`h-8 rounded-full px-3 font-mono text-[11px] uppercase ${range === item ? "bg-foreground text-background" : "border border-line text-muted"}`}>
              {item}
            </button>
          ))}
        </div>
      </div>
      <p className="mt-4 max-w-3xl text-sm leading-6 text-muted">
        Performance is the change caused by prices. Shares added or removed are treated as money invested or withdrawn at the close used that day, and are not counted as investment growth.
      </p>
      {active ? (
        <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-3">
          <div>
            <dt className="text-xs text-muted">Date</dt>
            <dd className="mt-1 font-mono">{active.date}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted">Portfolio value</dt>
            <dd className="mt-1 font-mono">{active.value == null ? "—" : formatMoney(active.value)}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted">Price performance</dt>
            <dd className="mt-1 font-mono">{active.performance == null ? "—" : `${active.performance.toFixed(2)}%`}</dd>
          </div>
        </dl>
      ) : null}
      <div className="mt-4 flex flex-wrap gap-2">
        <button type="button" aria-pressed={view === "value"} onClick={() => setView("value")} className={`h-8 rounded-full px-3 text-sm ${view === "value" ? "bg-foreground text-background" : "border border-line text-muted"}`}>Portfolio value</button>
        <button type="button" aria-pressed={view === "holdings"} onClick={() => setView("holdings")} className={`h-8 rounded-full px-3 text-sm ${view === "holdings" ? "bg-foreground text-background" : "border border-line text-muted"}`}>Holding values</button>
      </div>
      <ValueChart points={visible} hover={hover} onHover={setHover} mode={view} hidden={hidden} />
      <div className="mt-4 flex flex-wrap gap-2">
        {tickers.map((ticker) => {
          const off = hidden.includes(ticker);
          return (
            <button key={ticker} type="button" aria-pressed={!off} onClick={() => setHidden((current) => off ? current.filter((item) => item !== ticker) : [...current, ticker])} className={`h-8 rounded-full border px-3 text-sm ${off ? "border-line text-muted" : "border-transparent text-background"}`} style={off ? undefined : { backgroundColor: tickerColor(ticker) }}>
              {ticker}
            </button>
          );
        })}
      </div>
      <div className="mt-8 flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-sm font-medium">Allocation over time</h3>
        <div className="flex gap-2">
          <button type="button" aria-pressed={allocationMode === "percent"} onClick={() => setAllocationMode("percent")} className={`h-8 rounded-full px-3 text-sm ${allocationMode === "percent" ? "bg-foreground text-background" : "border border-line text-muted"}`}>Percent</button>
          <button type="button" aria-pressed={allocationMode === "dollar"} onClick={() => setAllocationMode("dollar")} className={`h-8 rounded-full px-3 text-sm ${allocationMode === "dollar" ? "bg-foreground text-background" : "border border-line text-muted"}`}>Dollars</button>
        </div>
      </div>
      <AllocationChart points={visible} hidden={hidden} hover={hover} onHover={setHover} mode={allocationMode} />
      {active ? (
        <ul className="mt-4 space-y-1 text-sm text-muted">
          {active.holdings.filter((holding) => !hidden.includes(holding.ticker)).map((holding) => (
            <li key={holding.ticker}>
              <span style={{ color: tickerColor(holding.ticker) }}>{holding.ticker}</span>
              {` · ${holding.shares} shares · ${holding.value == null ? "—" : formatMoney(holding.value)} · ${holding.percent == null ? "—" : `${holding.percent.toFixed(1)}%`}`}
            </li>
          ))}
          {active.flow != null ? <li>Money added or removed this day: {formatMoney(active.flow)}</li> : null}
        </ul>
      ) : <p className="mt-4 text-sm text-muted">No stored valuation falls in this period.</p>}
    </section>
  );
}

function ValueChart({ points, hover, onHover, mode, hidden }: { points: HistoryPoint[]; hover: number | null; onHover: (index: number | null) => void; mode: "value" | "holdings"; hidden: string[] }) {
  const width = 720;
  const height = 240;
  const pad = { left: 16, right: 16, top: 16, bottom: 24 };
  const values = mode === "value"
    ? points.map((point) => point.value)
    : points.flatMap((point) => point.holdings.filter((holding) => !hidden.includes(holding.ticker)).map((holding) => holding.value));
  const finite = values.filter((value): value is number => value != null);
  const min = finite.length ? Math.min(...finite) : 0;
  const max = finite.length ? Math.max(...finite) : 1;
  const span = max - min || 1;
  const xFor = (index: number) => pad.left + (points.length <= 1 ? (width - pad.left - pad.right) / 2 : (index / (points.length - 1)) * (width - pad.left - pad.right));
  const yFor = (value: number) => pad.top + ((max - value) / span) * (height - pad.top - pad.bottom);
  const line = (series: (number | null)[]) => series.map((value, index) => (value == null ? "" : `${index > 0 && series[index - 1] != null ? "L" : "M"} ${xFor(index).toFixed(1)} ${yFor(value).toFixed(1)}`)).join(" ");
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="mt-4 h-56 w-full touch-none" role="img" aria-label="Portfolio value over stored dates" onPointerMove={(event) => onHover(indexAt(event, points.length, width, pad.left))} onPointerLeave={() => onHover(null)}>
      {mode === "value" ? <path d={line(points.map((point) => point.value))} fill="none" stroke="#d7f25c" strokeWidth="2" /> : tickersIn(points, hidden).map((ticker) => (
        <path key={ticker} d={line(points.map((point) => point.holdings.find((holding) => holding.ticker === ticker)?.value ?? null))} fill="none" stroke={tickerColor(ticker)} strokeWidth="2" />
      ))}
      {hover != null ? <line x1={xFor(hover)} x2={xFor(hover)} y1={pad.top} y2={height - pad.bottom} stroke="rgba(243,244,246,0.35)" /> : null}
    </svg>
  );
}

function AllocationChart({ points, hidden, hover, onHover, mode }: { points: HistoryPoint[]; hidden: string[]; hover: number | null; onHover: (index: number | null) => void; mode: "percent" | "dollar" }) {
  const width = 720;
  const height = 180;
  const tickers = tickersIn(points, hidden).sort((left, right) => left.localeCompare(right));
  const scale = mode === "percent" ? 100 : Math.max(1, ...points.map((point) => point.holdings.filter((holding) => !hidden.includes(holding.ticker)).reduce((sum, holding) => sum + (holding.value ?? 0), 0)));
  const xFor = (index: number) => points.length <= 1 ? width / 2 : (index / (points.length - 1)) * width;
  const areas = tickers.map((ticker) => {
    const upper: string[] = [];
    const lower: string[] = [];
    points.forEach((point, index) => {
      const present = new Map(point.holdings.map((holding) => [holding.ticker, holding]));
      let base = 0;
      for (const name of tickers) {
        const holding = present.get(name);
        const slice = !holding ? 0 : mode === "dollar" ? (holding.value ?? 0) : (holding.percent ?? 0);
        if (name === ticker) {
          upper.push(`${xFor(index).toFixed(1)},${(height - ((base + slice) / scale) * height).toFixed(1)}`);
          lower.push(`${xFor(index).toFixed(1)},${(height - (base / scale) * height).toFixed(1)}`);
        }
        base += slice;
      }
    });
    return { ticker, path: upper.length ? `M ${upper.join(" L ")} L ${[...lower].reverse().join(" L ")} Z` : "" };
  });
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="mt-3 h-40 w-full touch-none" role="img" aria-label="Historical allocation by holding" onPointerMove={(event) => onHover(indexAt(event, points.length, width, 0))} onPointerLeave={() => onHover(null)}>
      {areas.map((area) => <path key={area.ticker} d={area.path} fill={tickerColor(area.ticker)} opacity={hover == null ? 0.85 : 0.75} />)}
    </svg>
  );
}

function tickersIn(points: HistoryPoint[], hidden: string[]) {
  return [...new Set(points.flatMap((point) => point.holdings.map((holding) => holding.ticker)))].filter((ticker) => !hidden.includes(ticker));
}

function indexAt(event: PointerEvent<SVGSVGElement>, count: number, width: number, padLeft: number) {
  if (count === 0) return null;
  const rect = event.currentTarget.getBoundingClientRect();
  const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  const x = ratio * width;
  const plot = width - padLeft;
  const index = Math.round(((x - padLeft) / plot) * (count - 1));
  return Math.min(count - 1, Math.max(0, index));
}
