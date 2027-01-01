import { createDatabaseEvidenceStore, type EvidenceQueryClient } from "./canonical-evidence-database";
import { createEvidenceQueryClientFromEnvironment } from "./canonical-evidence-query-client";
import { createLocalDurableEvidenceStore } from "./canonical-evidence-durable";
import { createFilesystemEvidenceStore } from "./canonical-evidence-filesystem";
import { MemoryEvidenceStore } from "./canonical-evidence-memory";
import {
  resetEvidenceStoreAdapter,
  selectEvidenceStoreAdapter,
  type CanonicalEvidenceStore,
  type EvidenceStoreKind,
} from "./canonical-evidence-store";

export function activateEvidenceStoreAdapter(options: {
  kind: EvidenceStoreKind;
  durableRoot?: string;
  filesystemRoots?: string[];
  databaseClient?: EvidenceQueryClient | null;
  memoryStore?: MemoryEvidenceStore;
}): CanonicalEvidenceStore | null {
  if (options.kind === "none") {
    resetEvidenceStoreAdapter();
    return null;
  }
  if (options.kind === "memory") {
    return selectEvidenceStoreAdapter("memory", options.memoryStore ?? new MemoryEvidenceStore());
  }
  if (options.kind === "filesystem") {
    return selectEvidenceStoreAdapter("filesystem", createFilesystemEvidenceStore(options.filesystemRoots));
  }
  if (options.kind === "local-durable") {
    if (!options.durableRoot) {
      resetEvidenceStoreAdapter();
      throw new Error("local durable evidence store requires an explicit root");
    }
    return selectEvidenceStoreAdapter("local-durable", createLocalDurableEvidenceStore(options.durableRoot));
  }
  if (options.kind === "database") {
    return selectEvidenceStoreAdapter("database", createDatabaseEvidenceStore(options.databaseClient ?? null));
  }
  resetEvidenceStoreAdapter();
  throw new Error(`unsupported evidence store adapter ${String(options.kind)}`);
}

export function activateEvidenceStoreFromEnvironment(env: NodeJS.ProcessEnv = process.env) {
  const kind = env.ASSETSCORE_EVIDENCE_ADAPTER as EvidenceStoreKind | undefined;
  if (!kind) return null;
  if (kind === "local-durable") {
    return activateEvidenceStoreAdapter({ kind, durableRoot: env.ASSETSCORE_EVIDENCE_DURABLE_ROOT });
  }
  if (kind === "database") {
    const databaseClient = createEvidenceQueryClientFromEnvironment(env);
    if (!databaseClient) {
      resetEvidenceStoreAdapter();
      throw new Error("database evidence adapter requires ASSETSCORE_EVIDENCE_DATABASE_URL");
    }
    return activateEvidenceStoreAdapter({
      kind: "database",
      databaseClient,
    });
  }
  return activateEvidenceStoreAdapter({ kind });
}
