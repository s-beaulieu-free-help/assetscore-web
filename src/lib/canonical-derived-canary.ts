import {
  companyfactsObservationRef,
  deriveReconciledIssuerEvidence,
  loadReconciledCompanyfactsFixture,
  RECONCILED_COMPANYFACTS_EVIDENCE,
} from "./canonical-derivation";
import {
  buildCanonicalSnapshotIntegrityRecord,
  derivedMetricWriterPayload,
  persistCanonicalDerivation,
  snapshotWriterPayload,
  storeVerifiedCompanyfactsForPersistence,
} from "./canonical-derived-persistence";
import { MemoryEvidenceStore } from "./canonical-evidence-memory";
import { extractCompanyfactsObservations, type CompanyfactsObservation } from "./canonical-evidence-store";
import { COMPANYFACTS_PARSER_VERSION } from "./canonical-versions";

export const DERIVED_CANARY_RETRIEVED_AT = "2026-12-30T00:00:00.000Z";
export const DERIVED_CANARY_TICKERS = ["CAT", "ORCL", "ACN"] as const;
export type DerivedCanaryTicker = (typeof DERIVED_CANARY_TICKERS)[number];

export type DerivedCanaryWriterMetric = ReturnType<typeof derivedMetricWriterPayload>[number];
export type DerivedCanaryWriterSnapshot = ReturnType<typeof snapshotWriterPayload>;

export type DerivedCanaryIssuerPayload = {
  ticker: DerivedCanaryTicker;
  issuerCik: string;
  evidenceHash: string;
  observationCount: number;
  retrievedAt: string;
  acceptedMetrics: DerivedCanaryWriterMetric[];
  rejectedMetrics: Array<{
    metric: string;
    status: string;
    scoringEligible: false;
    rejectionReason: string | null;
    value: null;
  }>;
  snapshot: DerivedCanaryWriterSnapshot;
  snapshotValid: boolean;
  referencedObservations: CompanyfactsObservation[];
  expectedMetricCount: number;
  expectedSnapshotRequired: boolean;
};

export function observationIdFromDerivationRef(ref: string) {
  const parts = ref.split("|");
  if (parts.length < 9) return null;
  return [parts[0], parts[1], parts[2], parts[3], parts[4], parts[5], parts[6], parts[7], "[]"].join("|");
}

export function companyfactsWriterObservation(row: CompanyfactsObservation) {
  return {
    issuer_cik: row.issuerCik,
    ticker: row.ticker,
    accession: row.accession,
    taxonomy: row.taxonomy,
    concept: row.concept,
    unit: row.unit,
    numeric_value: String(row.value),
    scale: row.scale,
    decimals: row.decimals,
    period_start: row.periodStart,
    period_end: row.periodEnd,
    filed: row.filed,
    form: row.form,
    dimensions: row.dimensions,
    parser_version: row.parserVersion,
    observation_status: row.observationStatus,
    rejection_reason: row.rejectionReason,
  };
}

export function buildDerivedCanaryIssuerPayload(
  ticker: DerivedCanaryTicker,
  retrievedAt = DERIVED_CANARY_RETRIEVED_AT,
): DerivedCanaryIssuerPayload {
  const fixture = RECONCILED_COMPANYFACTS_EVIDENCE.find((row) => row.ticker === ticker);
  if (!fixture) throw new Error(`reconciled fixture is missing for ${ticker}`);
  const loaded = loadReconciledCompanyfactsFixture(fixture.issuerCik);
  if (!loaded) throw new Error(`reconciled Companyfacts fixture failed hash verification for ${ticker}`);
  const derivation = deriveReconciledIssuerEvidence(ticker, retrievedAt);
  if (!derivation.accepted) throw new Error(derivation.reason ?? `${ticker} derivation was rejected`);

  const store = new MemoryEvidenceStore();
  const stored = storeVerifiedCompanyfactsForPersistence(store, {
    issuerCik: loaded.issuerCik,
    ticker,
    rawPayload: loaded.rawPayload,
    expectedHash: loaded.contentHash,
    retrievedAt,
  });
  if (stored.status !== "inserted" && stored.status !== "unchanged_identical") {
    throw new Error(stored.reason ?? `${ticker} local evidence store rejected the fixture`);
  }
  const persisted = persistCanonicalDerivation({
    derivation,
    store,
    expectedHash: loaded.contentHash,
    generatedAt: retrievedAt,
  });
  if (!persisted.accepted || !persisted.snapshot) {
    throw new Error(persisted.reason ?? `${ticker} local persistence contract rejected the derivation`);
  }

  const accepted = derivation.metrics.filter((row) => row.scoringEligible);
  const observations = extractCompanyfactsObservations({
    issuerCik: loaded.issuerCik,
    ticker,
    payload: JSON.parse(loaded.rawPayload),
    contentHash: loaded.contentHash,
    parserVersion: COMPANYFACTS_PARSER_VERSION,
  });
  const byRef = new Map(observations.map((row) => [companyfactsObservationRef({
    issuerCik: row.issuerCik,
    contentHash: row.contentHash,
    taxonomy: row.taxonomy,
    concept: row.concept,
    unit: row.unit,
    periodStart: row.periodStart,
    periodEnd: row.periodEnd,
    accession: row.accession,
    value: row.value,
  }), row]));
  const referenced = new Map<string, CompanyfactsObservation>();
  for (const metric of accepted) {
    for (const ref of metric.sourceObservationRefs) {
      const source = byRef.get(ref);
      if (!source) throw new Error(`${ticker} ${metric.metric} references a missing source observation`);
      referenced.set(observationIdFromDerivationRef(ref) ?? ref, source);
    }
  }

  const snapshot = buildCanonicalSnapshotIntegrityRecord(derivation, retrievedAt);
  if (!snapshot) throw new Error(`${ticker} snapshot integrity record could not be built`);

  return {
    ticker,
    issuerCik: loaded.issuerCik,
    evidenceHash: loaded.contentHash,
    observationCount: loaded.observationCount,
    retrievedAt,
    acceptedMetrics: derivedMetricWriterPayload(accepted),
    rejectedMetrics: derivation.metrics
      .filter((row) => !row.scoringEligible)
      .map((row) => ({
        metric: row.metric,
        status: row.status,
        scoringEligible: false as const,
        rejectionReason: row.rejectionReason,
        value: null,
      })),
    snapshot: snapshotWriterPayload(snapshot),
    snapshotValid: persisted.snapshotValid,
    referencedObservations: [...referenced.values()],
    expectedMetricCount: accepted.length,
    expectedSnapshotRequired: snapshot.requiredMetricsReconciled,
  };
}

export function buildDerivedCanaryPayloads(retrievedAt = DERIVED_CANARY_RETRIEVED_AT) {
  return DERIVED_CANARY_TICKERS.map((ticker) => buildDerivedCanaryIssuerPayload(ticker, retrievedAt));
}
