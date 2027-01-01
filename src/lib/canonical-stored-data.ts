import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isDatabaseEvidenceStore } from "./canonical-evidence-database";
import { activateEvidenceStoreFromEnvironment } from "./canonical-evidence-select";
import {
  currentEvidenceStore,
  extractCompanyfactsObservations,
  readStoredCompanyfacts,
  type DerivedCanonicalMetric,
} from "./canonical-evidence-store";
import { companyfactsContentHash } from "./companyfacts-snapshot";
import { companyfactsObservationRef } from "./canonical-derivation";
import {
  CANONICAL_IDENTITY_MAP_VERSION,
  CANONICAL_METHODOLOGY_VERSION,
  CANONICAL_PARSER_VERSION,
  CANONICAL_RECONCILIATION_VERSION,
  CANONICAL_UNIVERSE_VERSION,
  COMPANYFACTS_PARSER_VERSION,
  REQUIRED_RECONCILED_METRICS,
} from "./canonical-versions";
import { canonicalMetricBundle, type CompanyIdentity } from "./on-demand-sec";
import {
  canonicalSnapshotMetadata,
  canonicalSnapshotMetadataFromPersisted,
  type CanonicalSnapshotMetadata,
} from "./canonical-snapshot-integrity";
import {
  canonicalMarketCap,
  canonicalPe,
  confirmedScoringSplits,
  financialScoringInputs,
  overlayPersistedScoringMetrics,
  scoreInputsFromStoredData,
  type ScoringBarRow,
  type ScoringFactRow,
} from "./scoring-inputs";
import { resolveAuthoritativeIssuerCik } from "./issuer-cik-map";
import {
  companyfactsCikMatchesIssuer,
  normalizeAssetScoreTicker,
  normalizeCik,
  resolveSecurityIdentity,
} from "./security-identity";
import type { CanonicalReconciliationResult } from "./canonical-reconciliation";
import type { FilingObservation } from "./xbrl-observation";
import type { ConfirmedSplit } from "./share-basis";

const PHASE_FIXTURE_ROOTS = ["m5-phase3", "m5-phase2", "m5-phase1"].map((name) =>
  path.join(process.cwd(), "src", "lib", "fixtures", name, "companyfacts"),
);
const LOCAL_AUDIT_CACHE = "C:\\Users\\Admin\\assetscore-x533-prod-integrate\\.audit-sec\\companyfacts";
const RETRIEVED = "2026-12-26T00:00:00.000Z";

export type CanonicalStoredEvidence = {
  ticker: string;
  issuerCik?: string | null;
  allowRefreshIdentity?: boolean;
  companyfacts?: unknown | null;
  filingObservations?: FilingObservation[];
  retrievedAt?: string;
  splits?: Array<{ date: string; factor: number }>;
  sector?: string | null;
  industry?: string | null;
};

export type CanonicalStoredBundle = {
  ticker: string;
  issuerCik: string | null;
  identityValid: boolean;
  rejectionReason: string | null;
  companyfactsHash: string | null;
  evidenceHash: string | null;
  reconciliation: CanonicalReconciliationResult[];
  rows: ScoringFactRow[];
  cacheHit: boolean;
};

const reconciliationCache = new Map<string, CanonicalStoredBundle>();
let environmentAdapterAttempted = false;

export { resolveAuthoritativeIssuerCik };

export function loadLocalCompanyfacts(cikInput: string): unknown | null {
  const cik = normalizeCik(cikInput);
  if (!cik) return null;
  const candidates = [
    ...PHASE_FIXTURE_ROOTS.map((root) => path.join(root, `${cik}.json`)),
    path.join(LOCAL_AUDIT_CACHE, `${cik}.json`),
  ];
  const file = candidates.find((candidate) => existsSync(candidate));
  return file ? JSON.parse(readFileSync(file, "utf8")) : null;
}

function ensureEnvironmentAdapter() {
  if (environmentAdapterAttempted) return;
  environmentAdapterAttempted = true;
  activateEvidenceStoreFromEnvironment();
}

export async function preloadCanonicalScoringEvidence(ticker: string) {
  ensureEnvironmentAdapter();
  const store = currentEvidenceStore();
  if (!isDatabaseEvidenceStore(store)) return;
  const issuerCik = resolveAuthoritativeIssuerCik(ticker);
  if (!issuerCik) return;
  await store.preloadScoringEvidence(issuerCik, ticker);
}

