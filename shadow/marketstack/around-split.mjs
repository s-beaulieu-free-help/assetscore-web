import { readFileSync, readdirSync } from "node:fs";
import { tradingDate, asNumber } from "./client.mjs";

const symbol = process.argv[2];
const around = process.argv[3];
const fmp = JSON.parse(readFileSync(new URL(`./cache/fmp-${symbol}.json`, import.meta.url), "utf8"));
const fmap = new Map(fmp.map((row) => [tradingDate(row.date), asNumber(row.close)]));
const bars = [];
for (const name of readdirSync(new URL("./cache/", import.meta.url))) {
  if (!name.endsWith(".json") || name.startsWith("fmp-") || name === "usage.json" || name === "latest-prices.json") continue;
  const body = JSON.parse(readFileSync(new URL(`./cache/${name}`, import.meta.url), "utf8"));
  for (const row of body.data ?? []) {
    if (row.symbol === symbol && row.close != null) bars.push({ date: tradingDate(row.date), close: asNumber(row.close) });
  }
}
bars.sort((a, b) => a.date.localeCompare(b.date));
let previous = null;
for (const bar of bars) {
  const other = fmap.get(bar.date);
  if (!other) continue;
  const ratio = bar.close / other;
  const bucket = ratio > 2 ? "high" : "match";
  if (previous && bucket !== previous.bucket) console.log("transition", previous.date, previous.ratio.toFixed(2), "->", bar.date, ratio.toFixed(2), "jump", (previous.close / bar.close).toFixed(2));
  previous = { date: bar.date, ratio, bucket, close: bar.close };
}
