import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deriveCanonicalIssuerEvidence } from "./canonical-derivation";
import {
  buildCanonicalSnapshotIntegrityRecord,
  derivedMetricWriterPayload,
  snapshotRecordIsValid,
  snapshotWriterPayload,
} from "./canonical-derived-persistence";
import { rawContentHash } from "./canonical-evidence-store";
import { REQUIRED_RECONCILED_METRICS } from "./canonical-versions";
import {
  STAGE2_FROZEN_RETRIEVED_AT,
  STAGE2_TICKER_COUNT,
  assertApprovedStage2Cache,
  assertFrozenStage2RetrievedAt,
  stage2TickerAllowlist,
} from "./canonical-universe-stage2-approved";
import { redactEvidenceIngestText } from "./canonical-evidence-ingest-writer";

export type Stage2Outcome = "ACCEPTED" | "UNCHANGED" | "REJECTED" | "AMBIGUOUS";

export type Stage2TickerRecord = {
  ticker: string;
  issuerCik: string;
  inputHash: string;
  retrievedAt: string;
  metricCount: number;
  snapshotStatus: "eligible" | "incomplete" | "missing";
  snapshotValid: boolean;
  requiredMetricsReconciled: boolean;
  missingRequiredMetrics: string[];
  outcome: Stage2Outcome;
  errorCategory: string | null;
  errorMessage: string | null;
  metricsWrite: string | null;
  snapshotWrite: string | null;
};

export type Stage2DerivedWriter = {
  insertDerivedMetrics(metrics: Record<string, unknown>[]): Promise<string>;
  insertSnapshot(snapshot: Record<string, unknown>): Promise<string>;
};

export type Stage2InventoryTicker = {
  ticker: string;
  issuerCik: string;
  contentHash: string;
  retrievedAt: string;
  snapshotId: string;
  snapshotValid: boolean;
  requiredMetricsReconciled: boolean;
  missingRequiredMetrics: string[];
  acceptedMetrics: ReturnType<typeof derivedMetricWriterPayload>;
  snapshot: ReturnType<typeof snapshotWriterPayload>;
};

export type Stage2FrozenInventory = {
  version: string;
  retrievedAt: string;
  tickerCount: number;
  cikCount: number;
  acceptedMetricWrites: number;
  snapshotWrites: number;
  eligibleSnapshots: number;
  incompleteSnapshots: number;
  expectedDerivedTotal: number;
  expectedSnapshotTotal: number;
  preservedDerivedMetrics: number;
  preservedSnapshots: number;
  tickers: Stage2InventoryTicker[];
};

export type Stage2ExecutionManifest = {
  mode: "dry-run" | "execute";
  retrievedAt: string;
  startedAt: string;
  finishedAt: string | null;
  tickerCount: number;
  records: Stage2TickerRecord[];
  stopped: boolean;
  complete: boolean;
};

function missingRequiredMetrics(metrics: Array<{ metric: string; scoringEligible: boolean; value: number | null }>) {
  return REQUIRED_RECONCILED_METRICS.filter((metric) => {
    const row = metrics.find((item) => item.metric === metric);
    return !(row?.scoringEligible && row.value != null);
  });
}

