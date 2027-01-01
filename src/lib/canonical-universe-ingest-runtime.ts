import {
  ingestCompanyfactsEvidence,
  retryCanaryWriteAfterHashReconciliation,
  type CompanyfactsIngestInput,
  type EvidenceHashReconciler,
  type EvidenceIngestItemResult,
} from "./canonical-evidence-ingest";
import type { EvidenceWriter } from "./canonical-evidence-ingest-writer";
import { deriveCanonicalIssuerEvidence } from "./canonical-derivation";
import {
  buildCanonicalSnapshotIntegrityRecord,
  derivedMetricWriterPayload,
  snapshotRecordIsValid,
  snapshotWriterPayload,
} from "./canonical-derived-persistence";
import { extractCompanyfactsObservations, rawContentHash } from "./canonical-evidence-store";
import {
  PRESERVED_PRODUCTION_CIKS,
  publishedUniverseMembers,
  remainingUniqueIssuerCiks,
  remainingUniverseMembers,
  tickersForIssuerCik,
  universeIdentityResolver,
  type UniverseMember,
} from "./canonical-universe-dry-run";
import { lookupMappedIssuerCik } from "./issuer-cik-map";
import { COMPANYFACTS_PARSER_VERSION } from "./canonical-versions";
import { normalizeAssetScoreTicker, normalizeCik } from "./security-identity";

export const FULL_UNIVERSE_BATCH_SIZE = 8;
export const FULL_UNIVERSE_CONCURRENCY = 1;
export const FULL_UNIVERSE_MISSING_CIK_COUNT = 512;
export const FULL_UNIVERSE_MISSING_TICKER_COUNT = 515;

export function fullUniverseMissingCikAllowlist(
  members: UniverseMember[] = remainingUniverseMembers(),
) {
  const allowlist = remainingUniqueIssuerCiks(members);
  if (members.length !== FULL_UNIVERSE_MISSING_TICKER_COUNT) {
    throw new Error("full-universe remaining ticker count is not 515");
  }
  if (allowlist.length !== FULL_UNIVERSE_MISSING_CIK_COUNT) {
    throw new Error("full-universe missing CIK count is not 512");
  }
  const preserved = new Set<string>(PRESERVED_PRODUCTION_CIKS);
  if (allowlist.some((cik) => preserved.has(cik))) {
    throw new Error("full-universe allowlist includes a preserved canary CIK");
  }
  const seen = new Set<string>();
  for (const member of members) {
    const ticker = normalizeAssetScoreTicker(member.ticker);
    const cik = normalizeCik(member.issuerCik);
    if (!ticker || !cik) throw new Error("full-universe identity is malformed");
    if (lookupMappedIssuerCik(ticker) !== cik) {
      throw new Error("ticker CIK does not match the bundled identity map");
    }
    const key = `${ticker}|${cik}`;
    if (seen.has(key)) throw new Error("duplicate issuer identity");
    seen.add(key);
  }
  return allowlist;
}

export function assertTickerCikIdentity(ticker: string, issuerCik: string) {
  const normalizedTicker = normalizeAssetScoreTicker(ticker);
  const cik = normalizeCik(issuerCik);
  if (!normalizedTicker || !cik) throw new Error("issuer identity is malformed");
  if (lookupMappedIssuerCik(normalizedTicker) !== cik) {
    throw new Error("ticker CIK does not match the bundled identity map");
  }
  return { ticker: normalizedTicker, issuerCik: cik };
}

export function companyfactsIngestInputForCik(input: {
  issuerCik: string;
  rawPayload: string;
  retrievedAt: string;
}): CompanyfactsIngestInput {
  const issuerCik = normalizeCik(input.issuerCik);
  if (!issuerCik) throw new Error("issuer CIK is missing");
  const allowlist = new Set(fullUniverseMissingCikAllowlist());
  if (!allowlist.has(issuerCik)) {
    throw new Error("full-universe evidence CIK is outside the authorized allowlist");
  }
  for (const ticker of tickersForIssuerCik(issuerCik, remainingUniverseMembers())) {
    assertTickerCikIdentity(ticker, issuerCik);
  }
  return {
    issuerCik,
    rawPayload: input.rawPayload,
    sourceUrl: `https://data.sec.gov/api/xbrl/companyfacts/CIK${issuerCik}.json`,
    retrievedAt: input.retrievedAt,
    sourceIdentity: issuerCik,
    expectedHash: rawContentHash(input.rawPayload),
  };
}

