import { loadLocalEnv } from "./client.mjs";

loadLocalEnv();
const url = new URL("https://api.marketstack.com/v2/eod/latest");
url.searchParams.set("access_key", process.env.MARKETSTACK_API_KEY);
url.searchParams.set("symbols", "SATS");
url.searchParams.set("limit", "5");
const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
const body = await response.json();
const row = body.data?.[0] ?? {};
console.log(JSON.stringify({
  status: response.status,
  usage: response.headers.get("x-increment-usage"),
  remaining: response.headers.get("x-quota-remaining"),
  symbol: row.symbol ?? null,
  name: row.name ?? null,
  exchange: row.exchange ?? null,
  date: row.date ?? null,
  currency: row.price_currency ?? null,
  error: body.error?.message ?? null,
}));
