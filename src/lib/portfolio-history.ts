export type HoldingSnapshot = {
  portfolioId: string;
  snapshotDate: string;
  ticker: string;
  shares: number;
  closePrice: number | null;
  priceDate: string | null;
  marketValue: number | null;
  allocationPercent: number | null;
  currency: string;
};

export type HistoryHolding = {
  ticker: string;
  shares: number;
  value: number | null;
  percent: number | null;
};

export type HistoryPoint = {
  date: string;
  value: number | null;
  flow: number | null;
  marketMove: number | null;
  cumulativeFlow: number | null;
  cumulativeMarket: number | null;
  performance: number | null;
  holdings: HistoryHolding[];
};

export type HistoryRange = "1W" | "1M" | "3M" | "6M" | "YTD" | "1Y" | "ALL";

const TICKER_COLORS = ["#7eb6d6", "#d2b16a", "#8bc46e", "#d47862", "#b9a0d6", "#6fbfb0", "#d4a05a", "#c47b8a", "#9aa7b8", "#c4c56a"];

export function tickerColor(ticker: string) {
  let hash = 0;
  for (const character of ticker.toUpperCase()) hash = (Math.imul(hash, 31) + character.charCodeAt(0)) >>> 0;
  return TICKER_COLORS[hash % TICKER_COLORS.length];
}

export function closeOnOrBefore(prices: { date: string; price: number }[], day: string) {
  let chosen: { date: string; price: number } | null = null;
  for (const price of prices) {
    if (price.date <= day && price.price > 0 && (!chosen || price.date > chosen.date)) chosen = price;
  }
  return chosen;
}

export function buildHoldingSnapshots(input: {
  portfolioId: string;
  snapshotDate: string;
  currency?: string;
  holdings: { ticker: string; shares: number }[];
  prices: { ticker: string; date: string; price: number }[];
}): HoldingSnapshot[] {
  const combined = new Map<string, number>();
  for (const holding of input.holdings) {
    if (!(holding.shares > 0)) continue;
    const ticker = holding.ticker.toUpperCase();
    combined.set(ticker, (combined.get(ticker) ?? 0) + holding.shares);
  }
  const priced = [...combined].flatMap(([ticker, shares]) => {
    const price = closeOnOrBefore(
      input.prices.filter((item) => item.ticker.toUpperCase() === ticker),
      input.snapshotDate,
    );
    if (!price) return [];
    const marketValue = roundMoney(shares * price.price);
    return [{ ticker, shares, closePrice: price.price, priceDate: price.date, marketValue }];
  });
  const total = priced.reduce((sum, row) => sum + row.marketValue, 0);
  return priced.map((row) => ({
    portfolioId: input.portfolioId,
    snapshotDate: input.snapshotDate,
    ticker: row.ticker,
    shares: row.shares,
    closePrice: row.closePrice,
    priceDate: row.priceDate,
    marketValue: row.marketValue,
    allocationPercent: total > 0 ? roundPercent((row.marketValue / total) * 100) : null,
    currency: input.currency ?? "USD",
  }));
}

export function portfolioHistory(rows: HoldingSnapshot[], snapshotDates?: string[]): HistoryPoint[] {
  const dates = [...new Set([...(snapshotDates ?? []), ...rows.map((row) => row.snapshotDate)])].sort();
  let previous = new Map<string, { shares: number; value: number }>();
  let cumulativeFlow = 0;
  let cumulativeMarket = 0;
  let origin: number | null = null;
  const points: HistoryPoint[] = [];
  for (const date of dates) {
    const dayRows = rows.filter((row) => row.snapshotDate === date);
    const complete = dayRows.every((row) => row.marketValue != null && row.closePrice != null);
    const current = new Map(dayRows.map((row) => [row.ticker, { shares: row.shares, value: row.marketValue, price: row.closePrice }]));
    const tickers = new Set([...previous.keys(), ...current.keys()]);
    let flow = 0;
    let marketMove = 0;
    let priced = complete;
    for (const ticker of tickers) {
      const before = previous.get(ticker);
      const after = current.get(ticker);
      const price = after?.price ?? (before && before.shares > 0 ? before.value / before.shares : null);
      const nextShares = after?.shares ?? 0;
      const previousShares = before?.shares ?? 0;
      if (price == null) {
        priced = false;
        continue;
      }
      flow += (nextShares - previousShares) * price;
      if (before) marketMove += previousShares * price - before.value;
    }
    const value = complete ? roundMoney(dayRows.reduce((sum, row) => sum + (row.marketValue ?? 0), 0)) : null;
    if (priced && value != null) {
      cumulativeFlow += flow;
      cumulativeMarket += marketMove;
      if (origin == null && value > 0) origin = value;
    }
    points.push({
      date,
      value,
      flow: priced ? roundMoney(flow) : null,
      marketMove: priced ? roundMoney(marketMove) : null,
      cumulativeFlow: priced ? roundMoney(cumulativeFlow) : null,
      cumulativeMarket: priced ? roundMoney(cumulativeMarket) : null,
      performance: priced && origin != null && origin > 0 ? roundPercent((cumulativeMarket / origin) * 100) : null,
      holdings: dayRows
        .map((row) => ({ ticker: row.ticker, shares: row.shares, value: row.marketValue, percent: row.allocationPercent }))
        .sort((left, right) => (right.value ?? 0) - (left.value ?? 0) || left.ticker.localeCompare(right.ticker)),
    });
    if (complete) {
      previous = new Map(dayRows.map((row) => [row.ticker, { shares: row.shares, value: row.marketValue as number }]));
    }
  }
  return points;
}

export function filterHistory(points: HistoryPoint[], range: HistoryRange) {
  const last = points[points.length - 1]?.date;
  if (!last || range === "ALL") return points;
  const end = new Date(`${last}T00:00:00Z`);
  const start = new Date(end);
  if (range === "1W") start.setUTCDate(start.getUTCDate() - 7);
  else if (range === "1M") start.setUTCMonth(start.getUTCMonth() - 1);
  else if (range === "3M") start.setUTCMonth(start.getUTCMonth() - 3);
  else if (range === "6M") start.setUTCMonth(start.getUTCMonth() - 6);
  else if (range === "1Y") start.setUTCFullYear(start.getUTCFullYear() - 1);
  else start.setUTCMonth(0, 1);
  const from = start.toISOString().slice(0, 10);
  return points.filter((point) => point.date >= from);
}

function roundMoney(value: number) {
  return Math.round(value * 100) / 100;
}

function roundPercent(value: number) {
  return Math.round(value * 100) / 100;
}
