import { loadLocalEnv, marketstack, tradingDate, asNumber, validateBar } from "./client.mjs";

loadLocalEnv();
const SYMBOLS = ["AMZN", "NVDA", "AAPL", "CRWD", "AVGO", "TSLA"];

function yearsAgo(years) {
  const date = new Date();
  date.setUTCFullYear(date.getUTCFullYear() - years);
  return date.toISOString().slice(0, 10);
}

async function msBars(symbol) {
  const rows = [];
  let offset = 0;
  let total = 0;
  do {
    const page = await marketstack("/v2/eod", {
      symbols: symbol,
      date_from: yearsAgo(10),
      date_to: new Date().toISOString().slice(0, 10),
      sort: "ASC",
      limit: 1000,
      offset,
    });
    total = page.pagination.total;
    rows.push(...page.data.filter(validateBar));
    offset += page.pagination.count;
    if (!page.pagination.count) break;
  } while (offset < total);
  return rows.map((row) => ({
    date: tradingDate(row.date),
    close: asNumber(row.close),
    adj: asNumber(row.adj_close),
    volume: asNumber(row.volume),
    adjVolume: asNumber(row.adj_volume),
  }));
}

async function fmpBars(symbol) {
  const url = new URL("https://financialmodelingprep.com/stable/historical-price-eod/full");
  url.searchParams.set("symbol", symbol);
  url.searchParams.set("from", yearsAgo(10));
  url.searchParams.set("to", new Date().toISOString().slice(0, 10));
  const response = await fetch(url, { headers: { apikey: process.env.FMP_API_KEY ?? "" }, signal: AbortSignal.timeout(20_000) });
  const body = await response.json();
  return (Array.isArray(body) ? body : []).map((row) => ({
    date: tradingDate(row.date),
    close: asNumber(row.close),
    volume: asNumber(row.volume),
  }));
}

function median(values) {
  const sorted = values.filter((value) => value != null).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
}

for (const symbol of SYMBOLS) {
  const left = await msBars(symbol);
  const right = await fmpBars(symbol);
  const fmp = new Map(right.map((row) => [row.date, row]));
  const byYear = new Map();
  for (const bar of left) {
    const other = fmp.get(bar.date);
    if (!other?.close) continue;
    const year = bar.date.slice(0, 4);
    const bucket = byYear.get(year) ?? [];
    bucket.push(bar.close / other.close);
    byYear.set(year, bucket);
  }
  const summary = [...byYear.entries()].map(([year, ratios]) => `${year}:${median(ratios).toFixed(3)}`).join(" ");
  console.log(symbol, summary);
  if (symbol === "CRWD") {
    let previous = null;
    for (const bar of left) {
      const other = fmp.get(bar.date);
      if (!other?.close) continue;
      const ratio = bar.close / other.close;
      const bucket = ratio > 2 ? 4 : 1;
      if (previous != null && bucket !== previous.bucket) {
        console.log(" transition", previous.date, previous.ratio.toFixed(3), "->", bar.date, ratio.toFixed(3));
      }
      previous = { date: bar.date, ratio, bucket };
    }
  }
}