export async function ingestFullUniverseCompanyfactsBatch(
  inputs: CompanyfactsIngestInput[],
  options: {
    writer?: EvidenceWriter | null;
    execute?: boolean;
    hashReconciler?: EvidenceHashReconciler | null;
  } = {},
) {
  if (inputs.length > FULL_UNIVERSE_BATCH_SIZE) {
    throw new Error(`evidence ingest batch exceeds ${FULL_UNIVERSE_BATCH_SIZE} items`);
  }
  const seen = new Set<string>();
  const results: EvidenceIngestItemResult[] = [];
  for (const input of inputs) {
    const cik = normalizeCik(input.issuerCik);
    if (!cik) throw new Error("issuer CIK is missing");
    if (seen.has(cik)) throw new Error("duplicate issuer CIK in the ingest batch");
    seen.add(cik);
    if (input.ticker) assertTickerCikIdentity(input.ticker, cik);
    results.push(await ingestCompanyfactsEvidence(
      { ...input, ticker: null },
      {
        writer: options.writer,
        execute: options.execute === true,
        retryMode: "canary",
        maxConcurrency: FULL_UNIVERSE_CONCURRENCY,
        hashReconciler: options.hashReconciler,
        identityResolver: universeIdentityResolver(),
      },
    ));
  }
  return results;
}

export async function reconcileAmbiguousFullUniverseWrite(
  previous: EvidenceIngestItemResult,
  input: CompanyfactsIngestInput,
  options: {
    writer?: EvidenceWriter | null;
    hashReconciler?: EvidenceHashReconciler | null;
  },
) {
  return retryCanaryWriteAfterHashReconciliation(
    previous,
    { kind: "companyfacts", input: { ...input, ticker: null } },
    {
      writer: options.writer,
      execute: true,
      retryMode: "canary",
      hashReconciler: options.hashReconciler,
      identityResolver: universeIdentityResolver(),
    },
  );
}

export function deriveFullUniverseTicker(input: {
  ticker: string;
  issuerCik: string;
  rawPayload: string;
  retrievedAt: string;
}) {
  const identity = assertTickerCikIdentity(input.ticker, input.issuerCik);
  const contentHash = rawContentHash(input.rawPayload);
  const derivation = deriveCanonicalIssuerEvidence({
    ticker: identity.ticker,
    issuerCik: identity.issuerCik,
    rawPayload: input.rawPayload,
    expectedHash: contentHash,
    retrievedAt: input.retrievedAt,
  });
  const snapshot = derivation.accepted
    ? buildCanonicalSnapshotIntegrityRecord(derivation, input.retrievedAt)
    : null;
  const acceptedMetrics = derivation.metrics.filter((row) => row.scoringEligible);
  return {
    ticker: identity.ticker,
    issuerCik: identity.issuerCik,
    contentHash,
    observationCount: extractCompanyfactsObservations({
      issuerCik: identity.issuerCik,
      payload: JSON.parse(input.rawPayload),
      contentHash,
      parserVersion: COMPANYFACTS_PARSER_VERSION,
    }).length,
    derivationAccepted: derivation.accepted,
    derivationReason: derivation.reason,
    requiredMetricsReconciled: snapshot?.requiredMetricsReconciled === true,
    snapshotValid: snapshotRecordIsValid(snapshot, derivation),
    acceptedMetrics: derivedMetricWriterPayload(acceptedMetrics),
    snapshot: snapshot ? snapshotWriterPayload(snapshot) : null,
  };
}

export function expectedFullUniverseWritePlan() {
  const members = remainingUniverseMembers();
  const allowlist = fullUniverseMissingCikAllowlist(members);
  return {
    missingTickers: members.length,
    missingUniqueCiks: allowlist.length,
    preservedCiks: [...PRESERVED_PRODUCTION_CIKS],
    sharedCikPairs: publishedUniverseMembers()
      .reduce<Record<string, string[]>>((groups, row) => {
        (groups[row.issuerCik] ||= []).push(row.ticker);
        return groups;
      }, {}),
    rawCompanyfactsWrites: allowlist.length,
    tickerDerivations: members.length,
    snapshotWrites: members.length,
  };
}
