import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { loadLocalEnv, marketstack, tradingDate, asNumber, validateBar } from "./client.mjs";

loadLocalEnv();
const universe = JSON.parse(readFileSync(new URL("../../src/data/top-rated.json", import.meta.url), "utf8")).universe;
const symbols = universe.map((row) => row.symbol);
const names = new Map(universe.map((row) => [row.symbol, row.name]));

const rows = [];
for (let start = 0; start < symbols.length; start += 100) {
  const chunk = symbols.slice(start, start + 100);
  let pageOffset = 0;
  let total = 0;
  do {
    const page = await marketstack("/v2/eod/latest", { symbols: chunk.join(","), limit: 1000, offset: pageOffset });
    total = page.pagination.total;
    rows.push(...page.data);
    pageOffset += page.pagination.count;
    console.log(`chunk ${start} offset=${pageOffset} total=${total} count=${page.pagination.count} quota=${JSON.stringify(page.quota ?? "cache")}`);
    if (page.pagination.count === 0) break;
  } while (pageOffset < total);
  await new Promise((resolve) => setTimeout(resolve, 250));
}

const grouped = new Map();
for (const row of rows) {
  const list = grouped.get(row.symbol) ?? [];
  list.push(row);
  grouped.set(row.symbol, list);
}

const report = [["ticker", "company", "status", "trading_date", "close", "currency", "exchange", "listings", "validation", "note"]];
const store = [];
let supported = 0;
for (const symbol of symbols) {
  const listings = grouped.get(symbol) ?? [];
  const valid = listings.filter(validateBar);
  if (valid.length === 0) {
    report.push([symbol, names.get(symbol) ?? "", "unsupported", "", "", "", "", listings.length, "missing", listings.length ? "response had no positive close" : "no latest end-of-day row"]);
    continue;
  }
  supported += 1;
  const chosen = valid.slice().sort((left, right) => tradingDate(right.date).localeCompare(tradingDate(left.date)))[0];
  const exchanges = [...new Set(valid.map((row) => row.exchange || row.exchange_code || ""))];
  const dates = [...new Set(valid.map((row) => tradingDate(row.date)))];
  const note = [];
  if (exchanges.length > 1) note.push(`multiple exchanges ${exchanges.join("|")}`);
  if (dates.length > 1) note.push(`multiple dates ${dates.join("|")}`);
  if (symbol.includes("-") || symbol.includes(".")) note.push("hyphenated ticker");
  report.push([
    symbol,
    names.get(symbol) ?? "",
    "supported",
    tradingDate(chosen.date),
    asNumber(chosen.close),
    chosen.price_currency ?? "",
    exchanges.join("|"),
    valid.length,
    "valid",
    note.join("; "),
  ]);
  store.push({
    provider: "marketstack",
    ticker: symbol,
    tradingDate: tradingDate(chosen.date),
    open: asNumber(chosen.open),
    high: asNumber(chosen.high),
    low: asNumber(chosen.low),
    close: asNumber(chosen.close),
    volume: asNumber(chosen.volume),
    adjClose: asNumber(chosen.adj_close),
    currency: chosen.price_currency ?? "",
    exchange: chosen.exchange ?? "",
    retrievedAt: new Date().toISOString(),
    validationStatus: "valid",
  });
}

const returned = new Set(rows.map((row) => row.symbol));
const unexpected = [...returned].filter((symbol) => !names.has(symbol));
mkdirSync(new URL("./reports/", import.meta.url), { recursive: true });
const csv = report.map((row) => row.map((cell) => {
  const text = cell == null ? "" : String(cell);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}).join(",")).join("\n") + "\n";
writeFileSync(new URL("./reports/universe-coverage.csv", import.meta.url), csv);
writeFileSync(new URL("./cache/latest-prices.json", import.meta.url), JSON.stringify(store, null, 2));
console.log(JSON.stringify({
  universe: symbols.length,
  responseRows: rows.length,
  supported,
  unsupported: symbols.length - supported,
  multiListing: report.filter((row) => Number(row[7]) > 1).length,
  unexpected,
}, null, 2));
