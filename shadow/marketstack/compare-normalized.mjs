import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { loadLocalEnv, marketstack, tradingDate, asNumber, validateBar } from "./client.mjs";

loadLocalEnv();
const TODAY = new Date().toISOString().slice(0, 10);
const FROM = "2016-12-01";

export function planAdjustments(bars, events) {
  const applied = [];
  const jumps = [];
  const usedDates = new Set();
  for (let cursor = 1; cursor < bars.length; cursor += 1) {
    jumps.push({ date: bars[cursor].date, jump: bars[cursor - 1].close / bars[cursor].close, index: cursor });
  }
  for (const event of [...events].sort((a, b) => a.date.localeCompare(b.date))) {
    const factor = asNumber(event.split_factor ?? event.factor);
    const publishedDate = tradingDate(event.date);
    if (factor == null || factor === 1 || (factor < 1.15 && factor > 0.87)) {
      applied.push({ symbol: event.symbol, publishedDate, factor, effectiveDate: "", observedJump: null, action: "ignored" });
      continue;
    }
    const nearIndex = bars.findIndex((bar) => bar.date >= publishedDate);
    const window = jumps.filter((item) => nearIndex !== -1 && item.index <= nearIndex && item.index >= nearIndex - 8);
    const tolerance = factor >= 2 || factor <= 0.5 ? [0.85, 1.15] : [0.97, 1.03];
    const fit = (pool) => pool.filter((item) => {
      const ratio = item.jump / factor;
      return ratio >= tolerance[0] && ratio <= tolerance[1];
    });
    const nearby = fit(window);
    let chosen = nearby.length === 1 ? nearby[0] : null;
    let action = chosen ? "apply" : "already-reflected";
    if (!chosen && (factor >= 2 || factor <= 0.5)) {
      const unused = fit(jumps).filter((item) => !usedDates.has(item.date) && Math.abs(Date.parse(item.date) - Date.parse(publishedDate)) <= 400 * 86400000);
      if (unused.length === 1) {
        chosen = unused[0];
        action = "apply";
      } else if (unused.length > 1) action = "ambiguous";
    }
    if (chosen) usedDates.add(chosen.date);
    applied.push({ symbol: event.symbol, publishedDate, factor, effectiveDate: chosen?.date ?? "", observedJump: chosen?.jump ?? null, action });
  }
  return applied;
}

export function splitFactorOn(date, adjustments) {
  return adjustments
    .filter((event) => event.action === "apply" && date < event.effectiveDate)
    .reduce((product, event) => product * event.factor, 1);
}