export async function preloadCanonicalCompanyfacts(ticker: string) {
  await preloadCanonicalScoringEvidence(ticker);
}

export async function preloadCanonicalCompanyfactsBatch(tickers: string[]) {
  ensureEnvironmentAdapter();
  const store = currentEvidenceStore();
  if (!isDatabaseEvidenceStore(store)) return;
  const issuers = tickers
    .map((ticker) => {
      const issuerCik = resolveAuthoritativeIssuerCik(ticker);
      return issuerCik ? { issuerCik, ticker } : null;
    })
    .filter((row): row is { issuerCik: string; ticker: string } => Boolean(row));
  await store.preloadScoringEvidenceBatch(issuers);
}

function verifiedCompanyfactsHash(payload: unknown, knownHash?: string | null) {
  if (knownHash) return knownHash;
  return companyfactsContentHash(payload);
}

function loadEvidenceCompanyfacts(issuerCik: string): { payload: unknown | null; hash: string | null; reason: string | null } {
  ensureEnvironmentAdapter();
  const stored = readStoredCompanyfacts(issuerCik);
  if (stored.status !== "ok" || !stored.value) {
    return { payload: null, hash: null, reason: stored.reason ?? "stored Companyfacts evidence is missing" };
  }
  const hash = stored.value.contentHash || verifiedCompanyfactsHash(stored.value.payload);
  return { payload: stored.value.payload, hash, reason: null };
}

function rejectedBundle(ticker: string, issuerCik: string | null, reason: string): CanonicalStoredBundle {
  return {
    ticker,
    issuerCik,
    identityValid: false,
    rejectionReason: reason,
    companyfactsHash: null,
    evidenceHash: null,
    reconciliation: [],
    rows: [],
    cacheHit: false,
  };
}

function cacheKey(input: {
  ticker: string;
  issuerCik: string;
  companyfactsHash: string;
  filingKey: string;
  splitKey: string;
  retrievedAt: string;
  sector: string;
  industry: string;
}) {
  return [
    input.ticker,
    input.issuerCik,
    input.companyfactsHash,
    input.filingKey,
    input.splitKey,
    input.retrievedAt,
    input.sector,
    input.industry,
    CANONICAL_RECONCILIATION_VERSION,
    CANONICAL_IDENTITY_MAP_VERSION,
    CANONICAL_PARSER_VERSION,
  ].join("|");
}

export function clearCanonicalStoredDataCache() {
  reconciliationCache.clear();
}

function resolveExpectedIssuerCik(input: CanonicalStoredEvidence): { ticker: string; issuerCik: string | null; reason: string | null } {
  const ticker = normalizeAssetScoreTicker(input.ticker);
  const mapped = resolveAuthoritativeIssuerCik(ticker);
  const requested = normalizeCik(input.issuerCik ?? null);
  if (input.allowRefreshIdentity) {
    if (!requested) return { ticker, issuerCik: null, reason: "refresh issuer CIK is missing" };
    if (mapped && mapped !== requested) {
      return { ticker, issuerCik: mapped, reason: "refresh issuer CIK does not match the authoritative identity mapping" };
    }
    return { ticker, issuerCik: requested, reason: null };
  }
  if (!mapped) return { ticker, issuerCik: null, reason: "authoritative issuer CIK is missing" };
  if (requested && requested !== mapped) {
    return { ticker, issuerCik: mapped, reason: "supplied issuer CIK does not match the authoritative identity mapping" };
  }
  return { ticker, issuerCik: mapped, reason: null };
}

