/**
 * X5.35 approved metric inserts for MRNA, DD and CPT.
 *
 * Default: derives the 23 candidate rows from cached SEC companyfacts, checks each against
 * X535_APPROVED_METRICS, and prints the plan and per-ticker manifest hashes. No writes.
 * --authorization-sql <file>: writes the owner-run authorization SQL for review.
 * --apply-ticker <TICKER>: inserts that ticker's approved rows through
 *   upsert_sec_ticker_metrics as sec_ticker_ingest and checks every returned row.
 *   Only that ticker's authorization may be enabled.
 *
 * Reads companyfacts from shadow/sec/cache only. Makes no SEC or Marketstack request.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { extractFacts } from "../shadow/sec/facts.ts";
import { calculateMetrics } from "../shadow/sec/metrics.ts";
import { industryGroupFor } from "../src/lib/score.ts";
import type { SecIngestRow } from "../src/lib/sec-ingest-accounting.ts";
import { createRestrictedIngestClient } from "../src/lib/sec-ticker-ingest-client.ts";
import {
  X535_APPROVED_METRICS,
  X535_CIK,
  X535_METRIC_TICKERS,
  metricKey,
  x535AuthorizationSql,
  x535CandidateRows,
  x535ManifestHash,
  type X535MetricCandidate,
} from "../src/lib/x5-35-release.ts";

const CACHE = path.join(process.cwd(), "shadow", "sec", "cache");
type Ticker = (typeof X535_METRIC_TICKERS)[number];

function argument(flag: string) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function candidates(): X535MetricCandidate[] {
  const dataset = JSON.parse(readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8")) as {
    universe: Array<{ symbol: string; sector?: string | null; industry?: string | null }>;
  };
  const result: X535MetricCandidate[] = [];
  for (const ticker of X535_METRIC_TICKERS) {
    const file = path.join(CACHE, "companyfacts", `${X535_CIK[ticker]}.json`);
    if (!existsSync(file)) throw new Error(`Cached companyfacts for ${ticker} are missing. No SEC request is made.`);
    const company = dataset.universe.find((row) => row.symbol === ticker);
    const metrics = calculateMetrics(
      extractFacts(JSON.parse(readFileSync(file, "utf8")), ticker),
      industryGroupFor(company?.sector, company?.industry),
    );
    for (const approved of X535_APPROVED_METRICS.filter((row) => row.ticker === ticker)) {
      const metric = metrics.find((item) => `metric:${item.metric}` === approved.concept && item.end === approved.period_end && item.method === approved.method);
      const status = metric && metric.reliable && metric.accepted != null ? "valid" : "unsupported";
      if (
        !metric ||
        metric.accepted !== approved.value ||
        metric.accession !== approved.accession ||
        (metric.filed || null) !== approved.filed ||
        status !== approved.validation_status
      ) {
        throw new Error(`${metricKey(approved)} differs from the approved manifest. Stopping.`);
      }
      result.push({ ...approved, unit: metric.unit ?? null, form: metric.form ?? null });
    }
  }
  if (result.length !== 23) throw new Error(`Expected 23 approved rows, derived ${result.length}. Stopping.`);
  return result;
}

function keyOf(row: { ticker: string; concept: string; period_end: string; method: string }) {
  return metricKey(row);
}

async function apply(ticker: Ticker, rows: X535MetricCandidate[]) {
  const databaseUrl = process.env.SEC_TICKER_INGEST_DATABASE_URL;
  if (!databaseUrl) throw new Error("SEC_TICKER_INGEST_DATABASE_URL is required.");
  const planned = x535CandidateRows(ticker, rows);
  const manifestHash = x535ManifestHash(ticker, rows);
  // sec_ticker_ingest cannot read metric rows (RLS), so the stored state before and after
  // is checked as postgres with supabase/manual/x535_metric_state.sql. Here the writer's
  // returned rows are checked against the plan.
  const client = await createRestrictedIngestClient({ databaseUrl, manifestHash, allowProduction: true });
  try {
    const written = await client.upsertMetrics(planned as SecIngestRow[]);
    if (written.error || !written.data) throw new Error(`Restricted writer failed: ${written.error?.message ?? "no rows returned"}`);
    const returned = new Map(written.data.map((row) => [keyOf(row), row]));
    const problems: string[] = [];
    if (written.data.length !== planned.length || returned.size !== planned.length) {
      problems.push(`writer returned ${written.data.length} rows (${returned.size} keys) for ${planned.length} planned`);
    }
    for (const row of planned) {
      const stored = returned.get(keyOf(row));
      if (
        !stored ||
        Number(stored.value) !== row.value ||
        stored.unit !== row.unit ||
        stored.form !== row.form ||
        stored.accession !== row.accession ||
        stored.filed !== row.filed ||
        stored.validation_status !== row.validation_status
      ) {
        problems.push(`returned row differs: ${keyOf(row)}`);
      }
    }
    const report = {
      ticker,
      manifestHash,
      planned: planned.length,
      returned: written.data.length,
      problems,
      rows: planned.map((row) => ({ ...row, retrieved_at: returned.get(keyOf(row))?.retrieved_at ?? null })),
    };
    mkdirSync(CACHE, { recursive: true });
    writeFileSync(path.join(CACHE, `x535-metric-insert-${ticker}.json`), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ...report, rows: undefined }, null, 2));
    if (problems.length) throw new Error(`Post-write verification failed for ${ticker}. Stopping.`);
  } finally {
    await client.close();
  }
}

async function main() {
  const rows = candidates();
  const sqlFile = argument("--authorization-sql");
  const applyTicker = argument("--apply-ticker");
  if (sqlFile) {
    writeFileSync(sqlFile, x535AuthorizationSql(rows));
    console.log(`Wrote ${sqlFile}`);
  }
  if (applyTicker) {
    if (!X535_METRIC_TICKERS.includes(applyTicker as Ticker)) throw new Error(`${applyTicker} is not an approved X5.35 metric ticker.`);
    await apply(applyTicker as Ticker, rows);
    return;
  }
  console.log(
    JSON.stringify(
      {
        mode: "plan",
        rows: rows.length,
        manifestHashes: Object.fromEntries(X535_METRIC_TICKERS.map((ticker) => [ticker, x535ManifestHash(ticker, rows)])),
        units: [...new Set(rows.map((row) => row.unit))],
        forms: [...new Set(rows.map((row) => `${row.ticker}:${row.form}`))],
      },
      null,
      2,
    ),
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
