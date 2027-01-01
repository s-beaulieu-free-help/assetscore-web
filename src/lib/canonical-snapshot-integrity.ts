import type { FmpSnapshot } from "./fmp";
import {
  CANONICAL_IDENTITY_MAP_VERSION,
  CANONICAL_METHODOLOGY_VERSION,
  CANONICAL_PARSER_VERSION,
  CANONICAL_RECONCILIATION_VERSION,
  CANONICAL_UNIVERSE_VERSION,
  COMPANYFACTS_PARSER_VERSION,
  REQUIRED_RECONCILED_METRICS,
} from "./canonical-versions";
import type { CanonicalSnapshotIntegrityRecord } from "./canonical-evidence-memory";
import { normalizeCik } from "./security-identity";

export type CanonicalMetricFreshness = {
  status: string;
  scoringEligible: boolean;
  periodEnd: string | null;
  rejectionReason: string | null;
};

export type CanonicalSnapshotMetadata = {
  methodologyVersion: string;
  reconciliationVersion: string;
  identityMapVersion: string;
  parserVersion: string;
  evidenceHash: string;
  metricFreshness: Record<string, CanonicalMetricFreshness>;
  generatedAt: string;
  universeVersion: string;
  issuerCik: string;
  scoringPath: "canonical-stored-data" | "shared-refresh";
  requiredMetricsReconciled: boolean;
};

export type CanonicalSnapshotValidation = {
  accepted: boolean;
  reasons: string[];
};

const PREDECESSOR_XOM = "0000034088";
const CURRENT_XOM = "0002115436";

export function validateCanonicalSnapshot(
  snapshot: Pick<FmpSnapshot, "symbol" | "revenue" | "eps" | "marketCap" | "canonicalMetadata"> | null | undefined,
  expected?: {
    evidenceHash?: string | null;
    issuerCik?: string | null;
    identityMapVersion?: string;
    reconciliationVersion?: string;
    methodologyVersion?: string;
    parserVersion?: string;
  },
): CanonicalSnapshotValidation {
  const reasons: string[] = [];
  const metadata = snapshot?.canonicalMetadata;
  if (!snapshot || !metadata) {
    return { accepted: false, reasons: ["required snapshot metadata is absent"] };
  }
  if (metadata.methodologyVersion !== (expected?.methodologyVersion ?? CANONICAL_METHODOLOGY_VERSION)) {
    reasons.push("methodology version is incompatible");
  }
  if (metadata.reconciliationVersion !== (expected?.reconciliationVersion ?? CANONICAL_RECONCILIATION_VERSION)) {
    reasons.push("reconciliation version is incompatible");
  }
  if (metadata.identityMapVersion !== (expected?.identityMapVersion ?? CANONICAL_IDENTITY_MAP_VERSION)) {
    reasons.push("identity version is stale");
  }
  const allowedParsers = expected?.parserVersion
    ? [expected.parserVersion]
    : [CANONICAL_PARSER_VERSION, COMPANYFACTS_PARSER_VERSION];
  if (!allowedParsers.includes(metadata.parserVersion)) {
    reasons.push("parser version is incompatible");
  }
  if (metadata.universeVersion !== CANONICAL_UNIVERSE_VERSION) {
    reasons.push("universe version is incompatible");
  }
  if (!metadata.evidenceHash) reasons.push("evidence hash is absent");
  if (expected?.evidenceHash && metadata.evidenceHash !== expected.evidenceHash) {
    reasons.push("evidence hash does not match");
  }
  if (!metadata.generatedAt || !Number.isFinite(Date.parse(metadata.generatedAt))) {
    reasons.push("generation timestamp is absent");
  }
  if (metadata.scoringPath !== "canonical-stored-data" && metadata.scoringPath !== "shared-refresh") {
    reasons.push("snapshot was created by a legacy scoring path");
  }
  const issuerCik = normalizeCik(metadata.issuerCik);
  if (!issuerCik) reasons.push("issuer identity is invalid");
  if (expected?.issuerCik && issuerCik !== normalizeCik(expected.issuerCik)) {
    reasons.push("issuer identity does not match");
  }
  if (snapshot.symbol === "XOM" && issuerCik === PREDECESSOR_XOM) {
    reasons.push("snapshot contains an invalid predecessor identity");
  }
  if (snapshot.symbol === "XOM" && issuerCik && issuerCik !== CURRENT_XOM) {
    reasons.push("snapshot issuer identity is not current XOM");
  }
  if (!metadata.requiredMetricsReconciled) reasons.push("required metrics were not reconciled");
  for (const metric of REQUIRED_RECONCILED_METRICS) {
    const freshness = metadata.metricFreshness[metric];
    if (!freshness) {
      reasons.push(`required metric ${metric} was not reconciled`);
      continue;
    }
    if (freshness.status === "STALE") reasons.push(`required metric ${metric} is stale`);
    if (!freshness.scoringEligible && metricValuePresent(snapshot, metric)) {
      reasons.push(`required metric ${metric} is rejected but still present`);
    }
  }
  return { accepted: reasons.length === 0, reasons };
}

function metricValuePresent(
  snapshot: Pick<FmpSnapshot, "revenue" | "eps" | "marketCap">,
  metric: string,
) {
  if (metric === "annual_revenue") return snapshot.revenue != null;
  if (metric === "annual_diluted_eps") return snapshot.eps != null;
  if (metric === "shares_outstanding") return snapshot.marketCap != null;
  return false;
}

export function scoreEligibleCanonicalSnapshot(snapshot: FmpSnapshot | null | undefined) {
  return validateCanonicalSnapshot(snapshot).accepted;
}

export function canonicalSnapshotMetadata(input: {
  issuerCik: string | null;
  evidenceHash: string | null;
  scoringPath: CanonicalSnapshotMetadata["scoringPath"];
  generatedAt?: string;
  reconciliation: Array<{ metric: string; status: string; scoringEligible: boolean; periodEnd?: string | null; selected?: { periodEnd?: string | null } | null; selectionReason?: string | null }>;
}): CanonicalSnapshotMetadata | null {
  if (!input.issuerCik || !input.evidenceHash) return null;
  const metricFreshness = Object.fromEntries(input.reconciliation.map((row) => [row.metric, {
    status: row.status,
    scoringEligible: row.scoringEligible,
    periodEnd: row.periodEnd ?? row.selected?.periodEnd ?? null,
    rejectionReason: row.scoringEligible ? null : (row.selectionReason ?? row.status),
  }]));
  return {
    methodologyVersion: CANONICAL_METHODOLOGY_VERSION,
    reconciliationVersion: CANONICAL_RECONCILIATION_VERSION,
    identityMapVersion: CANONICAL_IDENTITY_MAP_VERSION,
    parserVersion: CANONICAL_PARSER_VERSION,
    evidenceHash: input.evidenceHash,
    metricFreshness,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    universeVersion: CANONICAL_UNIVERSE_VERSION,
    issuerCik: input.issuerCik,
    scoringPath: input.scoringPath,
    requiredMetricsReconciled: REQUIRED_RECONCILED_METRICS.every((metric) => Boolean(metricFreshness[metric])),
  };
}

export function canonicalSnapshotMetadataFromPersisted(record: CanonicalSnapshotIntegrityRecord): CanonicalSnapshotMetadata {
  return {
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
  };
}
