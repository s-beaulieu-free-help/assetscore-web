import { planPortfolioHistorySnapshot } from "../src/lib/portfolio-history-job";

type PricePoint = { date: string; price: number };

const snapshotDate = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());

function projectUrl() {
  return (process.env.SUPABASE_URL ?? "").replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
}

async function restAll<T>(path: string) {
  const pageSize = 1000;
  const rows: T[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const separator = path.includes("?") ? "&" : "?";
    const response = await rest(`${path}${separator}limit=${pageSize}&offset=${offset}`);
    const chunk = (await response.json()) as T[];
    rows.push(...chunk);
    if (chunk.length < pageSize) return rows;
  }
}

async function rpc<T>(name: string, body: Record<string, unknown> = {}) {
  const response = await rest(`rpc/${name}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  return (await response.json()) as T;
}

async function rest(path: string, init?: RequestInit) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const url = projectUrl();
  if (!url || !key) throw new Error("Supabase credentials are missing.");
  const response = await fetch(`${url}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Supabase returned ${response.status}: ${body.slice(0, 240)}`);
  }
  return response;
}

async function closesFor(ticker: string) {
  const from = new Date(`${snapshotDate}T00:00:00Z`);
  from.setUTCDate(from.getUTCDate() - 14);
  const query = new URLSearchParams({
    select: "trading_date,close",
    ticker: `eq.${ticker}`,
    validation_status: "eq.valid",
    normalization_version: "eq.1",
    trading_date: `gte.${from.toISOString().slice(0, 10)}`,
    order: "trading_date.asc",
  });
  const response = await rest(`normalized_price_bars?${query.toString()}`);
  const rows = (await response.json()) as Array<{ trading_date?: string; close?: number }>;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) =>
    row.trading_date && row.close != null && row.close > 0 ? [{ date: row.trading_date, price: Number(row.close) }] : [],
  );
}

async function main() {
  const portfolioIds = (await rpc<Array<{ id: string }>>("portfolio_history_job_portfolios")).map((row) => row.id);
  if (portfolioIds.length === 0) {
    console.log("No portfolios are available for history publication.");
    return;
  }
  const known = new Set((await restAll<{ portfolio_id: string }>("portfolio_history_days?select=portfolio_id")).map((row) => row.portfolio_id));
  const holdings = (await rpc<Array<{ portfolio_id: string; ticker: string; shares: number | string | null }>>("portfolio_history_job_holdings")).flatMap(
    (row) => {
      const shares = Number(row.shares);
      return shares > 0 ? [{ portfolioId: row.portfolio_id, ticker: row.ticker.toUpperCase(), shares }] : [];
    },
  );
  const tickers = [...new Set(holdings.map((row) => row.ticker))];
  const prices = new Map<string, PricePoint[]>();
  for (const ticker of tickers) {
    prices.set(ticker, await closesFor(ticker));
  }
  const planned = planPortfolioHistorySnapshot({
    snapshotDate,
    portfolioIds,
    holdings,
    knownPortfolioIds: known,
    prices,
  });
  for (const skip of planned.skipped) {
    console.log(`${skip.portfolioId}: skipped because a close was unavailable.`);
  }
  if (planned.days.length === 0 && planned.rows.length === 0) {
    console.log("No complete portfolio snapshot was available.");
    return;
  }
  const result = await rpc<{ days_inserted?: number; holdings_inserted?: number }>("publish_portfolio_history_snapshot", {
    p_days: planned.days,
    p_holdings: planned.rows.map((row) => ({
      portfolio_id: row.portfolioId,
      snapshot_date: row.snapshotDate,
      ticker: row.ticker,
      shares: row.shares,
      close_price: row.closePrice,
      price_date: row.priceDate,
      market_value: row.marketValue,
      allocation_percent: row.allocationPercent,
      currency: row.currency,
    })),
  });
  console.log(
    `Stored ${result.holdings_inserted ?? 0} holding rows across ${result.days_inserted ?? 0} portfolios for ${snapshotDate}. Existing rows were left unchanged.`,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Portfolio history failed.");
  process.exit(1);
});
