import {
  extractCompanyfactsObservations,
  missingRead,
  okRead,
  parseCompanyfactsPayload,
  rawContentHash,
  type CanonicalEvidenceStore,
  type CompanyfactsObservation,
  type CompanyfactsRawEvidence,
  type DerivedCanonicalMetric,
  type EvidenceRead,
  type EvidenceWrite,
  type ParsedFilingEvidence,
  type RawFilingEvidence,
} from "./canonical-evidence-store";
import { COMPANYFACTS_PARSER_VERSION } from "./canonical-versions";
import { normalizeCik } from "./security-identity";

export type CanonicalSnapshotIntegrityRecord = {
  snapshotId: string;
  ticker: string;
  issuerCik: string;
  methodologyVersion: string;
  reconciliationVersion: string;
  identityMapVersion: string;
  parserVersion: string;
  evidenceHash: string;
  universeVersion: string;
  scoringPath: "canonical-stored-data" | "shared-refresh";
  generatedAt: string;
  metricFreshness: Record<string, { status: string; scoringEligible: boolean; periodEnd: string | null; rejectionReason: string | null }>;
  requiredMetricsReconciled: boolean;
};

function snapshotKey(row: { ticker: string; issuerCik: string; evidenceHash: string; reconciliationVersion: string; identityMapVersion: string; parserVersion: string }) {
  return [row.issuerCik, row.ticker, row.evidenceHash, row.reconciliationVersion, row.identityMapVersion, row.parserVersion].join("|");
}