export function reconcileCanonicalStoredEvidence(input: CanonicalStoredEvidence): CanonicalStoredBundle {
  const expected = resolveExpectedIssuerCik(input);
  if (expected.reason || !expected.issuerCik) {
    return rejectedBundle(expected.ticker, expected.issuerCik, expected.reason ?? "authoritative issuer CIK is missing");
  }

  const resolved = resolveSecurityIdentity(expected.ticker, expected.issuerCik);
  if (resolved.validationStatus === "conflicting" || resolved.validationStatus === "ambiguous") {
    return rejectedBundle(expected.ticker, expected.issuerCik, "issuer identity is conflicting or ambiguous");
  }

  let companyfacts = input.companyfacts;
  let knownHash: string | null = null;
  if (companyfacts === undefined) {
    const loaded = loadEvidenceCompanyfacts(expected.issuerCik);
    if (!loaded.payload) return rejectedBundle(expected.ticker, expected.issuerCik, loaded.reason ?? "stored Companyfacts evidence is missing");
    companyfacts = loaded.payload;
    knownHash = loaded.hash;
  }
  if (!companyfacts) return rejectedBundle(expected.ticker, expected.issuerCik, "stored Companyfacts evidence is missing");
  if (!companyfactsCikMatchesIssuer(companyfacts, expected.issuerCik)) {
    return rejectedBundle(expected.ticker, expected.issuerCik, "Companyfacts CIK does not match the issuer");
  }

  const filingObservations = input.filingObservations ?? [];
  const retrievedAt = input.retrievedAt ?? RETRIEVED;
  const companyfactsHash = verifiedCompanyfactsHash(companyfacts, knownHash);
  const filingKey = filingObservations
    .map((row) => `${row.accession}|${row.entityIdentifier}|${row.localName}|${row.periodEnd}|${row.numericValue}`)
    .sort()
    .join(";");
  const splitKey = (input.splits ?? []).map((row) => `${row.date}:${row.factor}`).join(";");
  const key = cacheKey({
    ticker: expected.ticker,
    issuerCik: expected.issuerCik,
    companyfactsHash,
    filingKey,
    splitKey,
    retrievedAt,
    sector: input.sector ?? "",
    industry: input.industry ?? "",
  });
  const cached = reconciliationCache.get(key);
  if (cached) return { ...cached, cacheHit: true };

  const identity: CompanyIdentity = {
    ticker: expected.ticker,
    cik: expected.issuerCik,
    name: expected.ticker,
    sector: input.sector ?? null,
    industry: input.industry ?? null,
    eligibleUs: true,
  };
  const bundle = canonicalMetricBundle(
    expected.ticker,
    companyfacts,
    identity,
    retrievedAt,
    input.splits ?? [],
    filingObservations,
  );
  const result: CanonicalStoredBundle = {
    ticker: expected.ticker,
    issuerCik: expected.issuerCik,
    identityValid: true,
    rejectionReason: null,
    companyfactsHash,
    evidenceHash: companyfactsHash,
    reconciliation: bundle.reconciliation,
    rows: bundle.rows,
    cacheHit: false,
  };
  reconciliationCache.set(key, result);
  return result;
}

function scoringSplits(
  splits: ConfirmedSplit[] | undefined,
  actions: Array<{ action_date?: string; date?: string; factor: number | null }> | undefined,
  decisions: Array<{ published_date?: string; publishedDate?: string; action: string }> | undefined,
) {
  if (splits?.length) return splits;
  return confirmedScoringSplits(actions ?? [], decisions ?? []);
}

function observationRefSet(issuerCik: string, payload: unknown, evidenceHash: string, ticker: string) {
  return new Set(extractCompanyfactsObservations({
    issuerCik,
    ticker,
    payload,
    contentHash: evidenceHash,
    parserVersion: COMPANYFACTS_PARSER_VERSION,
  }).map((row) => companyfactsObservationRef({
    issuerCik: row.issuerCik,
    contentHash: row.contentHash,
    taxonomy: row.taxonomy,
    concept: row.concept,
    unit: row.unit,
    periodStart: row.periodStart,
    periodEnd: row.periodEnd,
    accession: row.accession,
    value: row.value,
  })));
}

function filingSourceRef(ref: string) {
  return ref.includes("filing") || ref.startsWith("filing:");
}

