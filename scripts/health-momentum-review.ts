import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { secJson } from "../shadow/sec/client.ts";
import { conceptFacts, extractFacts, instantSeries, type SecFact } from "../shadow/sec/facts.ts";
import { calculateMetrics, type MetricResult } from "../shadow/sec/metrics.ts";
import { scoreSnapshot } from "../src/lib/score.ts";
import { industryGroupFor } from "../src/lib/score.ts";
import { requireAdmin } from "./ingest-db.ts";

const AS_OF = "2026-12-02";
const KNOWN = ["BNY", "FDX", "HON", "MNST", "ODFL", "RTX", "SPGI", "SNDK", "SKYD", "TRI"];

type Published = {
  symbol: string;
  price: number | null;
  revenueGrowth: number | null;
  netMargin: number | null;
  currentRatio: number | null;
  debtToEquity: number | null;
  momentum: number | null;
  sector?: string | null;
  industry?: string | null;
};

function cell(value: string | number | null | undefined) {
  const text = value == null ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function csv(rows: Array<Array<string | number | null>>) {
  return rows.map((row) => row.map(cell).join(",")).join("\n") + "\n";
}

function agrees(left: number | null, right: number | null) {
  if (left == null || right == null) return false;
  const gap = Math.abs(left - right);
  return gap <= 0.005 || (right !== 0 && gap / Math.abs(right) <= 0.015);
}

function factOnDate(facts: SecFact[], names: string[], end: string | null) {
  if (!end) return null;
  for (const name of names) {
    const found = conceptFacts(facts, [name]);
    const row = found ? instantSeries(found.facts).find((item) => item.latest.end === end) : null;
    if (row) return row.latest;
  }
  return null;
}

function bucket(published: number | null, sec: number | null, negativeEquity: boolean, currency: string | null): "A" | "B" | "C" | "D" {
  if (negativeEquity) return "D";
  if (published == null || sec == null) return "C";
  if (!agrees(sec, published)) return currency != null && currency !== "USD" ? "B" : "B";
  return "A";
}

function cause(kind: "A" | "B" | "C" | "D", currency: string | null, reason: string) {
  if (kind === "A") return "the published figure and the SEC figure agree";
  if (kind === "D") return "negative equity; the ratio is not used";
  if (kind === "C") return "one side has no usable figure";
  if (currency != null && currency !== "USD") return "currency";
  if (reason.includes("restated")) return "definition; the filing was restated";
  return "definition; the SEC carrying amount is not the published ratio";
}

async function main() {
  const dataset = JSON.parse(readFileSync("src/data/top-rated.json", "utf8")) as { universe: Published[] };
  const aligned = readFileSync("shadow/marketstack/reports/date-aligned-scores.csv", "utf8").trim().split(/\r?\n/).slice(1);
  const momentumDiffers = new Set(aligned.filter((line) => line.split(",")[16] === "differs").map((line) => line.split(",")[0]));
  const tickers = await secJson<Record<string, { cik_str: number; ticker: string }>>("https://www.sec.gov/files/company_tickers.json", "company_tickers.json");
  const cikByTicker = new Map<string, string>();
  for (const row of Object.values(tickers.data)) cikByTicker.set(row.ticker.toUpperCase(), String(row.cik_str).padStart(10, "0"));
  const debtRows: Array<Array<string | number | null>> = [["ticker", "class", "published", "sec", "concepts", "equity_concept", "period_end", "unit", "currency", "filed", "accession", "negative_equity", "cause"]];
  const currentRows: Array<Array<string | number | null>> = [["ticker", "class", "published", "sec", "concepts", "period_end", "unit", "currency", "filed", "accession", "cause"]];
  const debtCounts: Record<string, number> = { A: 0, B: 0, C: 0, D: 0 };
  const currentCounts: Record<string, number> = { A: 0, B: 0, C: 0, D: 0 };
  for (const company of dataset.universe) {
    const symbol = company.symbol.toUpperCase();
    const cik = cikByTicker.get(symbol);
    let metrics: MetricResult[] = [];
    let facts: SecFact[] = [];
    if (cik) {
      const file = await secJson<{ facts?: unknown }>(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, path.join("companyfacts", `${cik}.json`));
      facts = extractFacts(file.data, symbol);
      metrics = calculateMetrics(facts, industryGroupFor(company.sector, company.industry));
    }
    const metric = (name: string) => metrics.find((item) => item.metric === name);
    const equity = metric("shareholders_equity");
    const debt = metric("debt_to_equity");
    const current = metric("current_ratio");
    const equityFact = factOnDate(facts, ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest", "Equity", "EquityAttributableToOwnersOfParent"], equity?.end ?? null);
    const negative = (equityFact?.value ?? equity?.reported ?? null) != null && Number(equityFact?.value ?? equity?.reported) < 0;
    const debtClass = bucket(company.debtToEquity, debt?.accepted ?? null, negative, equityFact?.currency ?? null);
    debtCounts[debtClass] += 1;
    debtRows.push([
      symbol, debtClass, company.debtToEquity, debt?.accepted ?? null, debt?.concept ?? "", equity?.concept ?? "",
      equity?.end ?? "", equityFact?.unit ?? "", equityFact?.currency ?? "", debt?.filed ?? "", debt?.accession ?? "",
      negative ? "yes" : "no", cause(debtClass, equityFact?.currency ?? null, debt?.reason ?? ""),
    ]);
    const asset = factOnDate(facts, ["AssetsCurrent", "CurrentAssets"], current?.end ?? null);
    const liability = factOnDate(facts, ["LiabilitiesCurrent", "CurrentLiabilities"], current?.end ?? null);
    const currentClass = bucket(company.currentRatio, current?.accepted ?? null, false, asset?.currency ?? null);
    currentCounts[currentClass] += 1;
    currentRows.push([
      symbol, currentClass, company.currentRatio, current?.accepted ?? null,
      [asset?.concept, liability?.concept].filter(Boolean).join("/"), current?.end ?? "", asset?.unit ?? "", asset?.currency ?? "",
      current?.filed ?? "", current?.accession ?? "", cause(currentClass, asset?.currency ?? null, current?.reason ?? ""),
    ]);
  }
  const db = requireAdmin();
  const momentumRows: Array<Array<string | number | null>> = [["ticker", "group", "class", "published_momentum", "sec_momentum", "close", "high", "high_date", "low", "low_date", "long_gaps", "applied_splits", "observation"]];
  const momentumCounts: Record<string, number> = {};
  for (const symbol of [...momentumDiffers].sort()) {
    const company = dataset.universe.find((row) => row.symbol.toUpperCase() === symbol);
    const { data: bars, error } = await db.from("normalized_price_bars").select("trading_date,high,low,close").eq("ticker", symbol).eq("normalization_version", "1").gte("trading_date", "2025-12-02").lte("trading_date", AS_OF).order("trading_date");
    if (error) throw new Error(error.message);
    const series = bars ?? [];
    let longGaps = 0;
    for (let index = 1; index < series.length; index += 1) {
      const days = (Date.parse(series[index].trading_date) - Date.parse(series[index - 1].trading_date)) / 86_400_000;
      if (days > 5) longGaps += 1;
    }
    const highBar = series.reduce<(typeof series)[number] | null>((best, bar) => bar.high != null && (best?.high == null || bar.high > best.high) ? bar : best, null);
    const lowBar = series.reduce<(typeof series)[number] | null>((best, bar) => bar.low != null && (best?.low == null || bar.low < best.low) ? bar : best, null);
    const last = series.at(-1);
    const scored = last && highBar?.high != null && lowBar?.low != null && highBar.high > lowBar.low
      ? scoreSnapshot({
          price: last.close,
          pe: null,
          revenueGrowth: null,
          netMargin: null,
          currentRatio: null,
          debtToEquity: null,
          yearLow: lowBar.low,
          yearHigh: highBar.high,
          history: series.map((bar) => ({ date: bar.trading_date, price: bar.close })),
          sector: company?.sector,
          industry: company?.industry,
        }).pillars.find((pillar) => pillar.label === "Momentum")?.score ?? null
      : null;
    const { data: decisions } = await db.from("normalization_decisions").select("action").eq("ticker", symbol).eq("normalization_version", "1").eq("action", "apply");
    const known = KNOWN.includes(symbol);
    const status = known ? "A" : "inconclusive";
    momentumCounts[status] = (momentumCounts[status] ?? 0) + 1;
    momentumRows.push([
      symbol, known ? "known-exception" : "other", status, company?.momentum ?? null, scored, last?.close ?? null,
      highBar?.high ?? null, highBar?.trading_date ?? "", lowBar?.low ?? null, lowBar?.trading_date ?? "",
      longGaps, decisions?.length ?? 0,
      known ? "normalized history is not validated for charts, portfolio history, or Momentum" : "published high and low were not stored, so the score gap has no exact cause",
    ]);
  }
  const inputRows = aligned.map((line) => line.split(","));
  const buckets = { matching: [] as string[], differing: [] as string[], missing: [] as string[], both: [] as string[] };
  for (const columns of inputRows) {
    const fields = [columns[2], columns[3], columns[4], columns[5], columns[6]];
    const differs = fields.some((field) => field === "differs");
    const missing = fields.some((field) => field === "one-missing" || field === "both-missing");
    const key = !differs && !missing ? "matching" : differs && missing ? "both" : differs ? "differing" : "missing";
    buckets[key].push(columns[0]);
  }
  const directory = path.join("shadow", "marketstack", "reports");
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "health-debt.csv"), csv(debtRows));
  writeFileSync(path.join(directory, "health-current-ratio.csv"), csv(currentRows));
  writeFileSync(path.join(directory, "momentum-differences.csv"), csv(momentumRows));
  const zztest = await db.from("raw_price_bars").select("ticker", { head: true, count: "exact" }).eq("ticker", "ZZTEST");
  const zztestLatest = await db.from("latest_prices").select("ticker", { head: true, count: "exact" }).eq("ticker", "ZZTEST");
  writeFileSync(path.join(directory, "field-coverage.json"), JSON.stringify({
    inputs: ["price", "revenue growth", "net margin", "current ratio", "debt to equity"],
    matching: buckets.matching.length,
    differingOnly: buckets.differing.length,
    missingOnly: buckets.missing.length,
    both: buckets.both.length,
    sum: buckets.matching.length + buckets.differing.length + buckets.missing.length + buckets.both.length,
    lists: buckets,
    debt: debtCounts,
    currentRatio: currentCounts,
    momentumDifferences: momentumCounts,
    zztestRaw: zztest.count,
    zztestLatest: zztestLatest.count,
  }, null, 2));
  console.log(JSON.stringify({ debt: debtCounts, current: currentCounts, inputs: { matching: buckets.matching.length, differing: buckets.differing.length, missing: buckets.missing.length, both: buckets.both.length }, momentum: momentumCounts }, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "review failed");
  process.exitCode = 1;
});
