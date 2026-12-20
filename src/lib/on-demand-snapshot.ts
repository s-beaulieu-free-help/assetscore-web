import type { FmpSnapshot, PricePoint } from "./fmp";
import { finitePrice } from "./data-eligibility";
import type { IsolatedMarketStore } from "./isolated-market-store";
import { scoreSnapshot } from "./score";

function metric(store: IsolatedMarketStore, ticker: string, name: string): number | null {
  const rows = store
    .getFacts(ticker)
    .filter(
      (row) =>
        row.concept === `metric:${name}` &&
        row.validation_status === "valid" &&
        row.value != null &&
        Number.isFinite(Number(row.value)),
    )
    .sort((left, right) => String(right.period_end).localeCompare(String(left.period_end)));
  return rows[0] ? Number(rows[0].value) : null;
}

function yearRange(bars: { trading_date: string; high: number | null; low: number | null }[]) {
  if (bars.length === 0) return { yearLow: null, yearHigh: null };
  const last = bars[bars.length - 1];
  const cutoff = new Date(Date.parse(`${last.trading_date}T00:00:00Z`) - 365 * 86_400_000).toISOString().slice(0, 10);
  const window = bars.filter((bar) => bar.trading_date >= cutoff);
  const highs = window.map((bar) => bar.high).filter((value): value is number => value != null);
  const lows = window.map((bar) => bar.low).filter((value): value is number => value != null);
  if (!highs.length || !lows.length) return { yearLow: null, yearHigh: null };
  const yearHigh = Math.max(...highs);
  const yearLow = Math.min(...lows);
  if (!(yearHigh > yearLow)) return { yearLow: null, yearHigh: null };
  return { yearLow, yearHigh };
}

export function buildOnDemandSnapshot(
  ticker: string,
  store: IsolatedMarketStore,
  identity?: { name?: string; sector?: string | null; industry?: string | null },
): FmpSnapshot | null {
  const latest = store.getLatest(ticker);
  const price = finitePrice(latest ? Number(latest.close) : null);
  if (!latest || price == null) return null;
  const bars = store.getBars(ticker);
  const history: PricePoint[] = bars
    .map((bar) => {
      const value = finitePrice(bar.close);
      return value == null ? null : { date: bar.trading_date, price: value };
    })
    .filter((point): point is PricePoint => point != null);
  const { yearLow, yearHigh } = yearRange(bars);
  const eps = metric(store, ticker, "ttm_diluted_eps");
  const shares = metric(store, ticker, "shares_outstanding");
  const revenueGrowth = metric(store, ticker, "revenue_growth");
  const netMargin = metric(store, ticker, "net_margin");
  const statementDate =
    store
      .getFacts(ticker)
      .filter((row) => String(row.concept).startsWith("metric:") && row.validation_status === "valid")
      .map((row) => String(row.period_end))
      .sort()
      .at(-1) ?? null;
  return {
    symbol: ticker,
    companyName: identity?.name ?? ticker,
    exchange: latest.exchange && latest.exchange.trim() !== "" ? latest.exchange : "—",
    price,
    change: history.length >= 2 ? history[history.length - 1].price - history[history.length - 2].price : 0,
    marketCap: shares != null && shares > 0 ? shares * price : null,
    pe: eps != null && eps > 0 ? price / eps : null,
    annualPe: null,
    revenue: metric(store, ticker, "annual_revenue"),
    revenueGrowth,
    netMargin,
    currentRatio: metric(store, ticker, "current_ratio"),
    debtToEquity: metric(store, ticker, "debt_to_equity"),
    operatingIncome: metric(store, ticker, "operating_income"),
    eps,
    shareholdersEquity: metric(store, ticker, "shareholders_equity"),
    volume: null,
    yearLow,
    yearHigh,
    sector: identity?.sector ?? null,
    industry: identity?.industry ?? null,
    isEtf: false,
    statementDate,
    fetchedAt: store.getCache(ticker, "latest_price")?.retrievedAt ?? new Date().toISOString(),
    history,
  };
}

export function scoreOnDemandSnapshot(snapshot: FmpSnapshot) {
  return scoreSnapshot({ ...snapshot });
}