export function evaluateDatabaseScoringEligibility(input: {
  ticker: string;
  issuerCik: string | null;
  evidenceHash: string | null;
  companyfacts: unknown | null;
}): { eligible: boolean; reason: string | null; metrics: DerivedCanonicalMetric[]; snapshot: CanonicalSnapshotMetadata | null } {
  ensureEnvironmentAdapter();
  const store = currentEvidenceStore();
  if (!isDatabaseEvidenceStore(store)) {
    return { eligible: false, reason: "database evidence adapter is not selected", metrics: [], snapshot: null };
  }
  if (!input.issuerCik || !input.evidenceHash || !input.companyfacts) {
    return { eligible: false, reason: "stored Companyfacts evidence is missing", metrics: [], snapshot: null };
  }
  const companyfacts = store.readCompanyfacts(input.issuerCik);
  if (companyfacts.status !== "ok" || !companyfacts.value) {
    return { eligible: false, reason: companyfacts.reason ?? "stored Companyfacts evidence is missing", metrics: [], snapshot: null };
  }
  if (companyfacts.value.contentHash !== input.evidenceHash) {
    return { eligible: false, reason: "Companyfacts content hash does not match the stored payload", metrics: [], snapshot: null };
  }
  const snapshot = store.readLoadedSnapshot(input.issuerCik, input.ticker);
  if (snapshot.status !== "ok" || !snapshot.value) {
    return { eligible: false, reason: snapshot.reason ?? "canonical snapshot integrity is missing", metrics: [], snapshot: null };
  }
  const record = snapshot.value;
  if (record.issuerCik !== input.issuerCik || record.ticker !== input.ticker) {
    return { eligible: false, reason: "canonical snapshot identity does not match the issuer", metrics: [], snapshot: null };
  }
  if (record.evidenceHash !== input.evidenceHash) {
    return { eligible: false, reason: "canonical snapshot evidence hash does not match Companyfacts", metrics: [], snapshot: null };
  }
  if (record.methodologyVersion !== CANONICAL_METHODOLOGY_VERSION) {
    return { eligible: false, reason: "methodology version is incompatible", metrics: [], snapshot: null };
  }
  if (record.reconciliationVersion !== CANONICAL_RECONCILIATION_VERSION) {
    return { eligible: false, reason: "reconciliation version is incompatible", metrics: [], snapshot: null };
  }
  if (record.identityMapVersion !== CANONICAL_IDENTITY_MAP_VERSION) {
    return { eligible: false, reason: "identity version is stale", metrics: [], snapshot: null };
  }
  if (record.parserVersion !== COMPANYFACTS_PARSER_VERSION) {
    return { eligible: false, reason: "parser version is incompatible", metrics: [], snapshot: null };
  }
  if (record.universeVersion !== CANONICAL_UNIVERSE_VERSION) {
    return { eligible: false, reason: "universe version is incompatible", metrics: [], snapshot: null };
  }
  if (!record.requiredMetricsReconciled) {
    return { eligible: false, reason: "required metrics were not reconciled", metrics: [], snapshot: canonicalSnapshotMetadataFromPersisted(record) };
  }
  const metricsRead = store.readDerivedMetrics({
    issuerCik: input.issuerCik,
    ticker: input.ticker,
    evidenceHash: input.evidenceHash,
    reconciliationVersion: CANONICAL_RECONCILIATION_VERSION,
    identityVersion: CANONICAL_IDENTITY_MAP_VERSION,
    parserVersion: COMPANYFACTS_PARSER_VERSION,
  });
  if (metricsRead.status !== "ok" || !metricsRead.value) {
    return { eligible: false, reason: metricsRead.reason ?? "derived canonical metrics are missing", metrics: [], snapshot: canonicalSnapshotMetadataFromPersisted(record) };
  }
  const metrics = metricsRead.value;
  const observationRefs = observationRefSet(input.issuerCik, input.companyfacts, input.evidenceHash, input.ticker);
  for (const metric of metrics) {
    if (metric.issuerCik !== input.issuerCik || metric.ticker !== input.ticker) {
      return { eligible: false, reason: "derived metric identity does not match the issuer", metrics: [], snapshot: canonicalSnapshotMetadataFromPersisted(record) };
    }
    if (metric.evidenceHash !== input.evidenceHash) {
      return { eligible: false, reason: "derived metric evidence hash does not match Companyfacts", metrics: [], snapshot: canonicalSnapshotMetadataFromPersisted(record) };
    }
    if (metric.parserVersion !== record.parserVersion || metric.reconciliationVersion !== record.reconciliationVersion || metric.identityVersion !== record.identityMapVersion) {
      return { eligible: false, reason: "derived metric identity does not match the snapshot", metrics: [], snapshot: canonicalSnapshotMetadataFromPersisted(record) };
    }
    if (metric.sourceObservationRefs.some(filingSourceRef)) {
      return { eligible: false, reason: "filing evidence cannot be used as a scoring source", metrics: [], snapshot: canonicalSnapshotMetadataFromPersisted(record) };
    }
    if (!metric.scoringEligible) continue;
    if (metric.value == null || !Number.isFinite(metric.value) || !metric.sourceObservationRefs.length) {
      return { eligible: false, reason: "scoring-eligible metric is missing a verified value", metrics: [], snapshot: canonicalSnapshotMetadataFromPersisted(record) };
    }
    if (metric.sourceObservationRefs.some((ref) => !ref.startsWith(`${metric.issuerCik}|${metric.evidenceHash}|`) || !observationRefs.has(ref))) {
      return { eligible: false, reason: "derived metric source observation is missing or mismatched", metrics: [], snapshot: canonicalSnapshotMetadataFromPersisted(record) };
    }
    const freshness = record.metricFreshness[metric.metric];
    if (freshness && !freshness.scoringEligible) {
      return { eligible: false, reason: `snapshot freshness does not match scoring-eligible metric ${metric.metric}`, metrics: [], snapshot: canonicalSnapshotMetadataFromPersisted(record) };
    }
  }
  for (const metric of REQUIRED_RECONCILED_METRICS) {
    const row = metrics.find((item) => item.metric === metric);
    const freshness = record.metricFreshness[metric];
    if (!row?.scoringEligible || row.value == null || !freshness?.scoringEligible) {
      return { eligible: false, reason: `required metric ${metric} is not scoring-eligible`, metrics: [], snapshot: canonicalSnapshotMetadataFromPersisted(record) };
    }
  }
  return {
    eligible: true,
    reason: null,
    metrics,
    snapshot: canonicalSnapshotMetadataFromPersisted(record),
  };
}

