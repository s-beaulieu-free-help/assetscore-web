/**
 * Targeted X5.35 revenue-metric backfill.
 * Default is dry-run. Production writes stay closed.
 * Recomputes MRNA, DD, and CPT from SEC companyfacts. Does not call Marketstack.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { secJson } from "../shadow/sec/client.ts";
import { annualSeriesInOneCurrency, conceptFacts, discreteQuarters, extractFacts } from "../shadow/sec/facts.ts";
import { calculateMetrics } from "../shadow/sec/metrics.ts";
import { industryGroupFor } from "../src/lib/score.ts";
import { SEC_TICKER_CONCEPTS } from "../src/lib/sec-ticker-ingest.ts";
import { collapseDuplicateSubmittedKeys, partitionInvalidFiledCandidates, secFactKey, type SecIngestRow } from "../src/lib/sec-ingest-accounting.ts";
import {
  X535_CIK,
  X535_COVERAGE_TICKERS,
  X535_METRIC_TICKERS,
  assertX535WritesClosed,
} from "../src/lib/x5-35-release.ts";
import { productionReader, readTickerFacts } from "./x535-production-read.ts";
import { readFileSync } from "node:fs";

const CHECKPOINT = path.join(process.cwd(), "shadow", "sec", "cache", "x535-revenue-backfill.json");
const REPORT = path.join(process.cwd(), "shadow", "sec", "cache", "x535-revenue-backfill-report.json");
const CASH_FLOW = "NetCashProvidedByUsedInOperatingActivities";

function factRow(ticker: string, fact: ReturnType<typeof extractFacts>[number], method: string, retrievedAt: string): SecIngestRow {
  return {
    ticker,
    concept: fact.concept,
    period_end: fact.end,
    value: fact.value,
    unit: fact.unit,
    form: fact.form,
    accession: fact.accession,
    filed: fact.filed || null,
    method,
    retrieved_at: retrievedAt,
    validation_status: "valid",
    limitation: null,
  };
}

function metricRow(ticker: string, metric: ReturnType<typeof calculateMetrics>[number], retrievedAt: string): SecIngestRow | null {
  if (!metric.end) return null;
  return {
    ticker,
    concept: `metric:${metric.metric}`,
    period_end: metric.end,
    value: metric.accepted,
    unit: metric.unit,
    form: metric.form,
    accession: metric.accession,
    filed: metric.filed || null,
    method: metric.method,
    retrieved_at: retrievedAt,
    validation_status: metric.reliable && metric.accepted != null ? "valid" : "unsupported",
    limitation: metric.reason || null,
  };
}

function rawCandidates(ticker: string, factsTree: unknown, retrievedAt: string): SecIngestRow[] {
  const extracted = extractFacts(factsTree as Parameters<typeof extractFacts>[0], ticker);
  const rows: SecIngestRow[] = [];
  for (const name of SEC_TICKER_CONCEPTS) {
    const found = conceptFacts(extracted, [name]);
    if (!found) continue;
    for (const period of annualSeriesInOneCurrency(found.facts)) {
      rows.push(factRow(ticker, period.latest, "annual_fact", retrievedAt));
    }
    for (const quarter of discreteQuarters(found.facts)) {
      rows.push(factRow(ticker, quarter.fact, quarter.method, retrievedAt));
    }
  }
  return partitionInvalidFiledCandidates(collapseDuplicateSubmittedKeys(rows.filter((row) => row.value != null && Number.isFinite(Number(row.value))))).sendable;
}

function samePayload(stored: SecIngestRow | undefined, planned: SecIngestRow) {
  if (!stored) return false;
  return (
    Number(stored.value) === Number(planned.value) &&
    String(stored.validation_status ?? "") === String(planned.validation_status ?? "") &&
    String(stored.filed ?? "").slice(0, 10) === String(planned.filed ?? "").slice(0, 10) &&
    String(stored.accession ?? "") === String(planned.accession ?? "")
  );
}

async function main() {
  assertX535WritesClosed(process.argv, "X5.35 revenue backfill writes");
  const refresh = !process.argv.includes("--use-cache");
  if (refresh) process.env.SEC_REFRESH = "1";
  const { db } = productionReader();
  const dataset = JSON.parse(readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8")) as {
    universe: Array<{ symbol: string; sector?: string | null; industry?: string | null }>;
  };
  const retrievedAt = new Date().toISOString();
  let secRequests = 0;
  const report = [];
  for (const ticker of X535_METRIC_TICKERS) {
    const company = dataset.universe.find((row) => row.symbol === ticker);
    const group = industryGroupFor(company?.sector, company?.industry);
    const cik = X535_CIK[ticker];
    const factsFile = await secJson<{ facts?: unknown }>(
      `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`,
      path.join("companyfacts", `${cik}.json`),
    );
    if (!factsFile.fromCache) secRequests += 1;
    const extracted = extractFacts(factsFile.data, ticker);
    const stored = await readTickerFacts(db, ticker);
    const storedByKey = new Map(stored.map((row) => [secFactKey(row), row]));
    const plannedMetrics = calculateMetrics(extracted, group)
      .map((metric) => metricRow(ticker, metric, retrievedAt))
      .filter((row): row is SecIngestRow => row != null);
    const metricChanges = plannedMetrics
      .map((row) => {
        const existing = storedByKey.get(secFactKey(row));
        const needsWrite = !samePayload(existing, row);
        return {
          concept: row.concept,
          period_end: row.period_end,
          method: row.method,
          stored: existing ? existing.value ?? null : null,
          storedStatus: existing?.validation_status ?? null,
          corrected: row.value ?? null,
          correctedStatus: row.validation_status ?? null,
          accession: row.accession ?? null,
          filed: row.filed ?? null,
          needsWrite,
          outcome: !existing ? "insert" : needsWrite ? "update" : "unchanged",
        };
      })
      .filter((row) => row.needsWrite || String(row.concept).startsWith("metric:annual_revenue") || String(row.concept).startsWith("metric:revenue_growth") || String(row.concept).startsWith("metric:net_") || String(row.concept).startsWith("metric:operating_") || String(row.concept).startsWith("metric:quarterly_revenue"));
    const plannedRaw = rawCandidates(ticker, factsFile.data, retrievedAt);
    const missingCashFlow = plannedRaw
      .filter((row) => row.concept === CASH_FLOW)
      .filter((row) => !storedByKey.has(secFactKey(row)))
      .map((row) => ({
        concept: row.concept,
        period_end: row.period_end,
        method: row.method,
        value: row.value ?? null,
        filed: row.filed ?? null,
        accession: row.accession ?? null,
      }));
    const storedCashFlow = stored
      .filter((row) => row.concept === CASH_FLOW)
      .map((row) => ({ period_end: String(row.period_end).slice(0, 10), method: row.method, value: row.value ?? null, filed: row.filed ?? null }));
    const mappedCashFlowLatestAnnual = plannedRaw
      .filter((row) => row.concept === CASH_FLOW && row.method === "annual_fact")
      .map((row) => String(row.period_end).slice(0, 10))
      .sort()
      .at(-1) ?? null;
    const continuing = ((factsFile.data as { facts?: { "us-gaap"?: Record<string, { units?: { USD?: Array<{ start?: string; end?: string; val?: number; filed?: string; form?: string; fp?: string; accn?: string }> } }> } }).facts?.["us-gaap"]?.NetCashProvidedByUsedInOperatingActivitiesContinuingOperations?.units?.USD ?? [])
      .filter((row) => row.fp === "FY" && row.form === "10-K" && row.end)
      .sort((left, right) => String(right.end).localeCompare(String(left.end)) || String(right.filed).localeCompare(String(left.filed)));
    const continuingLatest = continuing[0]
      ? { concept: "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations", period_end: continuing[0].end, value: continuing[0].val ?? null, filed: continuing[0].filed ?? null, accession: continuing[0].accn ?? null, mapped: false }
      : null;
    report.push({
      ticker,
      cik,
      group,
      companyfactsFromCache: factsFile.fromCache,
      extractedFacts: extracted.length,
      extractedHavePeriodStart: extracted.some((fact) => fact.start != null),
      storedRows: stored.length,
      storedMetricRows: stored.filter((row) => String(row.concept).startsWith("metric:")).length,
      plannedMetricWrites: metricChanges.filter((row) => row.needsWrite).length,
      missingCashFlowFacts: missingCashFlow.length,
      mappedCashFlowLatestAnnual,
      continuingOperationsCashFlow: continuingLatest,
      storedCashFlow,
      missingCashFlow,
      metricChanges,
    });
    mkdirSync(path.dirname(CHECKPOINT), { recursive: true });
    writeFileSync(CHECKPOINT, JSON.stringify({ done: report.map((row) => row.ticker), mode: "dry-run" }, null, 2));
  }
  const summary = {
    mode: "dry-run",
    writes: 0,
    marketstack: false,
    secRequests,
    curatedMetricRewrite: X535_METRIC_TICKERS,
    coverageOnly: X535_COVERAGE_TICKERS,
    plannedMetricWrites: report.reduce((sum, row) => sum + row.plannedMetricWrites, 0),
    missingCashFlowFacts: report.reduce((sum, row) => sum + row.missingCashFlowFacts, 0),
    report,
  };
  writeFileSync(REPORT, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
