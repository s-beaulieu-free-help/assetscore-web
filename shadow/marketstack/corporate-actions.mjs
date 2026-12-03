import { mkdirSync, writeFileSync } from "node:fs";
import { loadLocalEnv, marketstack, tradingDate, asNumber, validateBar } from "./client.mjs";

const SYMBOLS = ["AMZN", "NVDA", "AAPL", "CRWD", "AVGO", "TSLA"];
loadLocalEnv();

function yearsAgo(years) {
  const date = new Date();
  date.setUTCFullYear(date.getUTCFullYear() - years);
  return date.toISOString().slice(0, 10);
}

async function pages(path, params) {
  const rows = [];
  let offset = 0;
  let total = 0;
  let quota = null;
  do {
    const page = await marketstack(path, { ...params, limit: 1000, offset });
    quota = page.quota ?? quota;
    total = page.pagination.total;
    rows.push(...page.data);
    offset += page.pagination.count;
    if (!page.pagination.count) break;
  } while (offset < total && offset < 5000);
  return { rows, total, quota };
}

async function fmpHistory(symbol) {
  const url = new URL("https://financialmodelingprep.com/stable/historical-price-eod/full");
  url.searchParams.set("symbol", symbol);
  url.searchParams.set("from", yearsAgo(10));
  url.searchParams.set("to", new Date().toISOString().slice(0, 10));
  const response = await fetch(url, { headers: { apikey: process.env.FMP_API_KEY ?? "" }, signal: AbortSignal.timeout(20_000) });
  const body = await response.json();
  return Array.isArray(body) ? body : [];
}

async function fmpQuote(symbol) {
  const url = new URL("https://financialmodelingprep.com/stable/quote");
  url.searchParams.set("symbol", symbol);
  const response = await fetch(url, { headers: { apikey: process.env.FMP_API_KEY ?? "" }, signal: AbortSignal.timeout(20_000) });
  const body = await response.json();
  return Array.isArray(body) ? body[0] : null;
}

const from = "2016-01-01";
const splits = await pages("/v2/splits", { symbols: SYMBOLS.join(","), date_from: from, sort: "ASC" });
const dividends = await pages("/v2/dividends", { symbols: SYMBOLS.join(","), date_from: from, sort: "ASC" });
console.log("splits", splits.total, "usage", splits.quota?.["x-increment-usage"], "dividends", dividends.total, "usage", dividends.quota?.["x-increment-usage"]);
console.log("split fields", splits.rows[0] ? Object.keys(splits.rows[0]).join(",") : "none");
console.log("dividend fields", dividends.rows[0] ? Object.keys(dividends.rows[0]).join(",") : "none");

const events = [];
for (const symbol of SYMBOLS) {
  const history = await pages("/v2/eod", { symbols: symbol, date_from: yearsAgo(10), date_to: new Date().toISOString().slice(0, 10), sort: "ASC" });
  const bars = history.rows.filter(validateBar).map((row) => ({
    date: tradingDate(row.date),
    open: asNumber(row.open),
    high: asNumber(row.high),
    low: asNumber(row.low),
    close: asNumber(row.close),
    volume: asNumber(row.volume),
    adjClose: asNumber(row.adj_close),
    adjOpen: asNumber(row.adj_open),
    adjHigh: asNumber(row.adj_high),
    adjLow: asNumber(row.adj_low),
    adjVolume: asNumber(row.adj_volume),
    splitFactor: asNumber(row.split_factor),
    dividend: asNumber(row.dividend),
  })).sort((a, b) => a.date.localeCompare(b.date));
  const symbolSplits = splits.rows.filter((row) => row.symbol === symbol);
  const fmp = await fmpHistory(symbol);
  const fmpByDate = new Map(fmp.map((row) => [tradingDate(row.date), row]));
  const flagged = bars.filter((bar) => bar.splitFactor != null && bar.splitFactor !== 1);
  console.log(`\n${symbol} endpoint splits ${symbolSplits.length} bar flags ${flagged.length}`);
  for (const split of symbolSplits) console.log(" endpoint", tradingDate(split.date), split.stock_split, split.split_factor);
  for (const bar of flagged) console.log(" bar flag", bar.date, bar.splitFactor, "close", bar.close, "adj", bar.adjClose);
  for (const split of symbolSplits) {
    const date = tradingDate(split.date);
    const index = bars.findIndex((bar) => bar.date >= date);
    const after = bars[index];
    const before = bars[index - 1];
    const fmpBefore = before ? fmpByDate.get(before.date) : null;
    const fmpAfter = after ? fmpByDate.get(after.date) : null;
    events.push({
      symbol,
      date,
      ratio: split.stock_split,
      factor: asNumber(split.split_factor),
      beforeDate: before?.date ?? "",
      beforeClose: before?.close ?? null,
      afterDate: after?.date ?? "",
      afterClose: after?.close ?? null,
      fmpBefore: asNumber(fmpBefore?.close),
      fmpAfter: asNumber(fmpAfter?.close),
      rawJump: before && after ? before.close / after.close : null,
    });
  }
}

mkdirSync(new URL("./reports/", import.meta.url), { recursive: true });
writeFileSync(new URL("./reports/case-splits.json", import.meta.url), JSON.stringify({ splits: splits.rows, dividends: dividends.rows.map((row) => ({ symbol: row.symbol, date: tradingDate(row.date), dividend: row.dividend })), events }, null, 2));
console.log("\nEVENTS");
for (const event of events) {
  console.log(`${event.symbol} ${event.date} ${event.ratio} factor ${event.factor} before ${event.beforeDate} ${event.beforeClose} after ${event.afterDate} ${event.afterClose} jump ${event.rawJump?.toFixed(3)} fmp ${event.fmpBefore} -> ${event.fmpAfter}`);
}

const quote = await fmpQuote("AAPL");
console.log("AAPL quote price", quote?.price, "yearLow", quote?.yearLow, "yearHigh", quote?.yearHigh);