function blockedFinancialInputs(options: {
  ticker: string;
  price: number;
  bars: ScoringBarRow[];
  sector?: string | null;
  industry?: string | null;
  coverageGates?: boolean;
  asOf?: string | null;
  actions?: Array<{ action_date?: string; date?: string; factor: number | null }>;
  decisions?: Array<{ published_date?: string; publishedDate?: string; action: string }>;
}) {
  return scoreInputsFromStoredData({
    ticker: options.ticker,
    price: options.price,
    facts: [],
    bars: options.bars,
    sector: options.sector,
    industry: options.industry,
    coverageGates: options.coverageGates,
    asOf: options.asOf,
    actions: options.actions,
    decisions: options.decisions,
    reconciliation: [],
  });
}

export function canonicalMetadataFromStoredScore(
  scored: { bundle: CanonicalStoredBundle; ticker?: string },
  scoringPath: CanonicalSnapshotMetadata["scoringPath"] = "canonical-stored-data",
  generatedAt?: string,
): CanonicalSnapshotMetadata | null {
  ensureEnvironmentAdapter();
  const store = currentEvidenceStore();
  if (isDatabaseEvidenceStore(store) && scored.bundle.issuerCik) {
    const snapshot = store.readLoadedSnapshot(scored.bundle.issuerCik, scored.bundle.ticker);
    if (snapshot.status === "ok" && snapshot.value) {
      return canonicalSnapshotMetadataFromPersisted(snapshot.value);
    }
    const fallback = canonicalSnapshotMetadata({
      issuerCik: scored.bundle.issuerCik,
      evidenceHash: scored.bundle.evidenceHash,
      scoringPath,
      generatedAt,
      reconciliation: scored.bundle.reconciliation,
    });
    return fallback ? { ...fallback, requiredMetricsReconciled: false } : null;
  }
  return canonicalSnapshotMetadata({
    issuerCik: scored.bundle.issuerCik,
    evidenceHash: scored.bundle.evidenceHash,
    scoringPath,
    generatedAt,
    reconciliation: scored.bundle.reconciliation,
  });
}

