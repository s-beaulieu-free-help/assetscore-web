import approvedEvidence from "../data/stage1-companyfacts-approved-evidence.json";
import { rawContentHash } from "./canonical-evidence-store";
import { PRESERVED_PRODUCTION_CIKS, remainingUniqueIssuerCiks } from "./canonical-universe-dry-run";

export type ApprovedCompanyfactsEvidence = {
  issuerCik: string;
  contentHash: string;
  observationCount: number;
};

export type ApprovedPreservedEvidence = ApprovedCompanyfactsEvidence & {
  ticker: string;
};

const APPROVED = approvedEvidence as {
  version: string;
  preserved: ApprovedPreservedEvidence[];
  accepted: ApprovedCompanyfactsEvidence[];
  recovery: ApprovedCompanyfactsEvidence[];
  totals: {
    prewriteRaw: number;
    prewriteObservations: number;
    postwriteRaw: number;
    postwriteObservations: number;
    derivedMetrics: number;
    snapshots: number;
    acceptedObservationCount: number;
    recoveryObservationCount: number;
    preservedObservationCount: number;
  };
};

const RECOVERY_CIKS = [
  "0000004127",
  "0000006281",
  "0000020286",
  "0000021076",
  "0000021344",
  "0000036104",
  "0000036270",
  "0000040704",
  "0000049826",
  "0000051253",
  "0000072331",
  "0000073124",
  "0000073309",
  "0000074208",
  "0000092122",
  "0000092380",
  "0000096021",
  "0000715957",
  "0000831259",
  "0000832101",
  "0000833444",
  "0000842023",
  "0000860730",
  "0000874766",
  "0000895126",
  "0000896159",
  "0000927653",
  "0001099590",
  "0001099800",
  "0001100682",
  "0001137789",
  "0001156375",
  "0001283699",
  "0001393052",
  "0001393311",
] as const;

export const STAGE1_APPROVED_EVIDENCE_VERSION = APPROVED.version;
export const STAGE1_PREWRITE_RAW_COUNT = APPROVED.totals.prewriteRaw;
export const STAGE1_PREWRITE_OBSERVATION_COUNT = APPROVED.totals.prewriteObservations;
export const STAGE1_POSTWRITE_RAW_COUNT = APPROVED.totals.postwriteRaw;
export const STAGE1_POSTWRITE_OBSERVATION_COUNT = APPROVED.totals.postwriteObservations;
export const STAGE1_DERIVED_METRIC_COUNT = APPROVED.totals.derivedMetrics;
export const STAGE1_SNAPSHOT_COUNT = APPROVED.totals.snapshots;
export const STAGE1_RECOVERY_OBSERVATION_COUNT = APPROVED.totals.recoveryObservationCount;

export function approvedPreservedEvidence() {
  return APPROVED.preserved;
}

export function approvedAcceptedEvidence() {
  return APPROVED.accepted;
}

export function approvedRecoveryEvidence() {
  return APPROVED.recovery;
}

export function approvedEvidenceByCik() {
  return new Map(
    [...APPROVED.preserved, ...APPROVED.accepted, ...APPROVED.recovery].map((row) => [row.issuerCik, row]),
  );
}

export function assertApprovedStage1EvidenceInventory() {
  if (APPROVED.version !== "phase12-stage1-recovery-35") {
    throw new Error("approved Stage 1 evidence version is not the recovery inventory");
  }
  if (APPROVED.preserved.length !== 3) throw new Error("approved preserved evidence must contain CAT, ORCL and ACN");
  if (APPROVED.accepted.length !== 477) throw new Error("approved accepted evidence must contain 477 CIKs");
  if (APPROVED.recovery.length !== 35) throw new Error("approved recovery evidence must contain 35 CIKs");
  const recoverySet = new Set<string>(RECOVERY_CIKS);
  const acceptedAllowlist = remainingUniqueIssuerCiks().filter((cik) => !recoverySet.has(cik));
  const acceptedSet = new Set(APPROVED.accepted.map((row) => row.issuerCik));
  if (acceptedAllowlist.length !== 477 || acceptedAllowlist.some((cik) => !acceptedSet.has(cik)) || acceptedSet.size !== 477) {
    throw new Error("approved accepted evidence does not match the 477 accepted CIK allowlist");
  }
  if (RECOVERY_CIKS.some((cik) => !APPROVED.recovery.some((row) => row.issuerCik === cik))) {
    throw new Error("approved recovery evidence does not match the exact 35-CIK allowlist");
  }
  if (APPROVED.preserved.some((row, index) => row.issuerCik !== PRESERVED_PRODUCTION_CIKS[index])) {
    throw new Error("approved preserved evidence does not match CAT, ORCL and ACN");
  }
  if (APPROVED.accepted.some((row) => recoverySet.has(row.issuerCik))) {
    throw new Error("approved accepted evidence overlaps the recovery allowlist");
  }
  const recoveryObservations = APPROVED.recovery.reduce((sum, row) => sum + row.observationCount, 0);
  if (recoveryObservations !== 1_030_436) {
    throw new Error("approved recovery observation count is not 1030436");
  }
  return APPROVED;
}

export function assertApprovedCachedPayload(issuerCik: string, rawPayload: string) {
  const approved = approvedEvidenceByCik().get(issuerCik);
  if (!approved) throw new Error(`approved Companyfacts evidence is missing for ${issuerCik}`);
  const payloadHash = rawContentHash(rawPayload);
  if (payloadHash !== approved.contentHash) {
    throw new Error(`cached Companyfacts hash does not match the approved payload for ${issuerCik}`);
  }
  return approved;
}

export function assertApprovedRecoveryPayloads(payloads: Map<string, string>) {
  assertApprovedStage1EvidenceInventory();
  for (const row of APPROVED.recovery) {
    const rawPayload = payloads.get(row.issuerCik);
    if (!rawPayload) throw new Error(`cached Companyfacts payload is missing for ${row.issuerCik}`);
    const approved = assertApprovedCachedPayload(row.issuerCik, rawPayload);
    if (approved.observationCount !== row.observationCount) {
      throw new Error(`approved observation count mismatch for ${row.issuerCik}`);
    }
  }
}
