import {
  deriveCanonicalIssuerEvidence,
  type CanonicalDerivationInput,
  type CanonicalDerivationResult,
} from "./canonical-derivation";
import {
  MemoryEvidenceStore,
  type CanonicalSnapshotIntegrityRecord,
} from "./canonical-evidence-memory";
import type { CanonicalEvidenceStore, DerivedCanonicalMetric } from "./canonical-evidence-store";
import { canonicalSnapshotMetadata, validateCanonicalSnapshot } from "./canonical-snapshot-integrity";
import {
  CANONICAL_IDENTITY_MAP_VERSION,
  CANONICAL_METHODOLOGY_VERSION,
  CANONICAL_RECONCILIATION_VERSION,
  CANONICAL_UNIVERSE_VERSION,
  COMPANYFACTS_PARSER_VERSION,
  REQUIRED_RECONCILED_METRICS,
} from "./canonical-versions";
import { normalizeAssetScoreTicker, normalizeCik } from "./security-identity";

export type CanonicalPersistenceResult = {
  accepted: boolean;
  reason: string | null;
  derivation: CanonicalDerivationResult;
  metricsWrite: "inserted" | "unchanged_identical" | "conflict_preserved" | "rejected" | "store_failure" | null;
  snapshotWrite: "inserted" | "unchanged_identical" | "conflict_preserved" | "rejected" | "store_failure" | null;
  snapshot: CanonicalSnapshotIntegrityRecord | null;
  snapshotValid: boolean;
};

function rejected(derivation: CanonicalDerivationResult, reason: string): CanonicalPersistenceResult {
  return {
    accepted: false,
    reason,
    derivation,
    metricsWrite: null,
    snapshotWrite: null,
    snapshot: null,
    snapshotValid: false,
  };
}

function localStore(store: CanonicalEvidenceStore | MemoryEvidenceStore | null | undefined): MemoryEvidenceStore | null {
  if (!store) return null;
  if (store.kind === "database") return null;
  return store instanceof MemoryEvidenceStore ? store : null;
}

export function phase11ObservationIdFromDerivationRef(ref: string) {
  const parts = ref.split("|");
  if (parts.length < 9) return null;
  return [parts[0], parts[1], parts[2], parts[3], parts[4], parts[5], parts[6], parts[7], "[]"].join("|");
}

export function validateDerivedMetricForPersistence(
  metric: DerivedCanonicalMetric,
  derivation: CanonicalDerivationResult,
) {
  if (!derivation.accepted || !derivation.integrity.accepted) return "unverified derivation cannot be persisted";
  if (metric.issuerCik !== derivation.issuerCik) return "derived metric CIK does not match the issuer";
  if (metric.ticker !== derivation.ticker) return "derived metric ticker does not match the issuer";
  if (metric.evidenceHash !== derivation.evidenceHash) return "derived metric evidence hash does not match";
  if (metric.reconciliationVersion !== CANONICAL_RECONCILIATION_VERSION) return "reconciliation version is incompatible";
  if (metric.identityVersion !== CANONICAL_IDENTITY_MAP_VERSION) return "identity version is stale";
  if (!metric.parserVersion) return "parser version is required";
  if (metric.scoringEligible) {
    if (metric.value == null || !Number.isFinite(metric.value)) return "scoring-eligible metric is missing a reproducible value";
    if (!metric.sourceObservationRefs.length) return "scoring-eligible metric is missing source observation references";
    if (metric.status === "STALE" || metric.status === "CONFLICTING" || metric.status === "REVIEW_REQUIRED") {
      return "unsupported or stale values cannot be persisted as scoring-eligible";
    }
    const known = new Set([
      ...derivation.observations.map((row) => row.observationRef),
      ...derivation.quarters.flatMap((row) => row.sourceObservationRefs),
    ]);
    if (metric.sourceObservationRefs.some((ref) => !known.has(ref))) {
      return "derived metric references a missing source observation";
    }
    if (metric.sourceObservationRefs.some((ref) => !ref.startsWith(`${metric.issuerCik}|${metric.evidenceHash}|`))) {
      return "derived metric source observation hash or CIK does not match";
    }
  } else if (metric.value != null && metric.status === "ACCEPTED") {
    return "rejected metric cannot retain an accepted value";
  }
  if (metric.sourceObservationRefs.some((ref) => ref.includes("filing") || ref.startsWith("filing:"))) {
    return "filing evidence cannot be persisted as a scoring source";
  }
  return null;
}