export function deriveStage2Ticker(input: {
  ticker: string;
  issuerCik: string;
  rawPayload: string;
  retrievedAt?: string;
}): {
  ticker: string;
  issuerCik: string;
  contentHash: string;
  retrievedAt: string;
  derivationAccepted: boolean;
  derivationReason: string | null;
  requiredMetricsReconciled: boolean;
  snapshotValid: boolean;
  missingRequiredMetrics: string[];
  acceptedMetrics: ReturnType<typeof derivedMetricWriterPayload>;
  snapshot: ReturnType<typeof snapshotWriterPayload> | null;
  snapshotId: string | null;
} {
  const retrievedAt = assertFrozenStage2RetrievedAt(input.retrievedAt ?? STAGE2_FROZEN_RETRIEVED_AT);
  const contentHash = rawContentHash(input.rawPayload);
  const derivation = deriveCanonicalIssuerEvidence({
    ticker: input.ticker,
    issuerCik: input.issuerCik,
    rawPayload: input.rawPayload,
    expectedHash: contentHash,
    retrievedAt,
  });
  const snapshot = derivation.accepted
    ? buildCanonicalSnapshotIntegrityRecord(derivation, retrievedAt)
    : null;
  const acceptedMetrics = derivation.metrics.filter((row) => row.scoringEligible);
  const snapshotValid = snapshotRecordIsValid(snapshot, derivation);
  return {
    ticker: input.ticker,
    issuerCik: input.issuerCik,
    contentHash,
    retrievedAt,
    derivationAccepted: derivation.accepted,
    derivationReason: derivation.reason,
    requiredMetricsReconciled: snapshot?.requiredMetricsReconciled === true,
    snapshotValid,
    missingRequiredMetrics: [...missingRequiredMetrics(derivation.metrics)],
    acceptedMetrics: derivedMetricWriterPayload(acceptedMetrics),
    snapshot: snapshot ? snapshotWriterPayload(snapshot) : null,
    snapshotId: snapshot?.snapshotId ?? null,
  };
}

export function buildStage2FrozenInventory(cacheDir: string, retrievedAt = STAGE2_FROZEN_RETRIEVED_AT): Stage2FrozenInventory {
  const frozen = assertFrozenStage2RetrievedAt(retrievedAt);
  const { members, payloads } = assertApprovedStage2Cache(cacheDir);
  const tickers: Stage2InventoryTicker[] = [];
  for (const member of members) {
    const derived = deriveStage2Ticker({
      ticker: member.ticker,
      issuerCik: member.issuerCik,
      rawPayload: payloads.get(member.issuerCik)!,
      retrievedAt: frozen,
    });
    if (!derived.derivationAccepted || !derived.snapshot || !derived.snapshotId) {
      throw new Error(`${member.ticker} derivation was rejected: ${derived.derivationReason ?? "snapshot missing"}`);
    }
    if (derived.snapshotValid && !derived.requiredMetricsReconciled) {
      throw new Error(`${member.ticker} incomplete snapshot cannot be marked valid`);
    }
    tickers.push({
      ticker: derived.ticker,
      issuerCik: derived.issuerCik,
      contentHash: derived.contentHash,
      retrievedAt: frozen,
      snapshotId: derived.snapshotId,
      snapshotValid: derived.snapshotValid,
      requiredMetricsReconciled: derived.requiredMetricsReconciled,
      missingRequiredMetrics: derived.missingRequiredMetrics,
      acceptedMetrics: derived.acceptedMetrics,
      snapshot: derived.snapshot,
    });
  }
  if (tickers.length !== STAGE2_TICKER_COUNT) {
    throw new Error("Stage 2 frozen inventory is not 515 tickers");
  }
  const acceptedMetricWrites = tickers.reduce((sum, row) => sum + row.acceptedMetrics.length, 0);
  const eligibleSnapshots = tickers.filter((row) => row.snapshotValid).length;
  const incompleteSnapshots = tickers.filter((row) => !row.snapshotValid).length;
  return {
    version: "phase12-stage2-derivation-515",
    retrievedAt: frozen,
    tickerCount: tickers.length,
    cikCount: 512,
    acceptedMetricWrites,
    snapshotWrites: tickers.length,
    eligibleSnapshots,
    incompleteSnapshots,
    expectedDerivedTotal: 15 + acceptedMetricWrites,
    expectedSnapshotTotal: 3 + tickers.length,
    preservedDerivedMetrics: 15,
    preservedSnapshots: 3,
    tickers,
  };
}

