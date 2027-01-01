import { activateEvidenceStoreAdapter } from "./canonical-evidence-select";

export function activateFilesystemEvidenceStoreForTests() {
  return activateEvidenceStoreAdapter({ kind: "filesystem" });
}