export function buildCanonicalSnapshotIntegrityRecord(
  derivation: CanonicalDerivationResult,
  generatedAt: string,
): CanonicalSnapshotIntegrityRecord | null {
  if (!derivation.issuerCik || !derivation.evidenceHash) return null;
  const metadata = canonicalSnapshotMetadata({
    issuerCik: derivation.issuerCik,
    evidenceHash: derivation.evidenceHash,
    scoringPath: "canonical-stored-data",
    generatedAt,
    reconciliation: derivation.reconciliation,
  });
  if (!metadata) return null;
  const requiredComplete = REQUIRED_RECONCILED_METRICS.every((metric) => {
    const row = derivation.metrics.find((item) => item.metric === metric);
    return Boolean(row?.scoringEligible && row.value != null && row.sourceObservationRefs.length);
  });
  return {
    snapshotId: [
      derivation.issuerCik,
      derivation.ticker,
      derivation.evidenceHash,
      metadata.reconciliationVersion,
      metadata.identityMapVersion,
      COMPANYFACTS_PARSER_VERSION,
    ].join("|"),
    ticker: derivation.ticker,
    issuerCik: derivation.issuerCik,
    methodologyVersion: metadata.methodologyVersion,
    reconciliationVersion: metadata.reconciliationVersion,
    identityMapVersion: metadata.identityMapVersion,
    parserVersion: COMPANYFACTS_PARSER_VERSION,
    evidenceHash: metadata.evidenceHash,
    universeVersion: metadata.universeVersion,
    scoringPath: metadata.scoringPath,
    generatedAt: metadata.generatedAt,
    metricFreshness: metadata.metricFreshness,
    requiredMetricsReconciled: requiredComplete,
  };
}

export function snapshotRecordIsValid(record: CanonicalSnapshotIntegrityRecord | null, derivation: CanonicalDerivationResult) {
  if (!record || !derivation.accepted || !derivation.integrity.accepted) return false;
  if (!record.requiredMetricsReconciled) return false;
  if (record.parserVersion !== COMPANYFACTS_PARSER_VERSION) return false;
  if (derivation.metrics.some((row) => row.scoringEligible && row.parserVersion !== record.parserVersion)) return false;
  if (derivation.filingExclusions.some((row) => row.scoringEligible)) return false;
  const revenue = derivation.metrics.find((row) => row.metric === "annual_revenue");
  const eps = derivation.metrics.find((row) => row.metric === "annual_diluted_eps");
  const shares = derivation.metrics.find((row) => row.metric === "shares_outstanding");
  const validation = validateCanonicalSnapshot({
    symbol: derivation.ticker,
    revenue: revenue?.scoringEligible ? revenue.value : null,
    eps: eps?.scoringEligible ? eps.value : null,
    marketCap: shares?.scoringEligible ? shares.value : null,
    canonicalMetadata: {
      methodologyVersion: record.methodologyVersion,
      reconciliationVersion: record.reconciliationVersion,
      identityMapVersion: record.identityMapVersion,
      parserVersion: record.parserVersion,
      evidenceHash: record.evidenceHash,
      metricFreshness: record.metricFreshness,
      generatedAt: record.generatedAt,
      universeVersion: record.universeVersion,
      issuerCik: record.issuerCik,
      scoringPath: record.scoringPath,
      requiredMetricsReconciled: record.requiredMetricsReconciled,
    },
  }, {
    evidenceHash: derivation.evidenceHash,
    issuerCik: derivation.issuerCik,
    parserVersion: COMPANYFACTS_PARSER_VERSION,
  });
  return validation.accepted && REQUIRED_RECONCILED_METRICS.every((metric) => record.metricFreshness[metric]?.scoringEligible);
}

