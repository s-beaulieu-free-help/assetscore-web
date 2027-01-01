import {
  missingRead,
  okRead,
  parseCompanyfactsPayload,
  type CanonicalEvidenceStore,
  type CompanyfactsObservation,
  type CompanyfactsRawEvidence,
  type DerivedCanonicalMetric,
  type EvidenceRead,
  type EvidenceWrite,
  type ParsedFilingEvidence,
  type RawFilingEvidence,
} from "./canonical-evidence-store";
import { MemoryEvidenceStore, type CanonicalSnapshotIntegrityRecord } from "./canonical-evidence-memory";
import {
  CANONICAL_IDENTITY_MAP_VERSION,
  CANONICAL_RECONCILIATION_VERSION,
  COMPANYFACTS_PARSER_VERSION,
} from "./canonical-versions";
import { normalizeAssetScoreTicker, normalizeCik } from "./security-identity";

export type EvidenceQueryClient = {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
};

type CompanyfactsRow = {
  issuer_cik: string;
  source_url: string;
  retrieved_at: string | Date;
  source_identity: string;
  content_hash: string;
  raw_payload: string;
};

type SnapshotRow = {
  snapshot_id: string;
  ticker: string;
  issuer_cik: string;
  methodology_version: string;
  reconciliation_version: string;
  identity_map_version: string;
  parser_version: string;
  evidence_hash: string;
  universe_version: string;
  scoring_path: string;
  generated_at: string | Date;
  metric_freshness: unknown;
  required_metrics_reconciled: boolean;
};

type DerivedMetricRow = {
  issuer_cik: string;
  ticker: string;
  metric: string;
  metric_value: number | string | null;
  period_end: string | Date | null;
  reconciliation_status: string;
  scoring_eligible: boolean;
  rejection_reason: string | null;
  source_observation_refs: unknown;
  reconciliation_version: string;
  identity_version: string;
  parser_version: string;
  evidence_hash: string;
  validated_at: string | Date;
};

const COMPANYFACTS_SELECT =
  "select issuer_cik, source_url, retrieved_at, source_identity, content_hash, raw_payload from public.sec_companyfacts_raw where issuer_cik = $1 order by retrieved_at desc limit 1";

const SNAPSHOT_SELECT =
  "select snapshot_id, ticker, issuer_cik, methodology_version, reconciliation_version, identity_map_version, parser_version, evidence_hash, universe_version, scoring_path, generated_at, metric_freshness, required_metrics_reconciled from public.sec_canonical_snapshot_integrity where issuer_cik = $1 and ticker = $2 and evidence_hash = $3 and reconciliation_version = $4 and identity_map_version = $5 and parser_version = $6 order by generated_at desc limit 1";

const DERIVED_METRICS_SELECT =
  "select issuer_cik, ticker, metric, metric_value, period_end, reconciliation_status, scoring_eligible, rejection_reason, source_observation_refs, reconciliation_version, identity_version, parser_version, evidence_hash, validated_at from public.sec_canonical_derived_metrics where issuer_cik = $1 and ticker = $2 and evidence_hash = $3 and reconciliation_version = $4 and identity_version = $5 and parser_version = $6";

function retrievedAtText(value: string | Date) {
  return value instanceof Date ? value.toISOString() : String(value);
}

