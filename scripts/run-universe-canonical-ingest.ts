/**
 * Full-universe Companyfacts ingestion and ticker derivation runner.
 * Default is dry-run.
 * Production Companyfacts writes require --execute-full-universe and the dedicated opt-in.
 * Production derivation writes require --execute-full-universe-derive and --reconciled-companyfacts.
 * Companyfacts only. CAT/ORCL/ACN remain preserved.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  createEvidenceSecPolicy,
  fetchCompanyfactsForIngest,
} from "../src/lib/canonical-evidence-ingest.ts";
import {
  createFullUniverseDerivedWriterFromEnvironment,
  createFullUniverseEvidenceWriterFromEnvironment,
  FULL_UNIVERSE_EXECUTE_FLAG,
  FULL_UNIVERSE_OPT_IN_ENV,
  FULL_UNIVERSE_OPT_IN_VALUE,
} from "../src/lib/canonical-evidence-ingest-writer.ts";
import {
  companyfactsIngestInputForCik,
  deriveFullUniverseTicker,
  expectedFullUniverseWritePlan,
  FULL_UNIVERSE_BATCH_SIZE,
  fullUniverseMissingCikAllowlist,
  ingestFullUniverseCompanyfactsBatch,
} from "../src/lib/canonical-universe-ingest-runtime.ts";
import {
  remainingUniverseMembers,
  uniqueCikObservationCount,
} from "../src/lib/canonical-universe-dry-run.ts";
import { rawContentHash } from "../src/lib/canonical-evidence-store.ts";

const DERIVE_EXECUTE_FLAG = "--execute-full-universe-derive";
const RECONCILED_FLAG = "--reconciled-companyfacts";

if (process.argv.includes("--execute") && !process.argv.includes(FULL_UNIVERSE_EXECUTE_FLAG) && !process.argv.includes(DERIVE_EXECUTE_FLAG)) {
  throw new Error("full-universe production execution requires --execute-full-universe");
}

function arg(name: string) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function loadPayloads(allowlist: string[], cacheDir: string, execute: boolean, retrievedAt: string) {
  const policy = createEvidenceSecPolicy();
  const payloads = new Map<string, { rawPayload: string; retrievedAt: string }>();
  for (const cik of allowlist) {
    const cacheFile = path.join(cacheDir, `${cik}.json`);
    if (existsSync(cacheFile)) {
      payloads.set(cik, { rawPayload: readFileSync(cacheFile, "utf8"), retrievedAt });
      continue;
    }
    if (execute) throw new Error(`cached Companyfacts payload is missing for ${cik}`);
    const fetched = await fetchCompanyfactsForIngest(cik, policy, retrievedAt);
    writeFileSync(cacheFile, fetched.rawPayload);
    payloads.set(cik, { rawPayload: fetched.rawPayload, retrievedAt });
  }
  return payloads;
}

async function main() {
  const executeIngest = process.argv.includes(FULL_UNIVERSE_EXECUTE_FLAG);
  const executeDerive = process.argv.includes(DERIVE_EXECUTE_FLAG);
  if (executeIngest && executeDerive) {
    throw new Error("Companyfacts ingestion and derivation writes must run as separate authorized stages");
  }
  if (executeDerive && !process.argv.includes(RECONCILED_FLAG)) {
    throw new Error("derivation writes require --reconciled-companyfacts after read-only hash reconciliation");
  }

  const cacheDir = arg("--cache-dir") ?? path.join(process.cwd(), ".cache", "m5-universe-companyfacts");
  const reportPath = arg("--report") ?? path.join(
    cacheDir,
    executeIngest ? "execute-ingest-report.json" : executeDerive ? "execute-derive-report.json" : "guard-dry-run-report.json",
  );
  mkdirSync(cacheDir, { recursive: true });

  const members = remainingUniverseMembers();
  const allowlist = fullUniverseMissingCikAllowlist(members);
  const plan = expectedFullUniverseWritePlan();
  const retrievedAt = new Date().toISOString();
  const payloads = await loadPayloads(allowlist, cacheDir, executeIngest || executeDerive, retrievedAt);

  if (executeIngest || executeDerive) {
    if (process.env[FULL_UNIVERSE_OPT_IN_ENV] !== FULL_UNIVERSE_OPT_IN_VALUE) {
      throw new Error("full-universe opt-in is required");
    }
  }

  const ingestInputs = allowlist.map((cik) => companyfactsIngestInputForCik({
    issuerCik: cik,
    rawPayload: payloads.get(cik)!.rawPayload,
    retrievedAt: payloads.get(cik)!.retrievedAt,
  }));

  const ingestResults = [];
  if (!executeDerive) {
    const writer = executeIngest ? createFullUniverseEvidenceWriterFromEnvironment(allowlist) : null;
    if (executeIngest && !writer) throw new Error("restricted evidence writer is unavailable");
    try {
      for (let index = 0; index < ingestInputs.length; index += FULL_UNIVERSE_BATCH_SIZE) {
        ingestResults.push(...await ingestFullUniverseCompanyfactsBatch(
          ingestInputs.slice(index, index + FULL_UNIVERSE_BATCH_SIZE),
          { writer, execute: executeIngest },
        ));
      }
    } finally {
      await writer?.close();
    }
    if (ingestResults.some((row) => row.status !== "accepted")) {
      throw new Error("Companyfacts ingest did not accept every missing CIK; hash reconciliation may be required");
    }
  }

  const derivations = executeIngest
    ? []
    : members.map((member) => deriveFullUniverseTicker({
      ticker: member.ticker,
      issuerCik: member.issuerCik,
      rawPayload: payloads.get(member.issuerCik)!.rawPayload,
      retrievedAt,
    }));

  const deriveWrites: Array<{ ticker: string; metrics: string | null; snapshot: string | null }> = [];
  if (executeDerive) {
    const writer = createFullUniverseDerivedWriterFromEnvironment(members);
    if (!writer) throw new Error("restricted derived writer is unavailable");
    try {
      for (const row of derivations) {
        if (!row.derivationAccepted || !row.snapshot) {
          throw new Error(`${row.ticker} derivation was rejected`);
        }
        const metrics = row.acceptedMetrics.length
          ? await writer.insertDerivedMetrics(row.acceptedMetrics)
          : "skipped_no_accepted_metrics";
        const snapshot = await writer.insertSnapshot(row.snapshot);
        deriveWrites.push({ ticker: row.ticker, metrics, snapshot });
      }
    } finally {
      await writer.close();
    }
  }

  const report = {
    mode: executeIngest ? "execute-ingest" : executeDerive ? "execute-derive" : "dry-run",
    plan,
    ingest: {
      attempted: ingestResults.length,
      accepted: ingestResults.filter((row) => row.status === "accepted").length,
      failed: ingestResults.filter((row) => row.status !== "accepted").length,
    },
    expectedRawCompanyfactsWrites: allowlist.length,
    expectedObservationWrites: uniqueCikObservationCount(
      allowlist.map((cik) => {
        const member = members.find((row) => row.issuerCik === cik)!;
        return deriveFullUniverseTicker({
          ticker: member.ticker,
          issuerCik: cik,
          rawPayload: payloads.get(cik)!.rawPayload,
          retrievedAt,
        });
      }),
    ),
    expectedTickerDerivations: members.length,
    expectedAcceptedMetricWrites: derivations.reduce((sum, row) => sum + row.acceptedMetrics.length, 0),
    expectedSnapshotWrites: derivations.filter((row) => row.snapshot).length,
    expectedEligibleSnapshots: derivations.filter((row) => row.snapshotValid).map((row) => row.ticker),
    expectedIncompleteSnapshots: derivations.filter((row) => row.derivationAccepted && !row.snapshotValid).map((row) => row.ticker),
    hashes: allowlist.map((cik) => ({
      issuerCik: cik,
      contentHash: rawContentHash(payloads.get(cik)!.rawPayload),
    })),
    deriveWrites,
  };

  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({
    mode: report.mode,
    missingTickers: plan.missingTickers,
    missingUniqueCiks: plan.missingUniqueCiks,
    expectedRawCompanyfactsWrites: report.expectedRawCompanyfactsWrites,
    expectedObservationWrites: report.expectedObservationWrites,
    expectedAcceptedMetricWrites: report.expectedAcceptedMetricWrites,
    expectedSnapshotWrites: report.expectedSnapshotWrites,
    expectedEligibleSnapshots: report.expectedEligibleSnapshots.length,
    expectedIncompleteSnapshots: report.expectedIncompleteSnapshots.length,
    reportPath,
  }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "full-universe ingest failed");
  process.exitCode = 1;
});