export function assertStage2InventoryMatchesDerivation(
  inventory: Stage2FrozenInventory,
  cacheDir: string,
) {
  const reproduced = buildStage2FrozenInventory(cacheDir, inventory.retrievedAt);
  if (JSON.stringify(reproduced) !== JSON.stringify(inventory)) {
    throw new Error("Stage 2 frozen inventory does not match cache-only derivation");
  }
  return reproduced;
}

export function writeJsonAtomic(filePath: string, value: unknown) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`);
  if (existsSync(filePath)) unlinkSync(filePath);
  renameSync(tempPath, filePath);
}

export function readStage2Manifest(filePath: string): Stage2ExecutionManifest {
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Stage2ExecutionManifest;
  if (!parsed || (parsed.mode !== "dry-run" && parsed.mode !== "execute")) {
    throw new Error("Stage 2 execution manifest is incomplete or corrupted");
  }
  if (!Array.isArray(parsed.records) || parsed.tickerCount !== STAGE2_TICKER_COUNT) {
    throw new Error("Stage 2 execution manifest is incomplete or corrupted");
  }
  return parsed;
}

function classifyWriteFailure(reason: string | null) {
  const message = redactEvidenceIngestText(reason ?? "stage 2 write failed");
  if (/ambiguous|timeout|hash reconciliation is required/i.test(message)) {
    return { outcome: "AMBIGUOUS" as const, errorCategory: "ambiguous_write", errorMessage: message };
  }
  return { outcome: "REJECTED" as const, errorCategory: "write_rejected", errorMessage: message };
}

function recordFromDerivation(
  derived: ReturnType<typeof deriveStage2Ticker>,
  outcome: Stage2Outcome,
  extras: Partial<Stage2TickerRecord> = {},
): Stage2TickerRecord {
  return {
    ticker: derived.ticker,
    issuerCik: derived.issuerCik,
    inputHash: derived.contentHash,
    retrievedAt: derived.retrievedAt,
    metricCount: derived.acceptedMetrics.length,
    snapshotStatus: derived.snapshot ? (derived.snapshotValid ? "eligible" : "incomplete") : "missing",
    snapshotValid: derived.snapshotValid,
    requiredMetricsReconciled: derived.requiredMetricsReconciled,
    missingRequiredMetrics: derived.missingRequiredMetrics,
    outcome,
    errorCategory: extras.errorCategory ?? null,
    errorMessage: extras.errorMessage ?? null,
    metricsWrite: extras.metricsWrite ?? null,
    snapshotWrite: extras.snapshotWrite ?? null,
  };
}

export async function dryRunStage2(cacheDir: string, retrievedAt = STAGE2_FROZEN_RETRIEVED_AT) {
  const inventory = buildStage2FrozenInventory(cacheDir, retrievedAt);
  return {
    mode: "dry-run" as const,
    retrievedAt: inventory.retrievedAt,
    tickerCount: inventory.tickerCount,
    acceptedMetricWrites: inventory.acceptedMetricWrites,
    snapshotWrites: inventory.snapshotWrites,
    eligibleSnapshots: inventory.eligibleSnapshots,
    incompleteSnapshots: inventory.incompleteSnapshots,
    records: inventory.tickers.map((row) => recordFromDerivation({
      ticker: row.ticker,
      issuerCik: row.issuerCik,
      contentHash: row.contentHash,
      retrievedAt: row.retrievedAt,
      derivationAccepted: true,
      derivationReason: null,
      requiredMetricsReconciled: row.requiredMetricsReconciled,
      snapshotValid: row.snapshotValid,
      missingRequiredMetrics: row.missingRequiredMetrics,
      acceptedMetrics: row.acceptedMetrics,
      snapshot: row.snapshot,
      snapshotId: row.snapshotId,
    }, "ACCEPTED")),
  };
}

export async function executeStage2(input: {
  cacheDir: string;
  writer: Stage2DerivedWriter;
  inventory: Stage2FrozenInventory;
  manifestPath: string;
  retrievedAt?: string;
}) {
  const retrievedAt = assertFrozenStage2RetrievedAt(input.retrievedAt ?? STAGE2_FROZEN_RETRIEVED_AT);
  if (input.inventory.retrievedAt !== retrievedAt) {
    throw new Error("Stage 2 inventory timestamp does not match the frozen retrievedAt");
  }
  const { members, payloads } = assertApprovedStage2Cache(input.cacheDir);
  const allowlist = stage2TickerAllowlist();
  if (members.length !== allowlist.length) {
    throw new Error("Stage 2 execution scope is not 515 tickers");
  }
  const manifest: Stage2ExecutionManifest = {
    mode: "execute",
    retrievedAt,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    tickerCount: STAGE2_TICKER_COUNT,
    records: [],
    stopped: false,
    complete: false,
  };
  writeJsonAtomic(input.manifestPath, manifest);

  const inventoryByTicker = new Map(input.inventory.tickers.map((row) => [row.ticker, row]));
  for (const member of members) {
    const expected = inventoryByTicker.get(member.ticker);
    if (!expected) {
      throw new Error(`Stage 2 inventory is missing ${member.ticker}`);
    }
    const derived = deriveStage2Ticker({
      ticker: member.ticker,
      issuerCik: member.issuerCik,
      rawPayload: payloads.get(member.issuerCik)!,
      retrievedAt,
    });
    if (
      !derived.derivationAccepted
      || !derived.snapshot
      || derived.contentHash !== expected.contentHash
      || JSON.stringify(derived.acceptedMetrics) !== JSON.stringify(expected.acceptedMetrics)
      || JSON.stringify(derived.snapshot) !== JSON.stringify(expected.snapshot)
    ) {
      manifest.records.push(recordFromDerivation(derived, "REJECTED", {
        errorCategory: "inventory_mismatch",
        errorMessage: derived.derivationReason ?? "derived payload does not match the frozen Stage 2 inventory",
      }));
      manifest.stopped = true;
      writeJsonAtomic(input.manifestPath, manifest);
      break;
    }

    try {
      const metricsWrite = derived.acceptedMetrics.length
        ? await input.writer.insertDerivedMetrics(derived.acceptedMetrics)
        : "skipped_no_accepted_metrics";
      const snapshotWrite = await input.writer.insertSnapshot(derived.snapshot);
      const unchanged = (metricsWrite === "unchanged_identical" || metricsWrite === "skipped_no_accepted_metrics")
        && snapshotWrite === "unchanged_identical";
      manifest.records.push(recordFromDerivation(derived, unchanged ? "UNCHANGED" : "ACCEPTED", {
        metricsWrite,
        snapshotWrite,
      }));
      writeJsonAtomic(input.manifestPath, manifest);
    } catch (error) {
      const classified = classifyWriteFailure(error instanceof Error ? error.message : "stage 2 write failed");
      manifest.records.push(recordFromDerivation(derived, classified.outcome, {
        errorCategory: classified.errorCategory,
        errorMessage: classified.errorMessage,
      }));
      manifest.stopped = true;
      writeJsonAtomic(input.manifestPath, manifest);
      break;
    }
  }

  manifest.finishedAt = new Date().toISOString();
  manifest.complete = !manifest.stopped && manifest.records.length === STAGE2_TICKER_COUNT
    && manifest.records.every((row) => row.outcome === "ACCEPTED" || row.outcome === "UNCHANGED");
  writeJsonAtomic(input.manifestPath, manifest);
  return manifest;
}

export function stage2HasUnresolved(records: Stage2TickerRecord[], tickers = stage2TickerAllowlist().map((row) => row.ticker)) {
  return tickers.some((ticker) => !records.some((row) => row.ticker === ticker && (row.outcome === "ACCEPTED" || row.outcome === "UNCHANGED")));
}