function dateText(value: string | Date | null | undefined) {
  if (value == null) return null;
  const text = value instanceof Date ? value.toISOString() : String(value);
  return text.slice(0, 10);
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function parseMetricFreshness(value: unknown): CanonicalSnapshotIntegrityRecord["metricFreshness"] | null {
  const parsed = parseJson(value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const freshness: CanonicalSnapshotIntegrityRecord["metricFreshness"] = {};
  for (const [metric, row] of Object.entries(parsed as Record<string, unknown>)) {
    if (!row || typeof row !== "object") return null;
    const item = row as Record<string, unknown>;
    freshness[metric] = {
      status: String(item.status ?? ""),
      scoringEligible: item.scoringEligible === true,
      periodEnd: item.periodEnd == null ? null : String(item.periodEnd).slice(0, 10),
      rejectionReason: item.rejectionReason == null ? null : String(item.rejectionReason),
    };
  }
  return freshness;
}

function parseObservationRefs(value: unknown): string[] | null {
  const parsed = parseJson(value);
  if (!Array.isArray(parsed) || parsed.some((row) => typeof row !== "string")) return null;
  return parsed;
}

function scoringKey(issuerCik: string, ticker: string) {
  return `${issuerCik}|${normalizeAssetScoreTicker(ticker)}`;
}

function unloaded<T>(reason: string): EvidenceRead<T> {
  return { status: "store_failure", value: null, reason };
}

/**
 * Database-backed adapter for the proposed Phase 11 schema.
 * Reads are SELECT-only and hash-checked. Writes stay closed.
 * Sync scoring reads use the same validated result after an explicit preload.
 */
export class DatabaseEvidenceStore extends MemoryEvidenceStore implements CanonicalEvidenceStore {
  override readonly kind = "database" as const;
  private readonly loaded = new Map<string, EvidenceRead<CompanyfactsRawEvidence>>();
  private readonly loadedSnapshots = new Map<string, EvidenceRead<CanonicalSnapshotIntegrityRecord>>();
  private readonly loadedMetrics = new Map<string, EvidenceRead<DerivedCanonicalMetric[]>>();

  constructor(private readonly client: EvidenceQueryClient | null) {
    super();
  }

  private unavailable<T>(): EvidenceRead<T> {
    return { status: "store_failure", value: null, reason: "database evidence store is not connected" };
  }

  async readCompanyfactsAsync(issuerCik: string): Promise<EvidenceRead<CompanyfactsRawEvidence>> {
    if (!this.client) return this.unavailable();
    const cik = normalizeCik(issuerCik);
    if (!cik) return missingRead("issuer CIK is missing");
    try {
      const rows = await this.client.query<CompanyfactsRow>(COMPANYFACTS_SELECT, [cik]);
      const row = rows[0];
      if (!row) {
        const missing = missingRead<CompanyfactsRawEvidence>("stored Companyfacts evidence is missing");
        this.loaded.set(cik, missing);
        return missing;
      }
      if (normalizeCik(row.issuer_cik) !== cik) {
        const mismatch = missingRead<CompanyfactsRawEvidence>("Companyfacts CIK does not match the issuer");
        this.loaded.set(cik, mismatch);
        return mismatch;
      }
      const parsed = parseCompanyfactsPayload(row.raw_payload, cik, row.content_hash);
      if (parsed.status !== "ok" || !parsed.value) {
        this.loaded.set(cik, parsed);
        return parsed;
      }
      const value = {
        ...parsed.value,
        sourceUrl: row.source_url,
        retrievedAt: retrievedAtText(row.retrieved_at),
        sourceIdentity: row.source_identity,
      };
      const stored = okRead(value);
      super.writeCompanyfacts(value);
      this.loaded.set(cik, stored);
      return stored;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "database evidence read failed";
      const failure: EvidenceRead<CompanyfactsRawEvidence> = { status: "store_failure", value: null, reason };
      this.loaded.set(cik, failure);
      return failure;
    }
  }

  async preloadCompanyfacts(issuerCik: string) {
    return this.readCompanyfactsAsync(issuerCik);
  }

  async preloadCompanyfactsBatch(issuerCiks: string[], concurrency = 4) {
    const unique = [...new Set(issuerCiks.map((cik) => normalizeCik(cik)).filter((cik): cik is string => Boolean(cik)))];
    const limit = Math.max(1, Math.min(concurrency, 8));
    let index = 0;
    const workers = Array.from({ length: Math.min(limit, unique.length) }, async () => {
      while (index < unique.length) {
        const current = unique[index];
        index += 1;
        if (current) await this.preloadCompanyfacts(current);
      }
    });
    await Promise.all(workers);
  }

  async preloadScoringEvidence(issuerCik: string, ticker: string) {
    const companyfacts = await this.readCompanyfactsAsync(issuerCik);
    const cik = normalizeCik(issuerCik);
    const normalizedTicker = normalizeAssetScoreTicker(ticker);
    if (!cik || !normalizedTicker) {
      return {
        companyfacts,
        snapshot: missingRead<CanonicalSnapshotIntegrityRecord>("issuer identity is missing"),
        metrics: missingRead<DerivedCanonicalMetric[]>("issuer identity is missing"),
      };
    }
    const key = scoringKey(cik, normalizedTicker);
    if (companyfacts.status !== "ok" || !companyfacts.value) {
      const blockedSnapshot = companyfacts.status === "store_failure"
        ? unloaded<CanonicalSnapshotIntegrityRecord>(companyfacts.reason ?? "database evidence read failed")
        : missingRead<CanonicalSnapshotIntegrityRecord>(companyfacts.reason ?? "stored Companyfacts evidence is missing");
      const blockedMetrics = companyfacts.status === "store_failure"
        ? unloaded<DerivedCanonicalMetric[]>(companyfacts.reason ?? "database evidence read failed")
        : missingRead<DerivedCanonicalMetric[]>(companyfacts.reason ?? "stored Companyfacts evidence is missing");
      this.loadedSnapshots.set(key, blockedSnapshot);
      this.loadedMetrics.set(key, blockedMetrics);
      return { companyfacts, snapshot: blockedSnapshot, metrics: blockedMetrics };
    }
    const snapshot = await this.readSnapshotAsync(cik, normalizedTicker, companyfacts.value.contentHash);
    const metrics = await this.readDerivedMetricsAsync(cik, normalizedTicker, companyfacts.value.contentHash);
    this.loadedSnapshots.set(key, snapshot);
    this.loadedMetrics.set(key, metrics);
    return { companyfacts, snapshot, metrics };
  }

  async preloadScoringEvidenceBatch(issuers: Array<{ issuerCik: string; ticker: string }>, concurrency = 4) {
    const unique = [...new Map(issuers.map((row) => [scoringKey(normalizeCik(row.issuerCik) ?? "", row.ticker), row])).values()];
    const limit = Math.max(1, Math.min(concurrency, 8));
    let index = 0;
    const workers = Array.from({ length: Math.min(limit, unique.length) }, async () => {
      while (index < unique.length) {
        const current = unique[index];
        index += 1;
        if (current) await this.preloadScoringEvidence(current.issuerCik, current.ticker);
      }
    });
    await Promise.all(workers);
  }

  private async readSnapshotAsync(issuerCik: string, ticker: string, evidenceHash: string): Promise<EvidenceRead<CanonicalSnapshotIntegrityRecord>> {
    if (!this.client) return this.unavailable();
    try {
      const rows = await this.client.query<SnapshotRow>(SNAPSHOT_SELECT, [
        issuerCik,
        ticker,
        evidenceHash,
        CANONICAL_RECONCILIATION_VERSION,
        CANONICAL_IDENTITY_MAP_VERSION,
        COMPANYFACTS_PARSER_VERSION,
      ]);
      const row = rows[0];
      if (!row) return missingRead("canonical snapshot integrity is missing");
      const freshness = parseMetricFreshness(row.metric_freshness);
      if (!freshness) return { status: "store_failure", value: null, reason: "canonical snapshot metric freshness could not be parsed" };
      if (normalizeCik(row.issuer_cik) !== issuerCik || normalizeAssetScoreTicker(row.ticker) !== ticker) {
        return missingRead("canonical snapshot identity does not match the issuer");
      }
      if (row.evidence_hash !== evidenceHash) {
        return { status: "hash_mismatch", value: null, reason: "canonical snapshot evidence hash does not match Companyfacts" };
      }
      if (row.scoring_path !== "canonical-stored-data" && row.scoring_path !== "shared-refresh") {
        return missingRead("canonical snapshot scoring path is invalid");
      }
      return okRead({
        snapshotId: row.snapshot_id,
        ticker,
        issuerCik,
        methodologyVersion: row.methodology_version,
        reconciliationVersion: row.reconciliation_version,
        identityMapVersion: row.identity_map_version,
        parserVersion: row.parser_version,
        evidenceHash: row.evidence_hash,
        universeVersion: row.universe_version,
        scoringPath: row.scoring_path,
        generatedAt: retrievedAtText(row.generated_at),
        metricFreshness: freshness,
        requiredMetricsReconciled: row.required_metrics_reconciled === true,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "database snapshot read failed";
      return { status: "store_failure", value: null, reason };
    }
  }

  private async readDerivedMetricsAsync(issuerCik: string, ticker: string, evidenceHash: string): Promise<EvidenceRead<DerivedCanonicalMetric[]>> {
    if (!this.client) return this.unavailable();
    try {
      const rows = await this.client.query<DerivedMetricRow>(DERIVED_METRICS_SELECT, [
        issuerCik,
        ticker,
        evidenceHash,
        CANONICAL_RECONCILIATION_VERSION,
        CANONICAL_IDENTITY_MAP_VERSION,
        COMPANYFACTS_PARSER_VERSION,
      ]);
      const metrics: DerivedCanonicalMetric[] = [];
      for (const row of rows) {
        const refs = parseObservationRefs(row.source_observation_refs);
        if (!refs) return { status: "store_failure", value: null, reason: "derived metric source observations could not be parsed" };
        if (normalizeCik(row.issuer_cik) !== issuerCik || normalizeAssetScoreTicker(row.ticker) !== ticker) {
          return missingRead("derived metric identity does not match the issuer");
        }
        if (row.evidence_hash !== evidenceHash) {
          return { status: "hash_mismatch", value: null, reason: "derived metric evidence hash does not match Companyfacts" };
        }
        metrics.push({
          issuerCik,
          ticker,
          metric: row.metric,
          value: asNumber(row.metric_value),
          periodEnd: dateText(row.period_end),
          status: row.reconciliation_status,
          scoringEligible: row.scoring_eligible === true,
          rejectionReason: row.rejection_reason,
          sourceObservationRefs: refs,
          reconciliationVersion: row.reconciliation_version,
          identityVersion: row.identity_version,
          evidenceHash: row.evidence_hash,
          parserVersion: row.parser_version,
          validatedAt: retrievedAtText(row.validated_at),
        });
      }
      return okRead(metrics);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "database derived metric read failed";
      return { status: "store_failure", value: null, reason };
    }
  }

  override readCompanyfacts(issuerCik: string): EvidenceRead<CompanyfactsRawEvidence> {
    if (!this.client) return this.unavailable();
    const cik = normalizeCik(issuerCik);
    if (!cik) return missingRead("issuer CIK is missing");
    return this.loaded.get(cik) ?? unloaded("database Companyfacts evidence has not been loaded");
  }

  readLoadedSnapshot(issuerCik: string, ticker: string): EvidenceRead<CanonicalSnapshotIntegrityRecord> {
    if (!this.client) return this.unavailable();
    const cik = normalizeCik(issuerCik);
    const normalizedTicker = normalizeAssetScoreTicker(ticker);
    if (!cik || !normalizedTicker) return missingRead("issuer identity is missing");
    return this.loadedSnapshots.get(scoringKey(cik, normalizedTicker)) ?? unloaded("database snapshot integrity has not been loaded");
  }

  override readSnapshotIntegrity(input: {
    issuerCik: string;
    ticker: string;
    evidenceHash: string;
    reconciliationVersion: string;
    identityMapVersion: string;
    parserVersion: string;
  }): EvidenceRead<CanonicalSnapshotIntegrityRecord> {
    const loaded = this.readLoadedSnapshot(input.issuerCik, input.ticker);
    if (loaded.status !== "ok" || !loaded.value) return loaded;
    if (
      loaded.value.evidenceHash !== input.evidenceHash
      || loaded.value.reconciliationVersion !== input.reconciliationVersion
      || loaded.value.identityMapVersion !== input.identityMapVersion
      || loaded.value.parserVersion !== input.parserVersion
    ) {
      return missingRead("canonical snapshot identity does not match the requested evidence");
    }
    return loaded;
  }

  override readDerivedMetrics(input: {
    issuerCik: string;
    ticker: string;
    evidenceHash: string;
    reconciliationVersion: string;
    identityVersion: string;
    parserVersion: string;
  }): EvidenceRead<DerivedCanonicalMetric[]> {
    if (!this.client) return this.unavailable();
    const cik = normalizeCik(input.issuerCik);
    const ticker = normalizeAssetScoreTicker(input.ticker);
    if (!cik || !ticker) return missingRead("issuer identity is missing");
    const loaded = this.loadedMetrics.get(scoringKey(cik, ticker)) ?? unloaded<DerivedCanonicalMetric[]>("database derived metrics have not been loaded");
    if (loaded.status !== "ok" || !loaded.value) return loaded;
    const matched = loaded.value.filter((row) =>
      row.evidenceHash === input.evidenceHash
      && row.reconciliationVersion === input.reconciliationVersion
      && row.identityVersion === input.identityVersion
      && row.parserVersion === input.parserVersion,
    );
    if (loaded.value.length && !matched.length) {
      return missingRead("derived metric identity does not match the requested evidence");
    }
    return okRead(matched);
  }

  override writeCompanyfacts(_evidence: Omit<CompanyfactsRawEvidence, "contentHash" | "payload"> & { contentHash?: string; payload?: unknown }): EvidenceWrite {
    if (!this.client) return { status: "store_failure", reason: "database evidence store is not connected" };
    return { status: "rejected", reason: "database writes must use the restricted ingestion writer" };
  }

  override writeDerivedMetrics(_metrics: DerivedCanonicalMetric[]): EvidenceWrite {
    if (!this.client) return { status: "store_failure", reason: "database evidence store is not connected" };
    return { status: "rejected", reason: "database writes must use the restricted ingestion writer" };
  }

  override writeSnapshotIntegrity(_record: CanonicalSnapshotIntegrityRecord): EvidenceWrite {
    if (!this.client) return { status: "store_failure", reason: "database evidence store is not connected" };
    return { status: "rejected", reason: "database writes must use the restricted ingestion writer" };
  }
}

export function createDatabaseEvidenceStore(client: EvidenceQueryClient | null) {
  return new DatabaseEvidenceStore(client);
}

export function isDatabaseEvidenceStore(store: CanonicalEvidenceStore | null): store is DatabaseEvidenceStore {
  return store?.kind === "database" && store instanceof DatabaseEvidenceStore;
}

export type { CompanyfactsObservation, DerivedCanonicalMetric, ParsedFilingEvidence, RawFilingEvidence };
