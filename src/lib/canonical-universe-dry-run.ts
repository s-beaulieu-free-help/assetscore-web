import { currentIssuerCikIndex, lookupMappedIssuerCik } from "./issuer-cik-map";
import {
  ingestCompanyfactsEvidence,
  type CompanyfactsIngestInput,
  type EvidenceIngestItemResult,
  type IngestIdentityResolver,
} from "./canonical-evidence-ingest";
import { deriveCanonicalIssuerEvidence, type CanonicalDerivationResult } from "./canonical-derivation";
import {
  buildCanonicalSnapshotIntegrityRecord,
  snapshotRecordIsValid,
} from "./canonical-derived-persistence";
import { extractCompanyfactsObservations, rawContentHash } from "./canonical-evidence-store";
import { COMPANYFACTS_PARSER_VERSION, REQUIRED_RECONCILED_METRICS } from "./canonical-versions";
import {
  identityAllowsFilingEvidence,
  normalizeAssetScoreTicker,
  normalizeCik,
  resolveSecurityIdentity,
} from "./security-identity";

export const UNIVERSE_DRY_RUN_SEC_INTERVAL_MS = 200;
export const PRODUCTION_COMPANYFACTS_PRESENT = [
  { ticker: "CAT", issuerCik: "0000018230" },
  { ticker: "ORCL", issuerCik: "0001341439" },
  { ticker: "ACN", issuerCik: "0001467373" },
] as const;

export type UniverseMember = {
  ticker: string;
  issuerCik: string;
};

export type UniverseDryRunIssuerResult = {
  ticker: string;
  issuerCik: string;
  fetchStatus: "cached" | "fetched" | "failed" | "skipped";
  contentHash: string | null;
  observationCount: number;
  ingestStatus: EvidenceIngestItemResult["status"] | null;
  ingestReason: string | null;
  derivationAccepted: boolean;
  derivationReason: string | null;
  derivedMetricCount: number;
  scoringEligibleMetricCount: number;
  requiredMetricsReconciled: boolean;
  snapshotValid: boolean;
  missingRequiredMetrics: string[];
  rejectedOrStaleMetrics: Array<{ metric: string; status: string; reason: string | null }>;
};

export function publishedUniverseMembers(): UniverseMember[] {
  const index = currentIssuerCikIndex();
  if (!index.accepted) {
    throw new Error(index.reason ?? "issuer CIK map is unavailable");
  }
  return [...index.byTicker.entries()]
    .map(([ticker, issuerCik]) => ({ ticker, issuerCik }))
    .sort((left, right) => left.ticker.localeCompare(right.ticker));
}

export function remainingUniverseMembers(
  members: UniverseMember[] = publishedUniverseMembers(),
  present: ReadonlyArray<{ ticker: string; issuerCik: string }> = PRODUCTION_COMPANYFACTS_PRESENT,
) {
  const presentKeys = new Set(present.map((row) => `${row.ticker}|${row.issuerCik}`));
  return members.filter((row) => !presentKeys.has(`${row.ticker}|${row.issuerCik}`));
}

export function uniqueIssuerCiks(members: UniverseMember[]) {
  return [...new Set(members.map((row) => row.issuerCik))].sort();
}

export const SHARED_CIK_TICKER_PAIRS = [
  ["FOX", "FOXA"],
  ["GOOG", "GOOGL"],
  ["NWS", "NWSA"],
] as const;

export const PRESERVED_PRODUCTION_CIKS = ["0000018230", "0001341439", "0001467373"] as const;

export function remainingUniqueIssuerCiks(
  members: UniverseMember[] = remainingUniverseMembers(),
) {
  return uniqueIssuerCiks(members);
}

export function tickersForIssuerCik(
  issuerCik: string,
  members: UniverseMember[] = publishedUniverseMembers(),
) {
  return members.filter((row) => row.issuerCik === issuerCik).map((row) => row.ticker).sort();
}

export function uniqueCikObservationCount(
  issuers: Array<{ issuerCik: string; observationCount: number }>,
) {
  const byCik = new Map<string, number>();
  for (const row of issuers) {
    const existing = byCik.get(row.issuerCik);
    if (existing != null && existing !== row.observationCount) {
      throw new Error("shared-CIK observation counts do not match");
    }
    byCik.set(row.issuerCik, row.observationCount);
  }
  return [...byCik.values()].reduce((sum, count) => sum + count, 0);
}

export function universeIdentityResolver(): IngestIdentityResolver {
  return (ticker, issuerCik) => {
    const normalizedTicker = normalizeAssetScoreTicker(ticker);
    const cik = normalizeCik(issuerCik);
    const mapped = lookupMappedIssuerCik(normalizedTicker);
    if (!normalizedTicker || !cik || !mapped || mapped !== cik) return null;
    const identity = resolveSecurityIdentity(normalizedTicker, cik);
    if (!identityAllowsFilingEvidence(identity)) {
      return {
        cik,
        validationStatus: identity.validationStatus,
        listedSecurityClass: identity.listedSecurityClass,
        shareClassIdentifier: identity.shareClassIdentifier,
      };
    }
    const identityCik = normalizeCik(identity.cik) ?? cik;
    if (identityCik !== cik) return null;
    return {
      cik,
      validationStatus: identity.validationStatus,
      listedSecurityClass: identity.listedSecurityClass,
      shareClassIdentifier: identity.shareClassIdentifier,
    };
  };
}