export function normalizeBar(bar, adjustments) {
  const factor = splitFactorOn(bar.date, adjustments);
  return {
    date: bar.date,
    rawClose: bar.close,
    open: bar.open == null ? null : bar.open / factor,
    high: bar.high == null ? null : bar.high / factor,
    low: bar.low == null ? null : bar.low / factor,
    close: bar.close / factor,
    volume: bar.volume == null ? null : bar.volume * factor,
    adjVolume: bar.adjVolume,
    adjClose: bar.adjClose,
    factor,
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pages(path, params) {
  const rows = [];
  let offset = 0;
  let total = 0;
  do {
    const page = await marketstack(path, { ...params, limit: 1000, offset });
    if (!page.fromCache) await delay(220);
    total = page.pagination.total;
    rows.push(...page.data);
    offset += page.pagination.count;
    if (!page.pagination.count) break;
  } while (offset < total && offset < 20000);
  return rows;
}

function toBars(rows) {
  const seen = new Set();
  let duplicates = 0;
  const bars = [];
  for (const row of rows.filter(validateBar)) {
    const date = tradingDate(row.date);
    if (seen.has(date)) {
      duplicates += 1;
      continue;
    }
    seen.add(date);
    bars.push({
      date,
      open: asNumber(row.open),
      high: asNumber(row.high),
      low: asNumber(row.low),
      close: asNumber(row.close),
      volume: asNumber(row.volume),
      adjClose: asNumber(row.adj_close),
      adjVolume: asNumber(row.adj_volume),
    });
  }
  bars.sort((a, b) => a.date.localeCompare(b.date));
  return { bars, duplicates };
}

async function fmpHistory(symbol, attempt = 0) {
  const file = new URL(`./cache/fmp-${symbol.replace(/[^A-Z0-9.-]/g, "")}.json`, import.meta.url);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const url = new URL("https://financialmodelingprep.com/stable/historical-price-eod/full");
  url.searchParams.set("symbol", symbol);
  url.searchParams.set("from", FROM);
  url.searchParams.set("to", TODAY);
  const response = await fetch(url, { headers: { apikey: process.env.FMP_API_KEY ?? "" }, signal: AbortSignal.timeout(25_000) });
  if (response.status === 429 && attempt < 4) {
    await delay(3000 * (attempt + 1));
    return fmpHistory(symbol, attempt + 1);
  }
  const body = await response.json();
  const rows = Array.isArray(body) ? body : [];
  mkdirSync(new URL("./cache/", import.meta.url), { recursive: true });
  writeFileSync(file, JSON.stringify(rows));
  await delay(60);
  return rows;
}

function pct(left, right) {
  if (left == null || right == null || right === 0) return null;
  return Math.abs(left - right) / Math.abs(right);
}

function agrees(values, tolerance = 0.005) {
  const usable = values.filter((value) => value != null);
  if (!usable.length) return { rate: 0, count: 0, max: null };
  const hits = usable.filter((value) => value <= tolerance).length;
  return { rate: hits / usable.length, count: usable.length, max: Math.max(...usable) };
}

function momentum(price, low, high) {
  if (price == null || low == null || high == null || !(high > low)) return null;
  const position = Math.min(1, Math.max(0, (price - low) / (high - high + high - low)));
  return Math.round(Math.min(100, Math.max(0, position * 100)));
}

function rangeScore(bars, priceOf) {
  if (!bars.length) return { score: null, low: null, high: null, price: null };
  const last = bars[bars.length - 1].date;
  const start = new Date(`${last}T00:00:00Z`);
  start.setUTCFullYear(start.getUTCFullYear() - 1);
  const startText = start.toISOString().slice(0, 10);
  const window = bars.filter((bar) => bar.date >= startText);
  const high = Math.max(...window.map((bar) => bar.high).filter((value) => value != null));
  const low = Math.min(...window.map((bar) => bar.low).filter((value) => value != null));
  const price = priceOf(window[window.length - 1]);
  return { score: momentum(price, low, high), low, high, price };
}

function momentumFixed(price, low, high) {
  if (price == null || low == null || high == null || !(high > low)) return null;
  const position = Math.min(1, Math.max(0, (price - low) / (high - low)));
  return Math.round(Math.min(100, Math.max(0, position * 100)));
}

export async function compareSymbol(symbol, events) {
  const rawRows = await pages("/v2/eod", { symbols: symbol, date_from: FROM, date_to: TODAY, sort: "ASC" });
  const { bars, duplicates } = toBars(rawRows);
  const adjustments = planAdjustments(bars, events.filter((event) => event.symbol === symbol));
  const normalized = bars.map((bar) => normalizeBar(bar, adjustments));
  const fmpRows = await fmpHistory(symbol);
  const fmp = new Map();
  for (const row of fmpRows) {
    const date = tradingDate(row.date);
    if (!date || asNumber(row.close) == null) continue;
    fmp.set(date, {
      open: asNumber(row.open),
      high: asNumber(row.high),
      low: asNumber(row.low),
      close: asNumber(row.close),
      volume: asNumber(row.volume),
    });
  }
  const common = normalized.filter((bar) => fmp.has(bar.date));
  const rawClose = agrees(common.map((bar) => pct(bar.rawClose, fmp.get(bar.date).close)));
  const splitClose = agrees(common.map((bar) => pct(bar.close, fmp.get(bar.date).close)));
  const splitOhlc = agrees(common.flatMap((bar) => {
    const other = fmp.get(bar.date);
    return [pct(bar.open, other.open), pct(bar.high, other.high), pct(bar.low, other.low), pct(bar.close, other.close)];
  }));
  const dividendClose = agrees(common.map((bar) => pct(bar.adjClose, fmp.get(bar.date).close)));
  const volume = agrees(common.map((bar) => pct(bar.volume, fmp.get(bar.date).volume)), 0.05);
  const vendorVolume = agrees(common.map((bar) => pct(bar.adjVolume, fmp.get(bar.date).volume)), 0.05);
  const fmpBars = [...fmp.entries()].map(([date, row]) => ({ date, ...row })).sort((a, b) => a.date.localeCompare(b.date));
  const msRange = rangeFrom(normalized);
  const fmpRange = rangeFrom(fmpBars);
  let gapDays = 0;
  for (let index = 1; index < bars.length; index += 1) {
    const span = (Date.parse(bars[index].date) - Date.parse(bars[index - 1].date)) / 86400000;
    if (span > 5) gapDays += 1;
  }
  return {
    symbol,
    bars: bars.length,
    common: common.length,
    earliest: bars[0]?.date ?? "",
    latest: bars.at(-1)?.date ?? "",
    fmpEarliest: fmpBars[0]?.date ?? "",
    fmpLatest: fmpBars.at(-1)?.date ?? "",
    duplicates,
    gapsOver5Days: gapDays,
    adjustments,
    rawClose,
    splitClose,
    splitOhlc,
    dividendClose,
    volume,
    vendorVolume,
    msRange,
    fmpRange,
  };
}

function rangeFrom(bars) {
  if (!bars.length) return { score: null, low: null, high: null, price: null };
  const last = bars[bars.length - 1].date;
  const start = new Date(`${last}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - 365);
  const startText = start.toISOString().slice(0, 10);
  const window = bars.filter((bar) => bar.date >= startText);
  const highs = window.map((bar) => bar.high).filter((value) => value != null);
  const lows = window.map((bar) => bar.low).filter((value) => value != null);
  const price = window.at(-1)?.close ?? null;
  const high = highs.length ? Math.max(...highs) : null;
  const low = lows.length ? Math.min(...lows) : null;
  return { score: momentumFixed(price, low, high), low, high, price };
}

const mode = process.argv[2] ?? "sample";
const universe = JSON.parse(readFileSync(new URL("../../src/data/top-rated.json", import.meta.url), "utf8")).universe;
const sample = ["AMZN", "NVDA", "AAPL", "CRWD", "AVGO", "TSLA"];
const symbols = mode === "universe" ? universe.map((row) => row.symbol) : sample;
const published = new Map(universe.map((row) => [row.symbol, row.momentum]));

const splitRows = [];
for (let start = 0; start < symbols.length; start += 100) {
  const chunk = symbols.slice(start, start + 100);
  splitRows.push(...await pages("/v2/splits", { symbols: chunk.join(","), date_from: FROM, sort: "ASC" }));
}

const results = [];
for (const symbol of symbols) {
  try {
    const result = await compareSymbol(symbol, splitRows);
    results.push(result);
    writeFileSync(new URL("./reports/normalized-universe-partial.json", import.meta.url), JSON.stringify(results));
    const scoreMatch = result.msRange.score != null && result.msRange.score === published.get(symbol);
    console.log(`${symbol} raw ${(result.rawClose.rate * 100).toFixed(1)} split ${(result.splitClose.rate * 100).toFixed(1)} ohlc ${(result.splitOhlc.rate * 100).toFixed(1)} div ${(result.dividendClose.rate * 100).toFixed(1)} vol ${(result.volume.rate * 100).toFixed(1)} adjvol ${(result.vendorVolume.rate * 100).toFixed(1)} momentum ${result.msRange.score}/${result.fmpRange.score}/${published.get(symbol)}`);
  } catch (error) {
    console.log(`${symbol} FAILED ${error instanceof Error ? error.message : "error"}`);
    results.push({ symbol, error: error instanceof Error ? error.message : "error" });
  }
}

mkdirSync(new URL("./reports/", import.meta.url), { recursive: true });
writeFileSync(new URL(`./reports/normalized-${mode}.json`, import.meta.url), JSON.stringify(results, null, 2));
const ok = results.filter((row) => row.splitClose);
const count = (pick) => ok.filter(pick).length;
console.log(JSON.stringify({
  tested: results.length,
  failed: results.length - ok.length,
  tenYear: count((row) => row.earliest <= "2016-12-20" && row.common >= 2400),
  splitClose: count((row) => row.splitClose.rate >= 0.99),
  splitOhlc: count((row) => row.splitOhlc.rate >= 0.99),
  rawClose: count((row) => row.rawClose.rate >= 0.99),
  dividendClose: count((row) => row.dividendClose.rate >= 0.99),
  splitVolume: count((row) => row.volume.rate >= 0.95),
  vendorVolume: count((row) => row.vendorVolume.rate >= 0.95),
  rangeMatchesFmp: count((row) => row.msRange.score === row.fmpRange.score),
  rangeMatchesPublished: count((row) => row.msRange.score === published.get(row.symbol)),
}, null, 2));
