import { mkdirSync, writeFileSync } from "node:fs";
import { loadLocalEnv, marketstack, tradingDate, asNumber, validateBar, redact } from "./client.mjs";

const SAMPLE = ["AAPL", "NVDA", "MSFT", "AMZN", "GOOGL", "TSLA", "META", "JPM", "COST", "WMT", "BRK-B", "AMD", "MU", "AVGO", "PLTR", "CRWD", "V", "JNJ", "CVX", "KO"];

loadLocalEnv();
console.log(`marketstack key length ${process.env.MARKETSTACK_API_KEY?.trim().length ?? 0}`);

function yearsAgo(years) {
  const date = new Date();
  date.setUTCFullYear(date.getUTCFullYear() - years);
  return date.toISOString().slice(0, 10);
}

async function pages(path, params) {
  const rows = [];
  let offset = 0;
  let total = null;
  let host = null;
  do {
    const page = await marketstack(path, { ...params, offset, limit: params.limit ?? 1000 });
    host = page.host ?? host;
    total = page.pagination.total;
    rows.push(...page.data);
    offset += page.pagination.count;
    if (page.pagination.count === 0) break;
  } while (offset < total && offset < 5000);
  return { rows, total, host };
}

function csv(rows) {
  return rows.map((row) => row.map((cell) => {
    const text = cell == null ? "" : String(cell);
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  }).join(",")).join("\n") + "\n";
}