export function estimateUniverseFetchSeconds(uniqueCikCount: number, intervalMs = UNIVERSE_DRY_RUN_SEC_INTERVAL_MS) {
  return Math.ceil((Math.max(uniqueCikCount, 0) * intervalMs) / 1000);
}

function missingRequiredMetrics(derivation: CanonicalDerivationResult) {
  return REQUIRED_RECONCILED_METRICS.filter((metric) => {
    const row = derivation.metrics.find((item) => item.metric === metric);
    return !(row?.scoringEligible && row.value != null && row.sourceObservationRefs.length);
  });
}

function rejectedOrStaleMetrics(derivation: CanonicalDerivationResult) {
  return derivation.metrics
    .filter((row) => !row.scoringEligible || row.status === "STALE" || row.status === "CONFLICTING" || row.status === "REVIEW_REQUIRED")
    .map((row) => ({
      metric: row.metric,
      status: row.status,
      reason: row.rejectionReason,
    }));
}

export async function dryRunUniverseIssuer(input: {
  ticker: string;
  issuerCik: string;
  rawPayload: string;
  sourceUrl: string;
  retrievedAt: string;
  fetchStatus: UniverseDryRunIssuerResult["fetchStatus"];
}): Promise<UniverseDryRunIssuerResult> {
  const ticker = normalizeAssetScoreTicker(input.ticker);
  const issuerCik = normalizeCik(input.issuerCik);
  if (!ticker || !issuerCik) {
    return {
      ticker: input.ticker,
      issuerCik: input.issuerCik,
      fetchStatus: input.fetchStatus,
      contentHash: null,
      observationCount: 0,
      ingestStatus: "rejected",
      ingestReason: "issuer identity is malformed",
      derivationAccepted: false,
      derivationReason: "issuer identity is malformed",
      derivedMetricCount: 0,
      scoringEligibleMetricCount: 0,
      requiredMetricsReconciled: false,
      snapshotValid: false,
      missingRequiredMetrics: [...REQUIRED_RECONCILED_METRICS],
      rejectedOrStaleMetrics: [],
    };
  }

  const mapped = lookupMappedIssuerCik(ticker);
  if (mapped !== issuerCik) {
    return {
      ticker,
      issuerCik,
      fetchStatus: input.fetchStatus,
      contentHash: rawContentHash(input.rawPayload),
      observationCount: 0,
      ingestStatus: "rejected",
      ingestReason: "ticker CIK does not match the bundled identity map",
      derivationAccepted: false,
      derivationReason: "ticker CIK does not match the bundled identity map",
      derivedMetricCount: 0,
      scoringEligibleMetricCount: 0,
      requiredMetricsReconciled: false,
      snapshotValid: false,
      missingRequiredMetrics: [...REQUIRED_RECONCILED_METRICS],
      rejectedOrStaleMetrics: [],
    };
  }

  const contentHash = rawContentHash(input.rawPayload);
  const ingestInput: CompanyfactsIngestInput = {
    issuerCik,
    ticker,
    rawPayload: input.rawPayload,
    sourceUrl: input.sourceUrl,
    retrievedAt: input.retrievedAt,
    sourceIdentity: issuerCik,
    expectedHash: contentHash,
  };
  const ingest = await ingestCompanyfactsEvidence(ingestInput, {
    execute: false,
    identityResolver: universeIdentityResolver(),
  });
  let observations: ReturnType<typeof extractCompanyfactsObservations> = [];
  try {
    observations = extractCompanyfactsObservations({
      issuerCik,
      ticker,
      payload: JSON.parse(input.rawPayload),
      contentHash,
      parserVersion: COMPANYFACTS_PARSER_VERSION,
    });
  } catch {
    observations = [];
  }
  const derivation = deriveCanonicalIssuerEvidence({
    ticker,
    issuerCik,
    rawPayload: input.rawPayload,
    expectedHash: contentHash,
    retrievedAt: input.retrievedAt,
  });
  const snapshot = derivation.accepted
    ? buildCanonicalSnapshotIntegrityRecord(derivation, input.retrievedAt)
    : null;
  const snapshotValid = snapshotRecordIsValid(snapshot, derivation);
  return {
    ticker,
    issuerCik,
    fetchStatus: input.fetchStatus,
    contentHash,
    observationCount: observations.length,
    ingestStatus: ingest.status,
    ingestReason: ingest.reason,
    derivationAccepted: derivation.accepted,
    derivationReason: derivation.reason,
    derivedMetricCount: derivation.metrics.length,
    scoringEligibleMetricCount: derivation.metrics.filter((row) => row.scoringEligible).length,
    requiredMetricsReconciled: snapshot?.requiredMetricsReconciled === true,
    snapshotValid,
    missingRequiredMetrics: missingRequiredMetrics(derivation),
    rejectedOrStaleMetrics: rejectedOrStaleMetrics(derivation),
  };
}
