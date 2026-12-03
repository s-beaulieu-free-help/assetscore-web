import { readFileSync, writeFileSync } from "node:fs";
import { loadLocalEnv, marketstack } from "./client.mjs";

loadLocalEnv();
const universe = JSON.parse(readFileSync(new URL("../../src/data/top-rated.json", import.meta.url), "utf8")).universe;
const names = new Map(universe.map((row) => [row.symbol, row.name]));
const published = new Map(universe.map((row) => [row.symbol, row.momentum]));
const rows = JSON.parse(readFileSync(new URL("./reports/normalized-universe.json", import.meta.url), "utf8"));
const coverage = readFileSync(new URL("./reports/universe-coverage.csv", import.meta.url), "utf8");

function parseCsv(text) {
  const lines = text.trim().split(/\n/).slice(1);
  const out = new Map();
  for (const line of lines) {
    const cells = [];
    let current = "";
    let quoted = false;
    for (const char of line) {
      if (char === '"') quoted = !quoted;
      else if (char === "," && !quoted) {
        cells.push(current);
        current = "";
      } else current += char;
    }
    cells.push(current);
    out.set(cells[0], { date: cells[3], close: cells[4], currency: cells[5], exchange: cells[6] });
  }
  return out;
}
const latest = parseCsv(coverage);

function near(left, right, tolerance) {
  if (left == null || right == null || right === 0) return false;
  return Math.abs(left - right) <= 0.05 || Math.abs(left - right) / Math.abs(right) <= tolerance;
}

function level(rate, max, goodRate, softRate) {
  if (rate >= goodRate) return "SAFE";
  if (rate >= softRate || (max != null && max <= 0.02)) return "LIMITED";
  return "UNSUPPORTED";
}

const status = [["ticker", "company", "latest_close", "historical_close", "adjusted_ohlc", "week_high", "week_low", "momentum", "volume", "corporate_actions", "momentum_score", "fmp_bar_score", "published_momentum"]];
const exceptions = [];
for (const row of rows) {
  const name = names.get(row.symbol) ?? "";
  if (!row.splitClose) {
    status.push([row.symbol, name, "UNSUPPORTED", "UNSUPPORTED", "UNSUPPORTED", "UNSUPPORTED", "UNSUPPORTED", "UNSUPPORTED", "UNSUPPORTED", "UNSUPPORTED", "", "", published.get(row.symbol) ?? ""]);
    exceptions.push(row);
    continue;
  }
  const quote = latest.get(row.symbol);
  const latestStatus = !quote || !quote.date ? "UNSUPPORTED" : quote.date === "2026-12-02" ? "SAFE" : "LIMITED";
  const history = level(row.splitClose.rate, row.splitClose.max, 0.99, 0.9);
  const ohlc = level(row.splitOhlc.rate, row.splitOhlc.max, 0.99, 0.9);
  const high = near(row.msRange.high, row.fmpRange.high, 0.01) ? "SAFE" : near(row.msRange.high, row.fmpRange.high, 0.03) ? "LIMITED" : "UNSUPPORTED";
  const low = near(row.msRange.low, row.fmpRange.low, 0.01) ? "SAFE" : near(row.msRange.low, row.fmpRange.low, 0.03) ? "LIMITED" : "UNSUPPORTED";
  const momentumGap = row.msRange.score == null || row.fmpRange.score == null ? null : Math.abs(row.msRange.score - row.fmpRange.score);
  const momentum = momentumGap === 0 ? "SAFE" : momentumGap != null && momentumGap <= 1 ? "LIMITED" : "UNSUPPORTED";
  const volume = row.volume.rate >= 0.95 ? "SAFE" : "LIMITED";
  const material = (row.adjustments ?? []).filter((event) => event.action !== "ignored");
  const unresolved = history !== "SAFE";
  const actions = !unresolved ? "SAFE" : material.length ? "LIMITED" : "UNSUPPORTED";
  status.push([row.symbol, name, latestStatus, history, ohlc, high, low, momentum, volume, actions, row.msRange.score ?? "", row.fmpRange.score ?? "", published.get(row.symbol) ?? ""]);
  if (history !== "SAFE") exceptions.push(row);
}