async function fmpBars(symbol, from) {
  const url = new URL("https://financialmodelingprep.com/stable/historical-price-eod/full");
  url.searchParams.set("symbol", symbol);
  url.searchParams.set("from", from);
  url.searchParams.set("to", new Date().toISOString().slice(0, 10));
  const response = await fetch(url, { headers: { apikey: process.env.FMP_API_KEY ?? "" }, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) return { status: response.status, rows: [] };
  const body = await response.json();
  const rows = Array.isArray(body) ? body : body?.historical ?? [];
  return { status: response.status, rows: Array.isArray(rows) ? rows : [] };
}

function explain(ms, fmp) {
  const closeGap = Math.abs(ms.close - fmp.close) / fmp.close;
  const adjGap = ms.adjClose != null ? Math.abs(ms.adjClose - fmp.close) / fmp.close : null;
  const notes = [];
  if (ms.exchange) notes.push(`Marketstack exchange ${ms.exchange}`);
  if (ms.currency) notes.push(`currency ${ms.currency}`);
  if (ms.splitFactor != null && ms.splitFactor !== 1) notes.push(`split factor ${ms.splitFactor} on this bar`);
  if (ms.dividend) notes.push(`dividend ${ms.dividend} on this bar`);
  if (closeGap > 0.005 && adjGap != null && adjGap < closeGap) notes.push("adjusted close is closer to the FMP close than the raw close");
  if (closeGap > 0.005 && adjGap != null && adjGap > closeGap) notes.push("raw close is closer to the FMP close than the adjusted close");
  const ratio = fmp.close / ms.close;
  if (closeGap > 0.2 && [2, 3, 4, 5, 10, 20].some((factor) => Math.abs(ratio - factor) / factor < 0.03 || Math.abs(ratio - 1 / factor) / (1 / factor) < 0.03)) {
    notes.push("the ratio is near a common split multiple");
  }
  if (!notes.length && closeGap <= 0.005) notes.push("closes agree on this date");
  if (!notes.length) notes.push("closes differ on the same date; neither source is treated as correct");
  return notes.join("; ");
}

const latest = await pages("/v2/eod/latest", { symbols: SAMPLE.join(","), limit: 1000 });
const validLatest = latest.rows.filter(validateBar);
const bySymbol = new Map();
for (const row of validLatest) {
  const list = bySymbol.get(row.symbol) ?? [];
  list.push(row);
  bySymbol.set(row.symbol, list);
}
console.log(`latest host=${latest.host} total=${latest.total} valid=${validLatest.length} symbols=${bySymbol.size}`);
if (validLatest[0]) console.log(`fields=${Object.keys(validLatest[0]).sort().join(",")}`);

const from = yearsAgo(10);
const history = new Map();
const coverage = [];
for (const symbol of SAMPLE) {
  const result = await pages("/v2/eod", { symbols: symbol, date_from: from, date_to: new Date().toISOString().slice(0, 10), sort: "ASC", limit: 1000 });
  const bars = result.rows.filter(validateBar).map((row) => ({
    date: tradingDate(row.date),
    open: asNumber(row.open),
    high: asNumber(row.high),
    low: asNumber(row.low),
    close: asNumber(row.close),
    volume: asNumber(row.volume),
    adjClose: asNumber(row.adj_close),
    splitFactor: asNumber(row.split_factor),
    dividend: asNumber(row.dividend),
    exchange: row.exchange ?? row.exchange_code ?? "",
    currency: row.price_currency ?? "",
  }));
  history.set(symbol, bars);
  const dates = bars.map((bar) => bar.date).sort();
  const windows = [1, 3, 5, 10].map((years) => {
    const start = yearsAgo(years);
    const count = dates.filter((date) => date >= start).length;
    return `${years}y:${count}`;
  });
  const adjusted = bars.filter((bar) => bar.adjClose != null && bar.close != null && Math.abs(bar.adjClose - bar.close) / bar.close > 0.001).length;
  const splits = bars.filter((bar) => bar.splitFactor != null && bar.splitFactor !== 1).length;
  coverage.push([symbol, dates[0] ?? "", dates.at(-1) ?? "", dates.length, result.total, windows.join(" "), adjusted, splits, bars.at(-1)?.exchange ?? "", bars.at(-1)?.currency ?? ""]);
  console.log(`${symbol} bars=${dates.length} total=${result.total} ${windows.join(" ")}`);
}

const report = [[
  "ticker", "trading_date", "marketstack_close", "fmp_close", "abs_diff", "pct_diff",
  "marketstack_open", "fmp_open", "marketstack_high", "fmp_high", "marketstack_low", "fmp_low",
  "marketstack_volume", "fmp_volume", "marketstack_adj_close", "fmp_adj_close",
  "exchange", "currency", "availability", "explanation",
]];
for (const symbol of SAMPLE) {
  const bars = history.get(symbol) ?? [];
  let fmp;
  try {
    fmp = await fmpBars(symbol, from);
  } catch (error) {
    console.log(`fmp ${symbol} ${redact(error instanceof Error ? error.message : "failed")}`);
    fmp = { status: 0, rows: [] };
  }
  const fmpByDate = new Map();
  for (const row of fmp.rows) {
    const date = tradingDate(row.date);
    if (!date || asNumber(row.close ?? row.price) == null) continue;
    fmpByDate.set(date, row);
  }
  const common = bars.filter((bar) => fmpByDate.has(bar.date)).sort((a, b) => b.date.localeCompare(a.date));
  const bar = common[0];
  if (!bar) {
    report.push([symbol, "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", `marketstack ${bars.length}; fmp ${fmp.rows.length}`, "no common trading date"]);
    continue;
  }
  const other = fmpByDate.get(bar.date);
  const fmpClose = asNumber(other.close ?? other.price);
  const ms = { ...bar, close: bar.close, adjClose: bar.adjClose };
  const diff = fmpClose == null ? null : ms.close - fmpClose;
  const pct = fmpClose ? (diff / fmpClose) * 100 : null;
  report.push([
    symbol, bar.date, ms.close, fmpClose, diff?.toFixed(4), pct?.toFixed(3),
    bar.open, asNumber(other.open), bar.high, asNumber(other.high), bar.low, asNumber(other.low),
    bar.volume, asNumber(other.volume), bar.adjClose, asNumber(other.adjClose ?? other.adjustedClose),
    bar.exchange, bar.currency, `common dates ${common.length}; marketstack ${bars.length}; fmp ${fmp.rows.length}`,
    explain(ms, { close: fmpClose }),
  ]);
}

mkdirSync(new URL("./reports/", import.meta.url), { recursive: true });
writeFileSync(new URL("./reports/sample-comparison.csv", import.meta.url), csv(report));
writeFileSync(new URL("./reports/sample-history.csv", import.meta.url), csv([
  ["ticker", "earliest", "latest", "bars", "api_total", "windows", "bars_where_adj_differs", "bars_with_split_factor", "exchange", "currency"],
  ...coverage,
]));
console.log("sample reports written");