export function persistCanonicalDerivation(input: {
  derivation: CanonicalDerivationResult;
  store: CanonicalEvidenceStore | MemoryEvidenceStore;
  expectedHash?: string | null;
  generatedAt: string;
}): CanonicalPersistenceResult {
  const store = localStore(input.store);
  if (!store) return rejected(input.derivation, "production database writes are blocked");
  if (!input.derivation.accepted || !input.derivation.integrity.accepted) {
    return rejected(input.derivation, input.derivation.reason ?? "unverified derivation cannot be persisted");
  }
  if (input.expectedHash && input.expectedHash !== input.derivation.evidenceHash) {
    return rejected(input.derivation, "evidence hash does not match the verified source");
  }
  if (!input.derivation.issuerCik || !normalizeCik(input.derivation.issuerCik)) {
    return rejected(input.derivation, "issuer CIK is missing");
  }
  const stored = store.readCompanyfacts(input.derivation.issuerCik);
  if (stored.status !== "ok" || !stored.value) {
    return rejected(input.derivation, "unverified source evidence cannot be persisted");
  }
  if (stored.value.contentHash !== input.derivation.evidenceHash) {
    return rejected(input.derivation, "stored evidence hash does not match the derived metrics");
  }
  if (stored.value.issuerCik !== input.derivation.issuerCik) {
    return rejected(input.derivation, "stored issuer CIK does not match the derived metrics");
  }
  const storedObservations = store.readCompanyfactsObservations(input.derivation.issuerCik);
  if (storedObservations.status !== "ok" || !storedObservations.value?.length) {
    return rejected(input.derivation, "verified source observations are missing");
  }
  const observationKeys = new Set(storedObservations.value.map((row) => [
    row.issuerCik,
    row.contentHash,
    row.taxonomy,
    row.concept,
    row.unit,
    row.periodStart ?? "",
    row.periodEnd,
    row.accession ?? "",
    String(row.value),
  ].join("|")));
  for (const metric of input.derivation.metrics.filter((row) => row.scoringEligible)) {
    if (metric.sourceObservationRefs.some((ref) => !observationKeys.has(ref))) {
      return rejected(input.derivation, "derived metric source observation is missing or mismatched");
    }
  }
  if (input.derivation.filingExclusions.some((row) => row.scoringEligible)) {
    return rejected(input.derivation, "review-required filing evidence cannot be promoted to scoring eligibility");
  }
  for (const metric of input.derivation.metrics) {
    const issue = validateDerivedMetricForPersistence(metric, input.derivation);
    if (issue) return rejected(input.derivation, issue);
  }

  const metricsWrite = store.writeDerivedMetrics(input.derivation.metrics);
  if (metricsWrite.status === "conflict_preserved" || metricsWrite.status === "rejected" || metricsWrite.status === "store_failure") {
    return {
      accepted: false,
      reason: metricsWrite.reason,
      derivation: input.derivation,
      metricsWrite: metricsWrite.status,
      snapshotWrite: null,
      snapshot: null,
      snapshotValid: false,
    };
  }

  const snapshot = buildCanonicalSnapshotIntegrityRecord(input.derivation, input.generatedAt);
  if (!snapshot) return rejected(input.derivation, "snapshot integrity record could not be built");
  const snapshotValid = snapshotRecordIsValid(snapshot, input.derivation);
  if (snapshot.requiredMetricsReconciled && !snapshotValid) {
    return rejected(input.derivation, "incomplete or inconsistent snapshot cannot be marked valid");
  }
  const snapshotWrite = store.writeSnapshotIntegrity(snapshot);
  if (snapshotWrite.status === "conflict_preserved" || snapshotWrite.status === "rejected" || snapshotWrite.status === "store_failure") {
    return {
      accepted: false,
      reason: snapshotWrite.reason,
      derivation: input.derivation,
      metricsWrite: metricsWrite.status,
      snapshotWrite: snapshotWrite.status,
      snapshot,
      snapshotValid: false,
    };
  }

  return {
    accepted: true,
    reason: null,
    derivation: input.derivation,
    metricsWrite: metricsWrite.status,
    snapshotWrite: snapshotWrite.status,
    snapshot,
    snapshotValid,
  };
}

