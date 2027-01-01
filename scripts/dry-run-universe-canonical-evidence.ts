/**
 * Local full-universe Companyfacts dry-run.
 * Fetches SEC evidence, validates hashes/CIKs, and derives expected eligibility.
 * Does not write production evidence or execute writer functions.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import {
  createEvidenceSecPolicy,
  fetchCompanyfactsForIngest,
} from "../src/lib/canonical-evidence-ingest.ts";
import {
  dryRunUniverseIssuer,
  estimateUniverseFetchSeconds,
  publishedUniverseMembers,
  remainingUniverseMembers,
  uniqueCikObservationCount,
  uniqueIssuerCiks,
  UNIVERSE_DRY_RUN_SEC_INTERVAL_MS,
} from "../src/lib/canonical-universe-dry-run.ts";
import { rawContentHash } from "../src/lib/canonical-evidence-store.ts";
import {
  deriveReconciledIssuerEvidence,
  loadReconciledCompanyfactsFixture,
  RECONCILED_COMPANYFACTS_EVIDENCE,
} from "../src/lib/canonical-derivation.ts";
import {
  buildCanonicalSnapshotIntegrityRecord,
  snapshotRecordIsValid,
} from "../src/lib/canonical-derived-persistence.ts";

if (process.argv.includes("--execute")) {
  throw new Error("universe dry-run refuses production writes");
}

function arg(name: string) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function companyfactsUrl(cik: string) {
  return `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`;
}

async function main() {
  const startedAt = new Date().toISOString();
  const cacheDir = arg("--cache-dir")
    ?? path.join(process.cwd(), ".cache", "m5-universe-companyfacts");
  const reportPath = arg("--report")
    ?? path.join(process.cwd(), ".cache", "m5-universe-companyfacts", "dry-run-report.json");
  const limit = arg("--limit") ? Number(arg("--limit")) : null;
  mkdirSync(cacheDir, { recursive: true });

  const remaining = remainingUniverseMembers();
  const selected = Number.isFinite(limit) && (limit as number) > 0
    ? remaining.slice(0, limit as number)
    : remaining;
  const ciks = uniqueIssuerCiks(selected);
  const policy = createEvidenceSecPolicy();
  const payloads = new Map<string, { rawPayload: string; retrievedAt: string; fetchStatus: "cached" | "fetched" }>();
  const fetchFailures: Array<{ issuerCik: string; reason: string }> = [];

  for (const cik of ciks) {
    const cacheFile = path.join(cacheDir, `${cik}.json`);
    try {
      if (existsSync(cacheFile)) {
        const rawPayload = readFileSync(cacheFile, "utf8");
        payloads.set(cik, {
          rawPayload,
          retrievedAt: startedAt,
          fetchStatus: "cached",
        });
        continue;
      }
      const retrievedAt = new Date().toISOString();
      const fetched = await fetchCompanyfactsForIngest(cik, policy, retrievedAt);
      writeFileSync(cacheFile, fetched.rawPayload);
      payloads.set(cik, {
        rawPayload: fetched.rawPayload,
        retrievedAt,
        fetchStatus: "fetched",
      });
    } catch (error) {
      fetchFailures.push({
        issuerCik: cik,
        reason: error instanceof Error ? error.message : "SEC Companyfacts fetch failed",
      });
    }
  }

  const issuers = [];
  for (const member of selected) {
    const payload = payloads.get(member.issuerCik);
    if (!payload) {
      issuers.push({
        ticker: member.ticker,
        issuerCik: member.issuerCik,
        fetchStatus: "failed",
        contentHash: null,
        observationCount: 0,
        ingestStatus: null,
        ingestReason: "SEC Companyfacts fetch failed",
        derivationAccepted: false,
        derivationReason: "SEC Companyfacts fetch failed",
        derivedMetricCount: 0,
        scoringEligibleMetricCount: 0,
        requiredMetricsReconciled: false,
        snapshotValid: false,
        missingRequiredMetrics: ["annual_revenue", "net_income", "shares_outstanding", "annual_diluted_eps"],
        rejectedOrStaleMetrics: [],
      });
      continue;
    }
    issuers.push(await dryRunUniverseIssuer({
      ticker: member.ticker,
      issuerCik: member.issuerCik,
      rawPayload: payload.rawPayload,
      sourceUrl: companyfactsUrl(member.issuerCik),
      retrievedAt: payload.retrievedAt,
      fetchStatus: payload.fetchStatus,
    }));
  }

  const canaryControls = RECONCILED_COMPANYFACTS_EVIDENCE.map((row) => {
    const loaded = loadReconciledCompanyfactsFixture(row.issuerCik);
    if (!loaded) {
      return { ticker: row.ticker, accepted: false, reason: "fixture unavailable" };
    }
    const derivation = deriveReconciledIssuerEvidence(row.ticker, startedAt);
    const snapshot = derivation.accepted
      ? buildCanonicalSnapshotIntegrityRecord(derivation, startedAt)
      : null;
    return {
      ticker: row.ticker,
      contentHash: loaded.contentHash,
      observationCount: loaded.observationCount,
      derivationAccepted: derivation.accepted,
      requiredMetricsReconciled: snapshot?.requiredMetricsReconciled === true,
      snapshotValid: snapshotRecordIsValid(snapshot, derivation),
    };
  });

  const report = {
    mode: "dry-run",
    startedAt,
    finishedAt: new Date().toISOString(),
    universeTickerCount: publishedUniverseMembers().length,
    remainingTickerCount: remaining.length,
    selectedTickerCount: selected.length,
    uniqueCikCount: ciks.length,
    fetch: {
      attempted: ciks.length,
      cached: [...payloads.values()].filter((row) => row.fetchStatus === "cached").length,
      fetched: [...payloads.values()].filter((row) => row.fetchStatus === "fetched").length,
      failed: fetchFailures.length,
      failures: fetchFailures,
    },
    expectedEvidenceRecords: uniqueIssuerCiks(issuers.filter((row) => row.ingestStatus === "accepted")).length,
    expectedObservationCount: uniqueCikObservationCount(issuers.filter((row) => row.ingestStatus === "accepted")),
    expectedTickerDerivations: issuers.filter((row) => row.derivationAccepted).length,
    expectedScoringEligible: issuers.filter((row) => row.snapshotValid).map((row) => row.ticker),
    expectedIncomplete: issuers.filter((row) => row.ingestStatus === "accepted" && !row.snapshotValid).map((row) => ({
      ticker: row.ticker,
      missingRequiredMetrics: row.missingRequiredMetrics,
      rejectedOrStaleMetrics: row.rejectedOrStaleMetrics,
    })),
    ingestRejected: issuers.filter((row) => row.ingestStatus === "rejected").map((row) => ({
      ticker: row.ticker,
      reason: row.ingestReason,
    })),
    rateLimit: {
      minIntervalMs: UNIVERSE_DRY_RUN_SEC_INTERVAL_MS,
      estimatedFetchSeconds: estimateUniverseFetchSeconds(ciks.length),
    },
    canaryControls,
    issuers,
    hashes: issuers.filter((row) => row.contentHash).map((row) => ({
      ticker: row.ticker,
      issuerCik: row.issuerCik,
      contentHash: row.contentHash,
      payloadHash: payloads.get(row.issuerCik) ? rawContentHash(payloads.get(row.issuerCik)!.rawPayload) : null,
    })),
  };

  mkdirSync(path.dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({
    mode: report.mode,
    remainingTickerCount: report.remainingTickerCount,
    uniqueCikCount: report.uniqueCikCount,
    fetch: report.fetch,
    expectedEvidenceRecords: report.expectedEvidenceRecords,
    expectedObservationCount: report.expectedObservationCount,
    expectedScoringEligibleCount: report.expectedScoringEligible.length,
    expectedIncompleteCount: report.expectedIncomplete.length,
    ingestRejectedCount: report.ingestRejected.length,
    reportPath,
  }, null, 2));
  if (fetchFailures.length || report.ingestRejected.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "universe dry-run failed");
  process.exitCode = 1;
});
