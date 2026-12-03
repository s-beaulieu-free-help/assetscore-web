import { readFileSync, readdirSync } from "node:fs";
import { tradingDate, asNumber } from "./client.mjs";

function median(values) {
  const sorted = values.filter((value) => value != null && Number.isFinite(value)).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
}

const symbol = process.argv[2] ?? "NVDA";
const fmp = JSON.parse(readFileSync(new URL(`./cache/fmp-${symbol}.json`, import.meta.url), "utf8"));
const map = new Map(fmp.map((row) => [tradingDate(row.date), asNumber(row.volume)]));
const events = {
  NVDA: [{ date: "2021-07-20", factor: 4 }, { date: "2024-06-10", factor: 10 }],
  AMZN: [{ date: "2022-06-06", factor: 20 }],
  AVGO: [{ date: "2024-07-15", factor: 10 }],
  TSLA: [{ date: "2020-08-31", factor: 5 }, { date: "2022-08-25", factor: 3 }],
  CRWD: [{ date: "2026-06-29", factor: 4 }],
  AAPL: [],
}[symbol] ?? [];
const bodies = [];
for (const name of readdirSync(new URL("./cache/", import.meta.url))) {
  if (!name.endsWith(".json") || name.startsWith("fmp-") || name === "usage.json" || name === "latest-prices.json") continue;
  const body = JSON.parse(readFileSync(new URL(`./cache/${name}`, import.meta.url), "utf8"));
  if (body.data?.some?.((row) => row.symbol === symbol && row.volume != null)) bodies.push(body);
}
const bars = new Map();
for (const body of bodies) {
  for (const row of body.data ?? []) {
    if (row.symbol !== symbol || row.volume == null) continue;
    bars.set(tradingDate(row.date), { volume: asNumber(row.volume), adj: asNumber(row.adj_volume) });
  }
}
const buckets = new Map();
for (const [date, bar] of bars) {
  const other = map.get(date);
  if (!bar.volume || !other) continue;
  const factor = events.filter((event) => date < event.date).reduce((product, event) => product * event.factor, 1);
  const year = date.slice(0, 4);
  const list = buckets.get(year) ?? [];
  list.push({ raw: bar.volume / other, adjusted: (bar.volume * factor) / other, vendor: bar.adj == null ? null : bar.adj / other });
  buckets.set(year, list);
}
console.log(symbol, "days", bars.size);
for (const [year, rows] of [...buckets.entries()].sort()) {
  console.log(year, "n", rows.length, "raw", median(rows.map((row) => row.raw))?.toFixed(3), "xFactor", median(rows.map((row) => row.adjusted))?.toFixed(3), "vendor", median(rows.map((row) => row.vendor))?.toFixed(3));
}
