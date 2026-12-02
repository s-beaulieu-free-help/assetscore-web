import { buildHoldingSnapshots, closeOnOrBefore } from "../src/lib/portfolio-history";

type HoldingRow = { portfolio_id: string; ticker: string; shares: number | string | null };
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

async function insertIgnore(table: string, payload: unknown[]) {
  for (let index = 0; index < payload.length; index += 200) {
    const chunk = payload.slice(index, index + 200);
    if (chunk.length === 0) continue;
    await rest(table, {
      method: "POST",
      headers: { Prefer: "resolution=ignore-duplicates" },
      body: JSON.stringify(chunk),
    });
  }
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
  const url = new URL("https://financialmodelingprep.com/stable/historical-price-eod/light");
  url.searchParams.set("symbol", ticker);
  url.searchParams.set("from", from.toISOString().slice(0, 10));
  url.searchParams.set("to", snapshotDate);
  url.searchParams.set("apikey", process.env.FMP_API_KEY ?? "");
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) return [];
  const rows = (await response.json()) as Array<{ date?: string; price?: number }>;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) => (row.date && row.price != null && row.price > 0 ? [{ date: row.date, price: row.price }] : []));
}

async function main() {
  const portfolioIds = (await restAll<{ id: string }>("portfolios?select=id")).map((row) => row.id);
  const known = new Set((await restAll<{ portfolio_id: string }>("portfolio_history_days?select=portfolio_id")).map((row) => row.portfolio_id));
  const holdings = await restAll<HoldingRow>("portfolio_stocks?select=portfolio_id,ticker,shares");
  const portfolios = new Map<string, { ticker: string; shares: number }[]>();
  for (const row of holdings) {
    const shares = Number(row.shares);
    if (!(shares > 0)) continue;
    const list = portfolios.get(row.portfolio_id) ?? [];
    list.push({ ticker: row.ticker.toUpperCase(), shares });
    portfolios.set(row.portfolio_id, list);
  }
  const tickers = [...new Set([...portfolios.values()].flatMap((rows) => rows.map((row) => row.ticker)))];
  const prices = new Map<string, PricePoint[]>();
  for (const ticker of tickers) {
    prices.set(ticker, await closesFor(ticker));
    await new Promise((resolve) => setTimeout(resolve, 220));
  }
  const days: { portfolio_id: string; snapshot_date: string; currency: string }[] = [];
  const rows: ReturnType<typeof buildHoldingSnapshots> = [];
  for (const portfolioId of portfolioIds) {
    const positions = portfolios.get(portfolioId) ?? [];
    if (positions.length === 0) {
      if (known.has(portfolioId)) days.push({ portfolio_id: portfolioId, snapshot_date: snapshotDate, currency: "USD" });
      continue;
    }
    const ready = positions.every((position) => closeOnOrBefore(prices.get(position.ticker) ?? [], snapshotDate));
    if (!ready) {
      console.log(`${portfolioId}: skipped because a close was unavailable.`);
      continue;
    }
    days.push({ portfolio_id: portfolioId, snapshot_date: snapshotDate, currency: "USD" });
    rows.push(
      ...buildHoldingSnapshots({
        portfolioId,
        snapshotDate,
        holdings: positions,
        prices: positions.flatMap((position) => (prices.get(position.ticker) ?? []).map((price) => ({ ticker: position.ticker, ...price }))),
      }).map((row) => row),
    );
  }
  if (days.length === 0 && rows.length === 0) {
    console.log("No complete portfolio snapshot was available.");
    return;
  }
  await insertIgnore("portfolio_history_days", days);
  await insertIgnore("portfolio_holding_history", rows.map((row) => ({
    portfolio_id: row.portfolioId,
    snapshot_date: row.snapshotDate,
    ticker: row.ticker,
    shares: row.shares,
    close_price: row.closePrice,
    price_date: row.priceDate,
    market_value: row.marketValue,
    allocation_percent: row.allocationPercent,
    currency: row.currency,
  })));
  console.log(`Stored ${rows.length} holding rows across ${days.length} portfolios for ${snapshotDate}. Existing rows were left unchanged.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Portfolio history failed.");
  process.exit(1);
});
