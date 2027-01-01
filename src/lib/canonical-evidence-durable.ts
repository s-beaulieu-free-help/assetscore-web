import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { MemoryEvidenceStore } from "./canonical-evidence-memory";
import {
  missingRead,
  okRead,
  parseCompanyfactsPayload,
  type CanonicalEvidenceStore,
  type CompanyfactsRawEvidence,
  type DerivedCanonicalMetric,
  type EvidenceRead,
  type EvidenceWrite,
  type ParsedFilingEvidence,
  type RawFilingEvidence,
} from "./canonical-evidence-store";
import { normalizeCik } from "./security-identity";

export const LOCAL_DURABLE_EVIDENCE_ADAPTER_ID = "local-durable-filesystem";

function safeName(value: string) {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

export class LocalDurableEvidenceStore extends MemoryEvidenceStore implements CanonicalEvidenceStore {
  override readonly kind = "local-durable" as const;
  readonly adapterId = LOCAL_DURABLE_EVIDENCE_ADAPTER_ID;

  constructor(private readonly root: string) {
    super();
    mkdirSync(this.root, { recursive: true });
    this.reload();
  }

  private file(kind: string, name: string) {
    return path.join(this.root, kind, `${safeName(name)}.json`);
  }

  private persist(kind: string, name: string, value: unknown) {
    mkdirSync(path.join(this.root, kind), { recursive: true });
    writeFileSync(this.file(kind, name), JSON.stringify(value), "utf8");
  }

  private reload() {
    const loadDir = <T,>(kind: string, apply: (row: T) => void) => {
      const dir = path.join(this.root, kind);
      if (!existsSync(dir)) return;
      for (const name of readdirSync(dir)) {
        if (!name.endsWith(".json")) continue;
        apply(JSON.parse(readFileSync(path.join(dir, name), "utf8")) as T);
      }
    };
    loadDir<CompanyfactsRawEvidence>("companyfacts", (row) => {
      super.writeCompanyfacts(row);
    });
    loadDir<RawFilingEvidence>("raw-filings", (row) => {
      super.writeRawFiling(row);
    });
    loadDir<ParsedFilingEvidence>("parsed-filings", (row) => {
      super.writeParsedFiling(row);
    });
    loadDir<DerivedCanonicalMetric[]>("derived", (rows) => {
      super.writeDerivedMetrics(rows);
    });
    loadDir<import("./canonical-evidence-memory").CanonicalSnapshotIntegrityRecord>("snapshots", (row) => {
      super.writeSnapshotIntegrity(row);
    });
  }

  override writeCompanyfacts(evidence: Omit<CompanyfactsRawEvidence, "contentHash" | "payload"> & { contentHash?: string; payload?: unknown }): EvidenceWrite {
    const result = super.writeCompanyfacts(evidence);
    if (result.status === "inserted") {
      const stored = super.readCompanyfacts(evidence.issuerCik);
      if (stored.value) this.persist("companyfacts", stored.value.issuerCik, stored.value);
    }
    return result;
  }

  override readCompanyfacts(issuerCik: string): EvidenceRead<CompanyfactsRawEvidence> {
    const cik = normalizeCik(issuerCik);
    if (!cik) return missingRead("issuer CIK is missing");
    const file = this.file("companyfacts", cik);
    if (!existsSync(file)) return super.readCompanyfacts(cik);
    try {
      const stored = JSON.parse(readFileSync(file, "utf8")) as CompanyfactsRawEvidence;
      const parsed = parseCompanyfactsPayload(stored.rawPayload, cik, stored.contentHash);
      if (parsed.status !== "ok" || !parsed.value) return parsed;
      return okRead({ ...parsed.value, sourceUrl: stored.sourceUrl, retrievedAt: stored.retrievedAt, sourceIdentity: stored.sourceIdentity });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "durable evidence read failed";
      return { status: "store_failure", value: null, reason };
    }
  }

  override writeRawFiling(evidence: RawFilingEvidence): EvidenceWrite {
    const result = super.writeRawFiling(evidence);
    if (result.status === "inserted") this.persist("raw-filings", `${evidence.issuerCik}-${evidence.accession}-${evidence.document}-${evidence.contentHash}`, evidence);
    return result;
  }

  override writeParsedFiling(evidence: ParsedFilingEvidence): EvidenceWrite {
    const result = super.writeParsedFiling(evidence);
    if (result.status === "inserted") {
      this.persist("parsed-filings", `${evidence.issuerCik}-${evidence.accession}-${evidence.document}-${evidence.parserVersion}-${evidence.contentHash}`, evidence);
    }
    return result;
  }

  override writeDerivedMetrics(metrics: DerivedCanonicalMetric[]): EvidenceWrite {
    const result = super.writeDerivedMetrics(metrics);
    if (result.status === "inserted" && metrics[0]) {
      this.persist("derived", `${metrics[0].issuerCik}-${metrics[0].ticker}-${metrics[0].evidenceHash}-${metrics[0].reconciliationVersion}`, metrics);
    }
    return result;
  }

  override writeSnapshotIntegrity(record: import("./canonical-evidence-memory").CanonicalSnapshotIntegrityRecord) {
    const result = super.writeSnapshotIntegrity(record);
    if (result.status === "inserted") {
      this.persist("snapshots", `${record.issuerCik}-${record.ticker}-${record.evidenceHash}-${record.reconciliationVersion}`, record);
    }
    return result;
  }
}

export function createLocalDurableEvidenceStore(root: string) {
  return new LocalDurableEvidenceStore(root);
}