export function storeVerifiedCompanyfactsForPersistence(
  store: CanonicalEvidenceStore | MemoryEvidenceStore,
  input: { issuerCik: string; ticker: string; rawPayload: string; expectedHash: string; retrievedAt: string },
) {
  const local = localStore(store);
  if (!local) return { status: "rejected" as const, reason: "production database writes are blocked" };
  return local.writeCompanyfacts({
    issuerCik: input.issuerCik,
    sourceUrl: `local://companyfacts/${input.ticker}`,
    retrievedAt: input.retrievedAt,
    sourceIdentity: input.issuerCik,
    rawPayload: input.rawPayload,
    contentHash: input.expectedHash,
  });
}

export function deriveAndPersistCanonicalEvidence(
  input: CanonicalDerivationInput,
  store: CanonicalEvidenceStore | MemoryEvidenceStore,
) {
  if (input.rawPayload && input.expectedHash && input.issuerCik) {
    const stored = storeVerifiedCompanyfactsForPersistence(store, {
      issuerCik: input.issuerCik,
      ticker: input.ticker,
      rawPayload: input.rawPayload,
      expectedHash: input.expectedHash,
      retrievedAt: input.retrievedAt,
    });
    if (stored.status !== "inserted" && stored.status !== "unchanged_identical") {
      const derivation = deriveCanonicalIssuerEvidence(input);
      return rejected(derivation, stored.reason);
    }
  }
  const derivation = deriveCanonicalIssuerEvidence(input);
  return persistCanonicalDerivation({
    derivation,
    store,
    expectedHash: input.expectedHash,
    generatedAt: input.retrievedAt,
  });
}

export function derivedMetricWriterPayload(metrics: DerivedCanonicalMetric[]) {
  return metrics.map((metric) => ({
    derived_id: [
      metric.issuerCik,
      metric.ticker,
      metric.metric,
      metric.evidenceHash,
      metric.reconciliationVersion,
      metric.identityVersion,
      metric.parserVersion,
    ].join("|"),
    issuer_cik: metric.issuerCik,
    ticker: normalizeAssetScoreTicker(metric.ticker),
    metric: metric.metric,
    metric_value: metric.value,
    period_end: metric.periodEnd,
    reconciliation_status: metric.status,
    scoring_eligible: metric.scoringEligible,
    rejection_reason: metric.rejectionReason,
    source_observation_refs: metric.sourceObservationRefs,
    reconciliation_version: metric.reconciliationVersion,
    identity_version: metric.identityVersion,
    parser_version: metric.parserVersion,
    evidence_hash: metric.evidenceHash,
    validated_at: metric.validatedAt,
  }));
}

export function snapshotWriterPayload(record: CanonicalSnapshotIntegrityRecord) {
  return {
    snapshot_id: record.snapshotId,
    ticker: record.ticker,
    issuer_cik: record.issuerCik,
    methodology_version: record.methodologyVersion,
    reconciliation_version: record.reconciliationVersion,
    identity_map_version: record.identityMapVersion,
    parser_version: record.parserVersion,
    evidence_hash: record.evidenceHash,
    universe_version: record.universeVersion,
    scoring_path: record.scoringPath,
    generated_at: record.generatedAt,
    metric_freshness: record.metricFreshness,
    required_metrics_reconciled: record.requiredMetricsReconciled,
  };
}

export const DERIVED_METRIC_WRITER_VERSIONS = {
  methodologyVersion: CANONICAL_METHODOLOGY_VERSION,
  reconciliationVersion: CANONICAL_RECONCILIATION_VERSION,
  identityMapVersion: CANONICAL_IDENTITY_MAP_VERSION,
  parserVersion: COMPANYFACTS_PARSER_VERSION,
  universeVersion: CANONICAL_UNIVERSE_VERSION,
};
