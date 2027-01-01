import { createHash } from "node:crypto";
import { companyfactsContentHash } from "./companyfacts-snapshot";
import { COMPANYFACTS_PARSER_VERSION } from "./canonical-versions";
import { normalizeCik } from "./security-identity";
import type { FilingObservation } from "./xbrl-observation";

export type EvidenceStoreKind = "none" | "memory" | "filesystem" | "local-durable" | "database";

export type EvidenceReadStatus = "ok" | "missing" | "hash_mismatch" | "store_failure" | "adapter_unselected";

export type EvidenceWriteStatus = "inserted" | "unchanged_identical" | "conflict_preserved" | "rejected" | "store_failure";

export type CompanyfactsRawEvidence = {
  issuerCik: string;
  sourceUrl: string;
  retrievedAt: string;
  sourceIdentity: string;
  contentHash: string;
  rawPayload: string;
  payload: unknown;
};

export type CompanyfactsObservation = {
  issuerCik: string;
  ticker: string | null;
  accession: string | null;
  taxonomy: string;
  concept: string;
  unit: string;
  value: number;
  scale: number | null;
  decimals: string | null;
  periodStart: string | null;
  periodEnd: string;
  filed: string | null;
  form: string | null;
  dimensions: string[];
  parserVersion: string;
  contentHash: string;
  observationStatus: "preserved" | "rejected" | "review_required";
  rejectionReason: string | null;
};

export type RawFilingEvidence = {
  issuerCik: string;
  accession: string;
  document: string;
  sourceUrl: string | null;
  retrievedAt: string;
  contentHash: string;
  rawDocument: string;
};

export type ParsedFilingEvidence = {
  issuerCik: string;
  ticker: string | null;
  accession: string;
  document: string;
  form: string | null;
  filingDate: string | null;
  parserVersion: string;
  contentHash: string;
  observations: FilingObservation[];
  amendmentOfAccession: string | null;
};

export type DerivedCanonicalMetric = {
  issuerCik: string;
  ticker: string;
  metric: string;
  value: number | null;
  periodEnd: string | null;
  status: string;
  scoringEligible: boolean;
  rejectionReason: string | null;
  sourceObservationRefs: string[];
  reconciliationVersion: string;
  identityVersion: string;
  evidenceHash: string;
  parserVersion: string;
  validatedAt: string;
};

export type EvidenceRead<T> = {
  status: EvidenceReadStatus;
  value: T | null;
  reason: string | null;
};

export type EvidenceWrite = {
  status: EvidenceWriteStatus;
  reason: string;
};

export interface CanonicalEvidenceStore {
  readonly kind: EvidenceStoreKind;
  readCompanyfacts(issuerCik: string): EvidenceRead<CompanyfactsRawEvidence>;
  writeCompanyfacts(evidence: Omit<CompanyfactsRawEvidence, "contentHash" | "payload"> & { contentHash?: string; payload?: unknown }): EvidenceWrite;
  readCompanyfactsObservations(issuerCik: string, parserVersion?: string): EvidenceRead<CompanyfactsObservation[]>;
  writeCompanyfactsObservations(issuerCik: string, observations: CompanyfactsObservation[]): EvidenceWrite;
  readRawFiling(issuerCik: string, accession: string, document: string, contentHash: string): EvidenceRead<RawFilingEvidence>;
  writeRawFiling(evidence: RawFilingEvidence): EvidenceWrite;
  readParsedFiling(issuerCik: string, accession: string, document: string, parserVersion: string, contentHash: string): EvidenceRead<ParsedFilingEvidence>;
  writeParsedFiling(evidence: ParsedFilingEvidence): EvidenceWrite;
  listParsedFilings(issuerCik: string, parserVersion: string): EvidenceRead<ParsedFilingEvidence[]>;
  readDerivedMetrics(input: {
    issuerCik: string;
    ticker: string;
    evidenceHash: string;
    reconciliationVersion: string;
    identityVersion: string;
    parserVersion: string;
  }): EvidenceRead<DerivedCanonicalMetric[]>;
  writeDerivedMetrics(metrics: DerivedCanonicalMetric[]): EvidenceWrite;
}

export function rawContentHash(raw: string) {
  return createHash("sha256").update(raw).digest("hex");
}

