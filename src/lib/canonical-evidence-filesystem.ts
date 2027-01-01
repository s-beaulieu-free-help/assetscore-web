import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { MemoryEvidenceStore } from "./canonical-evidence-memory";
import {
  missingRead,
  okRead,
  parseCompanyfactsPayload,
  rawContentHash,
  type CanonicalEvidenceStore,
  type CompanyfactsRawEvidence,
  type EvidenceRead,
  type EvidenceWrite,
} from "./canonical-evidence-store";
import { normalizeCik } from "./security-identity";

export const FILESYSTEM_EVIDENCE_ADAPTER_ID = "local-development-filesystem";

const PHASE_FIXTURE_ROOTS = ["m5-phase3", "m5-phase2", "m5-phase1"].map((name) =>
  path.join(process.cwd(), "src", "lib", "fixtures", name, "companyfacts"),
);
const LOCAL_AUDIT_CACHE = "C:\\Users\\Admin\\assetscore-x533-prod-integrate\\.audit-sec\\companyfacts";

type ParsedCacheEntry = {
  mtimeMs: number;
  size: number;
  contentHash: string;
};

export class FilesystemEvidenceStore extends MemoryEvidenceStore implements CanonicalEvidenceStore {
  override readonly kind = "filesystem" as const;
  readonly adapterId = FILESYSTEM_EVIDENCE_ADAPTER_ID;
  private readonly parsed = new Map<string, ParsedCacheEntry>();

  constructor(private readonly roots = [...PHASE_FIXTURE_ROOTS, LOCAL_AUDIT_CACHE]) {
    super();
  }

  private locate(cik: string) {
    return this.roots.map((root) => path.join(root, `${cik}.json`)).find((candidate) => existsSync(candidate)) ?? null;
  }

  override readCompanyfacts(issuerCik: string): EvidenceRead<CompanyfactsRawEvidence> {
    const memory = super.readCompanyfacts(issuerCik);
    if (memory.status === "ok") return memory;
    const cik = normalizeCik(issuerCik);
    if (!cik) return missingRead("issuer CIK is missing");
    const file = this.locate(cik);
    if (!file) return missingRead("stored Companyfacts evidence is missing");
    try {
      const stat = statSync(file);
      const cached = this.parsed.get(cik);
      const rawPayload = readFileSync(file, "utf8");
      const contentHash = cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size
        ? cached.contentHash
        : rawContentHash(rawPayload);
      const parsed = parseCompanyfactsPayload(rawPayload, cik, contentHash);
      if (parsed.status !== "ok" || !parsed.value) return parsed;
      const evidence: CompanyfactsRawEvidence = {
        ...parsed.value,
        rawPayload: "",
        sourceUrl: `local-filesystem:${file}`,
        retrievedAt: new Date(stat.mtimeMs).toISOString(),
        sourceIdentity: FILESYSTEM_EVIDENCE_ADAPTER_ID,
      };
      this.parsed.set(cik, { mtimeMs: stat.mtimeMs, size: stat.size, contentHash });
      return okRead(evidence);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "filesystem evidence read failed";
      return { status: "store_failure", value: null, reason };
    }
  }

  override writeCompanyfacts(): EvidenceWrite {
    return { status: "rejected", reason: "filesystem evidence adapter is read-only" };
  }
}

export function createFilesystemEvidenceStore(roots?: string[]) {
  return new FilesystemEvidenceStore(roots);
}