export function scoreCanonicalStoredData(options: {
  ticker: string;
  issuerCik?: string | null;
  price: number;
  bars: ScoringBarRow[];
  sector?: string | null;
  industry?: string | null;
  coverageGates?: boolean;
  asOf?: string | null;
  actions?: Array<{ action_date?: string; date?: string; factor: number | null }>;
  decisions?: Array<{ published_date?: string; publishedDate?: string; action: string }>;
  companyfacts?: unknown | null;
  filingObservations?: FilingObservation[];
  splits?: ConfirmedSplit[];
  retrievedAt?: string;
}) {
  const splits = scoringSplits(options.splits, options.actions, options.decisions);
  ensureEnvironmentAdapter();
  const databaseScoring = isDatabaseEvidenceStore(currentEvidenceStore()) && options.companyfacts === undefined;
  const bundle = reconcileCanonicalStoredEvidence({
    ticker: options.ticker,
    issuerCik: options.issuerCik,
    companyfacts: options.companyfacts,
    filingObservations: [],
    splits,
    sector: options.sector,
    industry: options.industry,
    retrievedAt: options.retrievedAt,
  });
  if (databaseScoring) {
    const eligibility = evaluateDatabaseScoringEligibility({
      ticker: bundle.ticker,
      issuerCik: bundle.issuerCik,
      evidenceHash: bundle.evidenceHash,
      companyfacts: bundle.identityValid ? loadEvidenceCompanyfacts(bundle.issuerCik ?? "").payload : null,
    });
    if (!eligibility.eligible) {
      return {
        ...blockedFinancialInputs(options),
        bundle: bundle.identityValid
          ? { ...bundle, rejectionReason: eligibility.reason }
          : bundle,
      };
    }
    const inputs = scoreInputsFromStoredData({
      ticker: options.ticker,
      price: options.price,
      facts: bundle.rows,
      bars: options.bars,
      sector: options.sector,
      industry: options.industry,
      coverageGates: options.coverageGates,
      asOf: options.asOf,
      actions: options.actions,
      decisions: options.decisions,
      reconciliation: bundle.reconciliation,
    });
    const overlaid = overlayPersistedScoringMetrics(inputs, eligibility.metrics);
    return {
      ...inputs,
      revenue: overlaid.revenue,
      netMargin: overlaid.netMargin,
      eps: overlaid.eps,
      shares: overlaid.shares,
      pe: canonicalPe(options.price, overlaid.eps),
      marketCap: canonicalMarketCap(options.price, overlaid.shares),
      bundle,
    };
  }
  const inputs = scoreInputsFromStoredData({
    ticker: options.ticker,
    price: options.price,
    facts: bundle.identityValid ? bundle.rows : [],
    bars: options.bars,
    sector: options.sector,
    industry: options.industry,
    coverageGates: options.coverageGates,
    asOf: options.asOf,
    actions: options.actions,
    decisions: options.decisions,
    reconciliation: bundle.identityValid ? bundle.reconciliation : [],
  });
  return { ...inputs, bundle };
}

export function scoreSharedRefreshEvidence(options: {
  ticker: string;
  issuerCik: string;
  companyfacts: unknown;
  filingObservations?: FilingObservation[];
  splits?: ConfirmedSplit[];
  sector?: string | null;
  industry?: string | null;
  retrievedAt?: string;
}) {
  const mapped = resolveAuthoritativeIssuerCik(options.ticker);
  const liveCik = normalizeCik(options.issuerCik);
  if (mapped && liveCik && mapped !== liveCik) {
    const blocked = financialScoringInputs(options.ticker, [], { coverageGates: false, splits: options.splits, reconciliation: [] });
    return {
      ...blocked,
      bundle: rejectedBundle(normalizeAssetScoreTicker(options.ticker), mapped, "refresh issuer CIK does not match the authoritative identity mapping"),
    };
  }
  const bundle = reconcileCanonicalStoredEvidence({
    ticker: options.ticker,
    issuerCik: options.issuerCik,
    allowRefreshIdentity: true,
    companyfacts: options.companyfacts,
    filingObservations: options.filingObservations,
    splits: options.splits,
    sector: options.sector,
    industry: options.industry,
    retrievedAt: options.retrievedAt,
  });
  const inputs = financialScoringInputs(options.ticker, bundle.identityValid ? bundle.rows : [], {
    coverageGates: false,
    splits: options.splits,
    reconciliation: bundle.identityValid ? bundle.reconciliation : [],
  });
  return { ...inputs, bundle };
}
