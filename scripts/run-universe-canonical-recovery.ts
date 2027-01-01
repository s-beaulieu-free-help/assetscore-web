/**
 * Stage 1 recovery for the exact 35 unresolved Companyfacts CIKs.
 * Default is dry-run.
 * Production recovery writes require --execute-stage1-recovery, the dedicated opt-in,
 * approved cached payload hashes, and a passing SQL-editor pre-write reconciliation file.
 * The 477 previously accepted CIKs are excluded. CAT/ORCL/ACN remain preserved.
 * Reconciliation must not use sec_ticker_ingest, service_role, or canonical_scoring_read.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  STAGE1_RECOVERY_EXECUTE_FLAG,
  STAGE1_RECOVERY_OPT_IN_ENV,
  STAGE1_RECOVERY_OPT_IN_VALUE,
  createStage1RecoveryEvidenceWriterFromEnvironment,
} from "../src/lib/canonical-universe-recovery-writer.ts";
import {
  STAGE1_RECOVERY_CIKS,
  assertStage1RecoveryAllowlist,
  dryRunStage1Recovery,
  executeStage1Recovery,
  recoveryHasUnresolved,
  stage1AcceptedCikAllowlist,
} from "../src/lib/canonical-universe-recovery.ts";
import { assertApprovedRecoveryPayloads } from "../src/lib/canonical-universe-recovery-approved.ts";
import {
  evaluateStage1RecoveryPrewrite,
  hashReconcilerFromPrewrite,
} from "../src/lib/canonical-universe-recovery-reconciliation.ts";

if (process.argv.includes("--execute") && !process.argv.includes(STAGE1_RECOVERY_EXECUTE_FLAG)) {
  throw new Error("stage 1 recovery production execution requires --execute-stage1-recovery");
}
if (process.argv.includes("--execute-full-universe") || process.argv.includes("--execute-full-universe-derive")) {
  throw new Error("stage 1 recovery cannot relaunch full-universe ingestion or derivation");
}

function arg(name: string) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main() {
  const execute = process.argv.includes(STAGE1_RECOVERY_EXECUTE_FLAG);
  const cacheDir = arg("--cache-dir") ?? path.join(process.cwd(), ".cache", "m5-universe-companyfacts");
  const reportPath = arg("--report") ?? path.join(
    cacheDir,
    execute ? "stage1-recovery-execute-report.json" : "stage1-recovery-dry-run-report.json",
  );
  mkdirSync(cacheDir, { recursive: true });

  const allowlist = assertStage1RecoveryAllowlist();
  const acceptedExcluded = stage1AcceptedCikAllowlist();
  const payloads = new Map<string, string>();
  for (const cik of allowlist) {
    const cacheFile = path.join(cacheDir, `${cik}.json`);
    if (!existsSync(cacheFile)) throw new Error(`cached Companyfacts payload is missing for ${cik}`);
    payloads.set(cik, readFileSync(cacheFile, "utf8"));
  }
  assertApprovedRecoveryPayloads(payloads);

  if (!execute) {
    const dryRun = await dryRunStage1Recovery({ payloads });
    const report = {
      mode: dryRun.mode,
      recoveryCiks: [...STAGE1_RECOVERY_CIKS],
      recoveryCikCount: dryRun.recoveryCikCount,
      acceptedCikCountExcluded: dryRun.acceptedCikCountExcluded,
      acceptedCiksExcluded: acceptedExcluded,
      records: dryRun.records,
    };
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({
      mode: report.mode,
      recoveryCikCount: report.recoveryCikCount,
      acceptedCikCountExcluded: report.acceptedCikCountExcluded,
      hashes: report.records.map((row) => ({
        issuerCik: row.issuerCik,
        tickers: row.tickers,
        payloadHash: row.payloadHash,
        expectedObservationCount: row.expectedObservationCount,
        outcome: row.outcome,
      })),
      reportPath,
    }, null, 2));
    return;
  }

  if (process.env[STAGE1_RECOVERY_OPT_IN_ENV] !== STAGE1_RECOVERY_OPT_IN_VALUE) {
    throw new Error("stage 1 recovery opt-in is required");
  }
  const prewritePath = arg("--prewrite-reconciliation");
  if (!prewritePath) {
    throw new Error("stage 1 recovery requires --prewrite-reconciliation from the authenticated SQL-editor path");
  }
  if (!existsSync(prewritePath)) {
    throw new Error("stage 1 recovery pre-write reconciliation file is missing");
  }
  const prewrite = JSON.parse(readFileSync(prewritePath, "utf8"));
  evaluateStage1RecoveryPrewrite(prewrite);

  const writer = createStage1RecoveryEvidenceWriterFromEnvironment(allowlist);
  if (!writer) throw new Error("restricted evidence writer is unavailable");
  try {
    const result = await executeStage1Recovery({
      payloads,
      writer,
      hashReconciler: hashReconcilerFromPrewrite(prewrite),
    });
    const report = {
      mode: result.mode,
      recoveryCiks: [...STAGE1_RECOVERY_CIKS],
      records: result.records,
      unresolved: result.unresolved,
      stopped: result.stopped,
      postwriteReconciliationRequired: true,
    };
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({
      mode: report.mode,
      accepted: result.records.filter((row) => row.outcome === "ACCEPTED").length,
      unresolved: result.unresolved.length,
      stopped: result.stopped,
      records: result.records,
      reportPath,
      postwriteReconciliationRequired: true,
    }, null, 2));
    if (recoveryHasUnresolved(result.records) || result.stopped) {
      throw new Error("stage 1 recovery did not accept every unresolved CIK; post-write hash reconciliation is required");
    }
    console.log("STAGE1_RECOVERY_WRITES_COMPLETED_POSTWRITE_RECONCILIATION_REQUIRED");
  } finally {
    await writer.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "stage 1 recovery failed");
  process.exitCode = 1;
});