export function missingRead<T>(reason: string, status: EvidenceReadStatus = "missing"): EvidenceRead<T> {
  return { status, value: null, reason };
}

export function okRead<T>(value: T): EvidenceRead<T> {
  return { status: "ok", value, reason: null };
}

export function parseCompanyfactsPayload(rawPayload: string, expectedCik: string, expectedHash?: string): EvidenceRead<CompanyfactsRawEvidence> {
  const issuerCik = normalizeCik(expectedCik);
  if (!issuerCik) return missingRead("issuer CIK is missing");
  const contentHash = rawContentHash(rawPayload);
  if (expectedHash && expectedHash !== contentHash) {
    return { status: "hash_mismatch", value: null, reason: "Companyfacts content hash does not match the stored payload" };
  }
  let payload: unknown;
  try {
    payload = JSON.parse(rawPayload);
  } catch {
    return { status: "store_failure", value: null, reason: "Companyfacts payload could not be parsed" };
  }
  const payloadCik = normalizeCik((payload as { cik?: string | number }).cik ?? null);
  if (!payloadCik || payloadCik !== issuerCik) {
    return missingRead("Companyfacts CIK does not match the issuer");
  }
  return okRead({
    issuerCik,
    sourceUrl: "",
    retrievedAt: "",
    sourceIdentity: issuerCik,
    contentHash,
    rawPayload,
    payload,
  });
}

export function extractCompanyfactsObservations(input: {
  issuerCik: string;
  ticker?: string | null;
  payload: unknown;
  contentHash: string;
  parserVersion?: string;
}): CompanyfactsObservation[] {
  const issuerCik = normalizeCik(input.issuerCik);
  if (!issuerCik) return [];
  const tree = input.payload as {
    facts?: Record<string, Record<string, { units?: Record<string, Array<{ start?: string; end?: string; val?: number; accn?: string; form?: string; filed?: string; decimals?: string }>> }>>;
  };
  const observations: CompanyfactsObservation[] = [];
  for (const [taxonomy, concepts] of Object.entries(tree.facts ?? {})) {
    for (const [concept, body] of Object.entries(concepts ?? {})) {
      for (const [unit, rows] of Object.entries(body.units ?? {})) {
        for (const row of rows ?? []) {
          if (!row.end || typeof row.val !== "number" || !Number.isFinite(row.val)) continue;
          observations.push({
            issuerCik,
            ticker: input.ticker ?? null,
            accession: row.accn ?? null,
            taxonomy,
            concept,
            unit,
            value: row.val,
            scale: null,
            decimals: row.decimals ?? null,
            periodStart: row.start ?? null,
            periodEnd: row.end,
            filed: row.filed ?? null,
            form: row.form ?? null,
            dimensions: [],
            parserVersion: input.parserVersion ?? COMPANYFACTS_PARSER_VERSION,
            contentHash: input.contentHash,
            observationStatus: "preserved",
            rejectionReason: null,
          });
        }
      }
    }
  }
  return observations;
}

export function companyfactsReconciliationHash(payload: unknown) {
  return companyfactsContentHash(payload);
}

type StoreState = {
  kind: EvidenceStoreKind;
  store: CanonicalEvidenceStore | null;
};

const state: StoreState = { kind: "none", store: null };

export function currentEvidenceStore(): CanonicalEvidenceStore | null {
  return state.store;
}

export function currentEvidenceStoreKind(): EvidenceStoreKind {
  return state.kind;
}

export function resetEvidenceStoreAdapter() {
  state.kind = "none";
  state.store = null;
}

export function selectEvidenceStoreAdapter(kind: EvidenceStoreKind, store: CanonicalEvidenceStore | null) {
  if (kind === "none") {
    resetEvidenceStoreAdapter();
    return null;
  }
  if (!store || store.kind !== kind) {
    resetEvidenceStoreAdapter();
    throw new Error(`evidence store adapter ${kind} was not provided`);
  }
  state.kind = kind;
  state.store = store;
  return store;
}

export function readStoredCompanyfacts(issuerCik: string): EvidenceRead<CompanyfactsRawEvidence> {
  const store = currentEvidenceStore();
  if (!store) return missingRead("evidence store adapter is not selected", "adapter_unselected");
  try {
    return store.readCompanyfacts(issuerCik);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "evidence store read failed";
    return { status: "store_failure", value: null, reason };
  }
}
