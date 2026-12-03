import { readFileSync, writeFileSync } from "node:fs";
import { loadLocalEnv, marketstack, tradingDate, asNumber, validateBar } from "./client.mjs";

const SAMPLE = ["AAPL", "NVDA", "MSFT", "AMZN", "GOOGL", "TSLA", "META", "JPM", "COST", "WMT", "BRK-B", "AMD", "MU", "AVGO", "PLTR", "CRWD", "V", "JNJ", "CVX", "KO"];
loadLocalEnv();

function yearsAgo(years) {
  const date = new Date();
  date.setUTCFullYear(date.getUTCFullYear() - years);
  return date.toISOString().slice(0, 10);
}

async function bars(symbol) {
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
    if (page.pagination.count === 0) break;
  } while (offset < total);
  return rows;
}

async function fmpBars(symbol) {
  const url = new URL("https://financialmodelingprep.com/stable/historical-price-eod/full");
  url.searchParams.set("symbol", symbol);
  url.searchParams.set("from", yearsAgo(10));
  url.searchParams.set("to", new Date().toISOString().slice(0, 10));
  const response = await fetch(url, { headers: { apikey: process.env.FMP_API_KEY ?? "" }, signal: AbortSignal.timeout(20_000) });
  const body = await response.json();
  return Array.isArray(body) ? body : [];
}

const lines = ["ticker,common_dates,raw_close_within_1_cent,raw_close_over_0_5_pct,max_raw_close_pct,adj_close_within_1_cent,adj_close_over_0_5_pct,max_adj_close_pct,median_volume_pct,p95_volume_pct,max_volume_pct,marketstack_only_dates,fmp_only_dates,split_dates"];
for (const symbol of SAMPLE) {
  const ms = await bars(symbol);
  const fmp = await fmpBars(symbol);
  const msMap = new Map(ms.map((row) => [tradingDate(row.date), row]));
  const fmpMap = new Map(fmp.map((row) => [tradingDate(row.date), row]));
  const common = [...msMap.keys()].filter((date) => fmpMap.has(date));
  const closePcts = [];
  const adjPcts = [];
  const volumePcts = [];
  let withinCent = 0;
  let adjWithinCent = 0;
  for (const date of common) {
    const left = asNumber(msMap.get(date).close);
    const adjusted = asNumber(msMap.get(date).adj_close);
    const right = asNumber(fmpMap.get(date).close);
    const leftVolume = asNumber(msMap.get(date).volume);
    const rightVolume = asNumber(fmpMap.get(date).volume);
    if (left && right) {
      const pct = Math.abs(left - right) / right * 100;
      closePcts.push(pct);
      if (Math.abs(left - right) <= 0.01) withinCent += 1;
    }
    if (adjusted && right) {
      const pct = Math.abs(adjusted - right) / right * 100;
      adjPcts.push(pct);
      if (Math.abs(adjusted - right) <= 0.01) adjWithinCent += 1;
    }
    if (leftVolume && rightVolume) volumePcts.push(Math.abs(leftVolume - rightVolume) / rightVolume * 100);
  }
  closePcts.sort((a, b) => a - b);
  adjPcts.sort((a, b) => a - b);
  volumePcts.sort((a, b) => a - b);
  const median = volumePcts.length ? volumePcts[Math.floor(volumePcts.length / 2)] : null;
  const p95 = volumePcts.length ? volumePcts[Math.floor(volumePcts.length * 0.95)] : null;
  const splits = ms.filter((row) => asNumber(row.split_factor) != null && asNumber(row.split_factor) !== 1).map((row) => `${tradingDate(row.date)}:${row.split_factor}`);
  lines.push([
    symbol,
    common.length,
    withinCent,
    closePcts.filter((pct) => pct > 0.5).length,
    closePcts.at(-1)?.toFixed(3) ?? "",
    adjWithinCent,
    adjPcts.filter((pct) => pct > 0.5).length,
    adjPcts.at(-1)?.toFixed(3) ?? "",
    median?.toFixed(2) ?? "",
    p95?.toFixed(2) ?? "",
    volumePcts.at(-1)?.toFixed(2) ?? "",
    [...msMap.keys()].filter((date) => !fmpMap.has(date)).length,
    [...fmpMap.keys()].filter((date) => !msMap.has(date)).length,
    splits.join(" "),
  ].join(","));
  console.log(lines.at(-1));
}
writeFileSync(new URL("./reports/sample-history-consistency.csv", import.meta.url), lines.join("\n") + "\n");
