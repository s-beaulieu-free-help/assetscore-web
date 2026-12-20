/**
 * Side-by-side validated snapshot inspection for the historical comparison sample.
 *
 * Read-only. Does not write to Supabase, call FMP, change workflows, or flip
 * a production data-source flag.
 *
 * Usage:
 *   npx tsx scripts/compare-snapshots.ts
 *   npx tsx scripts/compare-snapshots.ts --tickers=AAPL,MSFT
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { FmpSnapshot } from "../src/lib/fmp.ts";
import { COMPARISON_SAMPLE } from "../src/lib/snapshot-comparison.ts";
import {
  buildValidatedSnapshot,
  createSupabaseValidatedStore,
  ValidatedSnapshotError,
} from "../src/lib/validated-snapshot.ts";
import { loadLocalEnv } from "./ingest-db.ts";

function parseTickers(argv: string[]): string[] | null {
  const flag = argv.find((item) => item.startsWith("--tickers="));
  if (!flag) return null;
  return flag
    .slice("--tickers=".length)
    .split(",")
    .map((item) => item.trim().toUpperCase())
    .filter(Boolean);
}

async function loadValidated(
  symbol: string,
): Promise<{ ok: true; snapshot: FmpSnapshot } | { ok: false; error: string }> {
  try {
    const snapshot = await buildValidatedSnapshot(symbol, createSupabaseValidatedStore());
    return { ok: true, snapshot };
  } catch (error) {
    if (error instanceof ValidatedSnapshotError) {
      return { ok: false, error: `${error.code}: ${error.message}` };
    }
    return { ok: false, error: error instanceof Error ? error.message : "validated-failed" };
  }
}

async function main() {
  loadLocalEnv();
  const selected = parseTickers(process.argv.slice(2));
  const sample = selected
    ? selected.map((ticker) => ({
        ticker,
        category: COMPARISON_SAMPLE.find((item) => item.ticker === ticker)?.category ?? "custom",
      }))
    : COMPARISON_SAMPLE;

  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("Supabase admin env is required for validated reads (no writes).");
  }

  const rows: Array<{ ticker: string; category: string; snapshot: FmpSnapshot }> = [];
  const failures: Array<{ ticker: string; error: string }> = [];

  for (const item of sample) {
    const validated = await loadValidated(item.ticker);
    if (!validated.ok) {
      failures.push({ ticker: item.ticker, error: validated.error });
      continue;
    }
    rows.push({ ticker: item.ticker, category: item.category, snapshot: validated.snapshot });
  }

  const directory = path.join(process.cwd(), "shadow", "marketstack", "reports");
  mkdirSync(directory, { recursive: true });
  const payload = {
    generatedAt: new Date().toISOString(),
    productionDefault: "validated",
    fmpRequired: false,
    sampleSizeRequested: sample.length,
    compared: rows.length,
    failures,
    rows: rows.map((row) => ({
      ticker: row.ticker,
      category: row.category,
      price: row.snapshot.price,
      scoreInputsPresent: row.snapshot.pe != null || row.snapshot.netMargin != null,
      statementDate: row.snapshot.statementDate,
    })),
  };
  const jsonPath = path.join(directory, "validated-snapshot-inspection.json");
  writeFileSync(jsonPath, JSON.stringify(payload, null, 2) + "\n");

  console.log(
    JSON.stringify(
      {
        compared: rows.length,
        failures: failures.length,
        jsonPath,
      },
      null,
      2,
    ),
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "compare-snapshots failed");
  process.exitCode = 1;
});