function csv(table) {
  return table.map((line) => line.map((cell) => {
    const text = cell == null ? "" : String(cell);
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  }).join(",")).join("\n") + "\n";
}
writeFileSync(new URL("./reports/migration-status.csv", import.meta.url), csv(status));

const exceptionReport = [[
  "ticker", "company", "action_type", "records", "raw_match_pct", "normalized_match_pct", "max_gap_pct",
  "correctable", "alternative_source", "momentum_reproduced", "momentum_vs_published", "reason",
]];
for (const row of exceptions) {
  if (!row.splitClose) {
    exceptionReport.push([row.symbol, names.get(row.symbol) ?? "", "no V2 symbol", "", "", "", "", "no", "yes", "no", "no", row.error ?? ""]);
    continue;
  }
  const records = (row.adjustments ?? []).map((event) => `${event.publishedDate} factor ${event.factor} ${event.action}${event.effectiveDate ? " effective " + event.effectiveDate : ""}`).join("; ");
  const factors = (row.adjustments ?? []).map((event) => event.factor).filter((factor) => factor != null);
  const applied = (row.adjustments ?? []).some((event) => event.action === "apply");
  const integerUnresolved = (row.adjustments ?? []).some((event) => event.factor >= 2 && event.action !== "apply");
  let type = "price level differs without a usable split jump";
  if (!row.adjustments?.length) type = "no corporate-action record";
  else if (factors.every((factor) => factor > 0.87 && factor < 1.15)) type = "small distribution or spin-off factor left unused";
  else if (integerUnresolved) type = "recorded split has no confirming price jump";
  else if ((row.adjustments ?? []).some((event) => event.action === "ambiguous")) type = "more than one possible split date";
  else if (applied) type = "a confirmed factor was applied and a gap remains";
  const correctable = type === "a confirmed factor was applied and a gap remains" && row.splitClose.rate >= 0.9 ? "partially" : "no";
  const momentumOk = row.msRange.score === row.fmpRange.score ? "yes" : Math.abs((row.msRange.score ?? 99) - (row.fmpRange.score ?? 0)) <= 1 ? "within one point" : "no";
  const publishedGap = Math.abs((row.msRange.score ?? 0) - (published.get(row.symbol) ?? 0));
  exceptionReport.push([
    row.symbol,
    names.get(row.symbol) ?? "",
    type,
    records,
    (row.rawClose.rate * 100).toFixed(1),
    (row.splitClose.rate * 100).toFixed(1),
    (row.splitClose.max * 100).toFixed(1),
    correctable,
    correctable === "no" ? "yes, for history" : "only if the residual gap matters",
    momentumOk,
    publishedGap <= 1 ? "within one point of the published score" : `published ${published.get(row.symbol)}, normalized ${row.msRange.score}`,
    row.msRange.score === row.fmpRange.score ? "52-week range matches the current bars" : "52-week range does not match",
  ]);
}
writeFileSync(new URL("./reports/exception-companies.csv", import.meta.url), csv(exceptionReport));
console.log("exceptions", exceptionReport.length - 1);

const counts = {};
for (const line of status.slice(1)) {
  for (let index = 2; index <= 9; index += 1) {
    const key = status[0][index];
    counts[key] = counts[key] ?? {};
    counts[key][line[index]] = (counts[key][line[index]] ?? 0) + 1;
  }
}
console.log(JSON.stringify(counts, null, 2));

try {
  const found = await marketstack("/v2/tickerslist", { search: "EchoStar", limit: 20 });
  const brief = (found.data ?? []).slice(0, 8).map((row) => ({
    symbol: row.symbol ?? row.ticker ?? null,
    name: row.name ?? null,
    exchange: row.stock_exchange?.mic ?? row.exchange ?? null,
    hasEod: row.has_eod ?? null,
  }));
  console.log("echostar search", found.pagination?.total, JSON.stringify(brief));
} catch (error) {
  console.log("echostar search failed", error instanceof Error ? error.message : "error");
}