function sameJson(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function filingKey(row: { issuerCik: string; accession: string; document: string; parserVersion?: string; contentHash: string }) {
  return [row.issuerCik, row.accession, row.document, row.parserVersion ?? "", row.contentHash].join("|");
}

function derivedKey(row: { issuerCik: string; ticker: string; evidenceHash: string; reconciliationVersion: string; identityVersion: string; parserVersion: string }) {
  return [row.issuerCik, row.ticker, row.evidenceHash, row.reconciliationVersion, row.identityVersion, row.parserVersion].join("|");
}

export class MemoryEvidenceStore implements CanonicalEvidenceStore {
  readonly kind: "memory" | "filesystem" | "local-durable" | "database" = "memory";
  private readonly companyfacts = new Map<string, CompanyfactsRawEvidence>();
  private readonly companyfactsVersions = new Map<string, CompanyfactsRawEvidence>();
  private readonly observations = new Map<string, CompanyfactsObservation[]>();
  private readonly rawFilings = new Map<string, RawFilingEvidence>();
  private readonly parsedFilings = new Map<string, ParsedFilingEvidence>();
  private readonly derived = new Map<string, DerivedCanonicalMetric[]>();
  private readonly snapshots = new Map<string, CanonicalSnapshotIntegrityRecord>();
  failReads = false;
  failWrites = false;

  readCompanyfacts(issuerCik: string): EvidenceRead<CompanyfactsRawEvidence> {
    if (this.failReads) return { status: "store_failure", value: null, reason: "memory evidence store read failed" };
    const cik = normalizeCik(issuerCik);
    if (!cik) return missingRead("issuer CIK is missing");
    const row = this.companyfacts.get(cik);
    return row ? okRead(row) : missingRead("stored Companyfacts evidence is missing");
  }

  writeCompanyfacts(evidence: Omit<CompanyfactsRawEvidence, "contentHash" | "payload"> & { contentHash?: string; payload?: unknown }): EvidenceWrite {
    if (this.failWrites) return { status: "store_failure", reason: "memory evidence store write failed" };
    const parsed = parseCompanyfactsPayload(evidence.rawPayload, evidence.issuerCik, evidence.contentHash);
    if (parsed.status !== "ok" || !parsed.value) return { status: "rejected", reason: parsed.reason ?? "Companyfacts evidence rejected" };
    const versionKey = `${parsed.value.issuerCik}|${parsed.value.contentHash}`;
    const existingVersion = this.companyfactsVersions.get(versionKey);
    if (existingVersion) {
      return { status: "unchanged_identical", reason: "identical Companyfacts evidence already stored" };
    }
    const stored: CompanyfactsRawEvidence = {
      ...parsed.value,
      sourceUrl: evidence.sourceUrl,
      retrievedAt: evidence.retrievedAt,
      sourceIdentity: evidence.sourceIdentity,
    };
    this.companyfactsVersions.set(versionKey, stored);
    this.companyfacts.set(stored.issuerCik, stored);
    this.observations.set(`${stored.issuerCik}|${COMPANYFACTS_PARSER_VERSION}|${stored.contentHash}`, extractCompanyfactsObservations({
      issuerCik: stored.issuerCik,
      payload: stored.payload,
      contentHash: stored.contentHash,
    }));
    return { status: "inserted", reason: "Companyfacts evidence stored" };
  }

  readCompanyfactsObservations(issuerCik: string, parserVersion = COMPANYFACTS_PARSER_VERSION): EvidenceRead<CompanyfactsObservation[]> {
    if (this.failReads) return { status: "store_failure", value: null, reason: "memory evidence store read failed" };
    const facts = this.readCompanyfacts(issuerCik);
    if (facts.status !== "ok" || !facts.value) return { status: facts.status, value: null, reason: facts.reason };
    const rows = this.observations.get(`${facts.value.issuerCik}|${parserVersion}|${facts.value.contentHash}`);
    return rows ? okRead(rows) : missingRead("parsed Companyfacts observations are missing");
  }

  writeCompanyfactsObservations(issuerCik: string, observations: CompanyfactsObservation[]): EvidenceWrite {
    if (this.failWrites) return { status: "store_failure", reason: "memory evidence store write failed" };
    const cik = normalizeCik(issuerCik);
    if (!cik) return { status: "rejected", reason: "issuer CIK is missing" };
    if (observations.some((row) => row.issuerCik !== cik)) return { status: "rejected", reason: "observation CIK does not match the issuer" };
    const parserVersion = observations[0]?.parserVersion ?? COMPANYFACTS_PARSER_VERSION;
    const contentHash = observations[0]?.contentHash ?? "";
    const key = `${cik}|${parserVersion}|${contentHash}`;
    if (this.observations.has(key)) return { status: "unchanged_identical", reason: "parsed Companyfacts observations already stored" };
    this.observations.set(key, observations);
    return { status: "inserted", reason: "parsed Companyfacts observations stored" };
  }

  readRawFiling(issuerCik: string, accession: string, document: string, contentHash: string): EvidenceRead<RawFilingEvidence> {
    if (this.failReads) return { status: "store_failure", value: null, reason: "memory evidence store read failed" };
    const cik = normalizeCik(issuerCik);
    if (!cik) return missingRead("issuer CIK is missing");
    const row = this.rawFilings.get(filingKey({ issuerCik: cik, accession, document, contentHash }));
    if (!row) return missingRead("raw filing evidence is missing");
    if (rawContentHash(row.rawDocument) !== contentHash) {
      return { status: "hash_mismatch", value: null, reason: "filing content hash does not match the stored document" };
    }
    return okRead(row);
  }

  writeRawFiling(evidence: RawFilingEvidence): EvidenceWrite {
    if (this.failWrites) return { status: "store_failure", reason: "memory evidence store write failed" };
    const cik = normalizeCik(evidence.issuerCik);
    if (!cik) return { status: "rejected", reason: "issuer CIK is missing" };
    if (rawContentHash(evidence.rawDocument) !== evidence.contentHash) {
      return { status: "rejected", reason: "filing content hash does not match the raw document" };
    }
    const key = filingKey({ ...evidence, issuerCik: cik });
    const existing = this.rawFilings.get(key);
    if (existing) return { status: "unchanged_identical", reason: "identical raw filing already stored" };
    this.rawFilings.set(key, { ...evidence, issuerCik: cik });
    return { status: "inserted", reason: "raw filing stored" };
  }

  readParsedFiling(issuerCik: string, accession: string, document: string, parserVersion: string, contentHash: string): EvidenceRead<ParsedFilingEvidence> {
    if (this.failReads) return { status: "store_failure", value: null, reason: "memory evidence store read failed" };
    const cik = normalizeCik(issuerCik);
    if (!cik) return missingRead("issuer CIK is missing");
    const row = this.parsedFilings.get(filingKey({ issuerCik: cik, accession, document, parserVersion, contentHash }));
    return row ? okRead(row) : missingRead("parsed filing evidence is missing");
  }

  writeParsedFiling(evidence: ParsedFilingEvidence): EvidenceWrite {
    if (this.failWrites) return { status: "store_failure", reason: "memory evidence store write failed" };
    const cik = normalizeCik(evidence.issuerCik);
    if (!cik) return { status: "rejected", reason: "issuer CIK is missing" };
    if (!evidence.parserVersion) return { status: "rejected", reason: "parser version is required" };
    const key = filingKey({ ...evidence, issuerCik: cik });
    const existing = this.parsedFilings.get(key);
    if (existing) {
      const same = JSON.stringify(existing.observations) === JSON.stringify(evidence.observations);
      return same
        ? { status: "unchanged_identical", reason: "identical parsed filing already stored" }
        : { status: "conflict_preserved", reason: "existing parsed filing was preserved" };
    }
    this.parsedFilings.set(key, { ...evidence, issuerCik: cik });
    return { status: "inserted", reason: "parsed filing stored" };
  }

  listParsedFilings(issuerCik: string, parserVersion: string): EvidenceRead<ParsedFilingEvidence[]> {
    if (this.failReads) return { status: "store_failure", value: null, reason: "memory evidence store read failed" };
    const cik = normalizeCik(issuerCik);
    if (!cik) return missingRead("issuer CIK is missing");
    return okRead([...this.parsedFilings.values()].filter((row) => row.issuerCik === cik && row.parserVersion === parserVersion));
  }

  readDerivedMetrics(input: {
    issuerCik: string;
    ticker: string;
    evidenceHash: string;
    reconciliationVersion: string;
    identityVersion: string;
    parserVersion: string;
  }): EvidenceRead<DerivedCanonicalMetric[]> {
    if (this.failReads) return { status: "store_failure", value: null, reason: "memory evidence store read failed" };
    const rows = this.derived.get(derivedKey(input));
    return rows ? okRead(rows) : missingRead("derived canonical metrics are missing");
  }

  writeDerivedMetrics(metrics: DerivedCanonicalMetric[]): EvidenceWrite {
    if (this.failWrites) return { status: "store_failure", reason: "memory evidence store write failed" };
    if (!metrics.length) return { status: "rejected", reason: "derived metrics are required" };
    const key = derivedKey(metrics[0]);
    const existing = this.derived.get(key);
    if (existing) {
      return sameJson(existing, metrics)
        ? { status: "unchanged_identical", reason: "derived canonical metrics already stored" }
        : { status: "conflict_preserved", reason: "conflicting derived canonical metrics are preserved and not overwritten" };
    }
    this.derived.set(key, metrics);
    return { status: "inserted", reason: "derived canonical metrics stored" };
  }

  readSnapshotIntegrity(input: {
    issuerCik: string;
    ticker: string;
    evidenceHash: string;
    reconciliationVersion: string;
    identityMapVersion: string;
    parserVersion: string;
  }): EvidenceRead<CanonicalSnapshotIntegrityRecord> {
    if (this.failReads) return { status: "store_failure", value: null, reason: "memory evidence store read failed" };
    const cik = normalizeCik(input.issuerCik);
    if (!cik) return missingRead("issuer CIK is missing");
    const row = this.snapshots.get(snapshotKey({ ...input, issuerCik: cik }));
    return row ? okRead(row) : missingRead("canonical snapshot integrity is missing");
  }

  writeSnapshotIntegrity(record: CanonicalSnapshotIntegrityRecord): EvidenceWrite {
    if (this.failWrites) return { status: "store_failure", reason: "memory evidence store write failed" };
    const cik = normalizeCik(record.issuerCik);
    if (!cik) return { status: "rejected", reason: "issuer CIK is missing" };
    const stored = { ...record, issuerCik: cik };
    const key = snapshotKey(stored);
    const existing = this.snapshots.get(key);
    if (existing) {
      return sameJson(existing, stored)
        ? { status: "unchanged_identical", reason: "canonical snapshot integrity already stored" }
        : { status: "conflict_preserved", reason: "conflicting canonical snapshot integrity is preserved and not overwritten" };
    }
    this.snapshots.set(key, stored);
    return { status: "inserted", reason: "canonical snapshot integrity stored" };
  }
}
