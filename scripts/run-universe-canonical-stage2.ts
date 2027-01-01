/**
 * Stage 2 full-universe derivation runner.
 * Default is a local cache-only dry-run.
 * Production derivation writes require --execute-stage2-derivation, the dedicated Stage 2 opt-in,
 * frozen retrievedAt, approved cache hashes, frozen inventory, and a passing SQL-editor pre-write file.
 * This runner never ingests Companyfacts, never fetches SEC data, and never publishes rankings.
 * Reconciliation must not use sec_ticker_ingest, service_role, or canonical_scoring_read.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  STAGE2_EXECUTE_FLAG,
  STAGE2_OPT_IN_ENV,
  STAGE2_OPT_IN_VALUE,
  createStage2DerivedWriterFromEnvironment,
} from "../src/lib/canonical-universe-stage2-writer.ts";
import {
  STAGE2_FROZEN_RETRIEVED_AT,
  assertApprovedStage2Cache,
  assertFrozenStage2RetrievedAt,
} from "../src/lib/canonical-universe-stage2-approved.ts";
import {
  dryRunStage2,
  executeStage2,
  stage2HasUnresolved,
  writeJsonAtomic,
} from "../src/lib/canonical-universe-stage2.ts";
import { loadStage2FrozenInventory } from "../src/lib/canonical-universe-stage2-inventory.ts";
import { evaluateStage2Prewrite } from "../src/lib/canonical-universe-stage2-reconciliation.ts";

if (process.argv.includes("--execute") && !process.argv.includes(STAGE2_EXECUTE_FLAG)) {
  throw new Error("stage 2 production execution requires --execute-stage2-derivation");
}
if (
  process.argv.includes("--execute-full-universe")
  || process.argv.includes("--execute-full-universe-derive")
  || process.argv.includes("--execute-stage1-recovery")
  || process.argv.includes("--reconciled-companyfacts")
) {
  throw new Error("stage 2 derivation cannot relaunch Stage 1 ingestion, recovery, or the legacy derive flag");
}

function arg(name: string) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main() {
  const execute = process.argv.includes(STAGE2_EXECUTE_FLAG);
  const cacheDir = arg("--cache-dir") ?? path.join(process.cwd(), ".cache", "m5-universe-companyfacts");
  const retrievedAt = assertFrozenStage2RetrievedAt(arg("--retrieved-at") ?? STAGE2_FROZEN_RETRIEVED_AT);
  const reportPath = arg("--report") ?? path.join(
    cacheDir,
    execute ? "stage2-execute-manifest.json" : "stage2-dry-run-report.json",
  );

  assertApprovedStage2Cache(cacheDir);
  const inventory = loadStage2FrozenInventory();
  if (inventory.retrievedAt !== retrievedAt) {
    throw new Error("Stage 2 inventory timestamp does not match the frozen retrievedAt");
  }

  if (!execute) {
    const dryRun = await dryRunStage2(cacheDir, retrievedAt);
    if (
      dryRun.acceptedMetricWrites !== inventory.acceptedMetricWrites
      || dryRun.snapshotWrites !== inventory.snapshotWrites
      || dryRun.eligibleSnapshots !== inventory.eligibleSnapshots
      || dryRun.incompleteSnapshots !== inventory.incompleteSnapshots
    ) {
      throw new Error("Stage 2 dry-run counts do not match the frozen inventory");
    }
    writeJsonAtomic(reportPath, {
      mode: dryRun.mode,
      retrievedAt: dryRun.retrievedAt,
      tickerCount: dryRun.tickerCount,
      acceptedMetricWrites: dryRun.acceptedMetricWrites,
      snapshotWrites: dryRun.snapshotWrites,
      eligibleSnapshots: dryRun.eligibleSnapshots,
      incompleteSnapshots: dryRun.incompleteSnapshots,
      records: dryRun.records,
    });
    console.log(JSON.stringify({
      mode: dryRun.mode,
      retrievedAt: dryRun.retrievedAt,
      tickerCount: dryRun.tickerCount,
      acceptedMetricWrites: dryRun.acceptedMetricWrites,
      snapshotWrites: dryRun.snapshotWrites,
      eligibleSnapshots: dryRun.eligibleSnapshots,
      incompleteSnapshots: dryRun.incompleteSnapshots,
      reportPath,
    }, null, 2));
    return;
  }

  if (process.env[STAGE2_OPT_IN_ENV] !== STAGE2_OPT_IN_VALUE) {
    throw new Error("stage 2 derivation opt-in is required");
  }
  const prewritePath = arg("--prewrite-reconciliation");
  if (!prewritePath) {
    throw new Error("stage 2 derivation requires --prewrite-reconciliation from the authenticated SQL-editor path");
  }
  if (!existsSync(prewritePath)) {
    throw new Error("stage 2 pre-write reconciliation file is missing");
  }
  evaluateStage2Prewrite(JSON.parse(readFileSync(prewritePath, "utf8")));

  const writer = createStage2DerivedWriterFromEnvironment();
  if (!writer) throw new Error("restricted derived writer is unavailable");
  try {
    const manifest = await executeStage2({
      cacheDir,
      writer,
      inventory,
      manifestPath: reportPath,
      retrievedAt,
    });
    console.log(JSON.stringify({
      mode: manifest.mode,
      retrievedAt: manifest.retrievedAt,
      accepted: manifest.records.filter((row) => row.outcome === "ACCEPTED").length,
      unchanged: manifest.records.filter((row) => row.outcome === "UNCHANGED").length,
      rejected: manifest.records.filter((row) => row.outcome === "REJECTED").length,
      ambiguous: manifest.records.filter((row) => row.outcome === "AMBIGUOUS").length,
      stopped: manifest.stopped,
      complete: manifest.complete,
      reportPath,
      postwriteReconciliationRequired: true,
    }, null, 2));
    if (stage2HasUnresolved(manifest.records) || manifest.stopped || !manifest.complete) {
      throw new Error("stage 2 derivation did not accept every remaining ticker; post-write reconciliation is required");
    }
    console.log("STAGE2_WRITES_COMPLETED_POSTWRITE_RECONCILIATION_REQUIRED");
  } finally {
    await writer.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "stage 2 derivation failed");
  process.exitCode = 1;
});
