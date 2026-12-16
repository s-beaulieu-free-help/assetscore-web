/**
 * Read-only freshness validation for Marketstack/SEC validated tables.
 *
 * Usage:
 *   npx tsx scripts/ingest-freshness.ts
 *   npx tsx scripts/ingest-freshness.ts --json
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  DEFAULT_FRESHNESS_RULES,
  dateDaysBefore,
  etCalendarDate,
  evaluateFreshness,
  lastExpectedUsSession,
  type FreshnessSnapshot,
  type IngestionRunSummary,
} from "../src/lib/ingest-freshness.ts";
import { requireAdmin } from "./ingest-db.ts";

function universe(): string[] {
  const dataset = JSON.parse(readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8")) as {
    universe: { symbol: string }[];
  };
  return [...new Set(dataset.universe.map((row) => row.symbol.toUpperCase()))];
}

async function latestRun(db: SupabaseClient, job: string): Promise<IngestionRunSummary | null> {
  const { data, error } = await db
    .from("ingestion_runs")
    .select("job,mode,status,symbols_seen,symbols_written,finished_at")
    .eq("job", job)
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`ingestion_runs: ${error.message}`);
  if (!data) return null;
  return {
    job: String(data.job),
    mode: String(data.mode),
    status: String(data.status),
    symbolsSeen: Number(data.symbols_seen ?? 0),
    symbolsWritten: Number(data.symbols_written ?? 0),
    finishedAt: data.finished_at == null ? null : String(data.finished_at),
  };
}

async function mapPool<T, R>(items: T[], width: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let index = 0; index < items.length; index += width) {
    const slice = items.slice(index, index + width);
    results.push(...(await Promise.all(slice.map(worker))));
  }
  return results;
}

export async function collectFreshnessSnapshot(
  db: SupabaseClient = requireAdmin(),
  now = new Date(),
): Promise<FreshnessSnapshot> {
  const symbols = universe();
  const asOfDateEt = etCalendarDate(now);
  const expectedTradingDate = lastExpectedUsSession(now);
  const cutoffDate = dateDaysBefore(asOfDateEt, DEFAULT_FRESHNESS_RULES.maxLatestAgeDays);

  const latestRows: Array<{ ticker: string; trading_date: string }> = [];
  for (let index = 0; index < symbols.length; index += 100) {
    const chunk = symbols.slice(index, index + 100);
    const { data, error } = await db
      .from("latest_prices")
      .select("ticker,trading_date")
      .eq("validation_status", "valid")
      .in("ticker", chunk);
    if (error) throw new Error(`latest_prices: ${error.message}`);
    for (const row of data ?? []) {
      latestRows.push({
        ticker: String((row as { ticker: string }).ticker).toUpperCase(),
        trading_date: String((row as { trading_date: string }).trading_date),
      });
    }
  }
  const tradingDates = latestRows.map((row) => row.trading_date).sort();
  const fresh = latestRows.filter((row) => row.trading_date >= cutoffDate).length;

  const { data: maxLatest, error: maxLatestError } = await db
    .from("latest_prices")
    .select("trading_date")
    .eq("validation_status", "valid")
    .order("trading_date", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (maxLatestError) throw new Error(`latest_prices max: ${maxLatestError.message}`);

  const historyFlags = await mapPool(symbols, 25, async (ticker) => {
    const { count, error } = await db
      .from("normalized_price_bars")
      .select("ticker", { count: "exact", head: true })
      .eq("ticker", ticker)
      .eq("normalization_version", "1")
      .eq("validation_status", "valid");
    if (error) throw new Error(`normalized_price_bars: ${error.message}`);
    return (count ?? 0) > 0;
  });

  const secFlags = await mapPool(symbols, 25, async (ticker) => {
    const { count, error } = await db
      .from("sec_statement_facts")
      .select("ticker", { count: "exact", head: true })
      .eq("ticker", ticker)
      .like("concept", "metric:%")
      .eq("validation_status", "valid");
    if (error) throw new Error(`sec_statement_facts: ${error.message}`);
    return (count ?? 0) > 0;
  });

  const { data: maxPeriod, error: maxPeriodError } = await db
    .from("sec_statement_facts")
    .select("period_end")
    .like("concept", "metric:%")
    .eq("validation_status", "valid")
    .order("period_end", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (maxPeriodError) throw new Error(`sec period_end: ${maxPeriodError.message}`);

  const { data: maxRetrieved, error: maxRetrievedError } = await db
    .from("sec_statement_facts")
    .select("retrieved_at")
    .like("concept", "metric:%")
    .order("retrieved_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (maxRetrievedError) throw new Error(`sec retrieved_at: ${maxRetrievedError.message}`);

  return {
    asOfDateEt,
    expectedTradingDate,
    universeSize: symbols.length,
    latest: {
      present: latestRows.length,
      fresh,
      maxTradingDate:
        maxLatest && (maxLatest as { trading_date?: string }).trading_date
          ? String((maxLatest as { trading_date: string }).trading_date)
          : (tradingDates.at(-1) ?? null),
      minTradingDate: tradingDates[0] ?? null,
    },
    history: {
      withBars: historyFlags.filter(Boolean).length,
    },
    sec: {
      withMetrics: secFlags.filter(Boolean).length,
      maxPeriodEnd:
        maxPeriod && (maxPeriod as { period_end?: string }).period_end
          ? String((maxPeriod as { period_end: string }).period_end)
          : null,
      maxRetrievedAt:
        maxRetrieved && (maxRetrieved as { retrieved_at?: string }).retrieved_at
          ? String((maxRetrieved as { retrieved_at: string }).retrieved_at)
          : null,
    },
    runs: {
      marketstack: await latestRun(db, "marketstack"),
      sec: await latestRun(db, "sec"),
    },
  };
}

async function main() {
  const asJson = process.argv.includes("--json");
  const snapshot = await collectFreshnessSnapshot();
  const evaluation = evaluateFreshness(snapshot);
  const directory = path.join(process.cwd(), "shadow", "marketstack", "reports");
  mkdirSync(directory, { recursive: true });
  const outPath = path.join(directory, "ingest-freshness.json");
  writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), ...evaluation }, null, 2) + "\n");

  if (asJson) {
    console.log(JSON.stringify({ ok: evaluation.ok, failures: evaluation.failures, warnings: evaluation.warnings, snapshot, outPath }, null, 2));
  } else {
    console.log(`freshness ok=${evaluation.ok}`);
    console.log(
      `latest max=${snapshot.latest.maxTradingDate} expected=${snapshot.expectedTradingDate} fresh=${snapshot.latest.fresh}/${snapshot.universeSize} history=${snapshot.history.withBars} secMetrics=${snapshot.sec.withMetrics}`,
    );
    for (const warning of evaluation.warnings) console.log(`warning: ${warning}`);
    for (const failure of evaluation.failures) console.log(`failure: ${failure}`);
    console.log(`wrote ${outPath}`);
  }

  if (!evaluation.ok) process.exitCode = 1;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "ingest-freshness failed");
    process.exitCode = 1;
  });
}
