import { buildHoldingSnapshots, closeOnOrBefore } from "../src/lib/portfolio-history";

type HoldingRow = { portfolio_id: string; ticker: string; shares: number | string | null };
type PricePoint = { date: string; price: number };

const snapshotDate = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());

function projectUrl() {
  return (process.env.SUPABASE_URL ?? "").replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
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
  const portfolioResponse = await rest("portfolios?select=id");
  const portfolioIds = ((await portfolioResponse.json()) as { id: string }[]).map((row) => row.id);
  const knownResponse = await rest("portfolio_history_days?select=portfolio_id");
  const known = new Set(((await knownResponse.json()) as { portfolio_id: string }[]).map((row) => row.portfolio_id));
  const holdingsResponse = await rest("portfolio_stocks?select=portfolio_id,ticker,shares");
  const holdings = (await holdingsResponse.json()) as HoldingRow[];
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
  if (days.length > 0) {
    await rest("portfolio_history_days", {
      method: "POST",
      headers: { Prefer: "resolution=ignore-duplicates" },
      body: JSON.stringify(days),
    });
  }
  if (rows.length > 0) {
    await rest("portfolio_holding_history", {
      method: "POST",
      headers: { Prefer: "resolution=ignore-duplicates" },
      body: JSON.stringify(rows.map((row) => ({
        portfolio_id: row.portfolioId,
        snapshot_date: row.snapshotDate,
        ticker: row.ticker,
        shares: row.shares,
        close_price: row.closePrice,
        price_date: row.priceDate,
        market_value: row.marketValue,
        allocation_percent: row.allocationPercent,
        currency: row.currency,
      }))),
    });
  }
  console.log(`Stored ${rows.length} holding rows across ${days.length} portfolios for ${snapshotDate}. Existing rows were left unchanged.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Portfolio history failed.");
  process.exit(1);
});
