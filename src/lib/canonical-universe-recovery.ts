import { ingestCompanyfactsEvidence, type CompanyfactsIngestInput } from "./canonical-evidence-ingest";
import { redactEvidenceIngestText, type EvidenceWriter } from "./canonical-evidence-ingest-writer";
import { extractCompanyfactsObservations, rawContentHash } from "./canonical-evidence-store";
import {
  PRESERVED_PRODUCTION_CIKS,
  remainingUniqueIssuerCiks,
  tickersForIssuerCik,
  universeIdentityResolver,
} from "./canonical-universe-dry-run";
import { lookupMappedIssuerCik } from "./issuer-cik-map";
import { COMPANYFACTS_PARSER_VERSION } from "./canonical-versions";
import { normalizeAssetScoreTicker, normalizeCik } from "./security-identity";

export const STAGE1_RECOVERY_CIK_COUNT = 35;
export const STAGE1_RECOVERY_BATCH_SIZE = 8;
export const STAGE1_RECOVERY_CONCURRENCY = 1;
export const STAGE1_ACCEPTED_CIK_COUNT = 477;

export const STAGE1_RECOVERY_CIKS = [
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

export type RecoveryOutcome = "ACCEPTED" | "REJECTED" | "AMBIGUOUS";

export type RecoveryCikRecord = {
  issuerCik: string;
  tickers: string[];
  payloadHash: string;
  expectedObservationCount: number;
  outcome: RecoveryOutcome;
  errorCategory: string | null;
  errorMessage: string | null;
  executedAt: string;
  skippedExisting: boolean;
};

export type RecoveryHashPresence = {
  present: boolean;
  contentHash?: string | null;
};

export type RecoveryHashReconciler = (input: {
  issuerCik: string;
  contentHash: string;
}) => Promise<RecoveryHashPresence>;

const RECOVERY_CIK_SET = new Set<string>(STAGE1_RECOVERY_CIKS);
const PRESERVED_CIK_SET = new Set<string>(PRESERVED_PRODUCTION_CIKS);

export function stage1AcceptedCikAllowlist() {
  return remainingUniqueIssuerCiks().filter((cik) => !RECOVERY_CIK_SET.has(cik));
}

export function assertStage1RecoveryAllowlist(allowlist: readonly string[] = STAGE1_RECOVERY_CIKS): string[] {
  if (allowlist.length !== STAGE1_RECOVERY_CIK_COUNT) {
    throw new Error("stage 1 recovery allowlist must contain exactly 35 CIKs");
  }
  const unique = new Set(allowlist);
  if (unique.size !== STAGE1_RECOVERY_CIK_COUNT) {
    throw new Error("stage 1 recovery allowlist contains duplicate CIKs");
  }
  for (const cik of allowlist) {
    const normalized = normalizeCik(cik);
    if (!normalized || !RECOVERY_CIK_SET.has(normalized)) {
      throw new Error("stage 1 recovery allowlist cannot expand beyond the exact 35 unresolved CIKs");
    }
    if (PRESERVED_CIK_SET.has(normalized)) {
      throw new Error("stage 1 recovery allowlist cannot include preserved canary CIKs");
    }
    const tickers = tickersForIssuerCik(normalized);
    if (!tickers.length) throw new Error("stage 1 recovery CIK is missing from the bundled identity map");
    for (const ticker of tickers) {
      const mapped = lookupMappedIssuerCik(ticker);
      if (mapped !== normalized) throw new Error("ticker CIK does not match the bundled identity map");
      if (!normalizeAssetScoreTicker(ticker)) throw new Error("stage 1 recovery ticker is malformed");
    }
  }
  const accepted = stage1AcceptedCikAllowlist();
  if (accepted.length !== STAGE1_ACCEPTED_CIK_COUNT) {
    throw new Error("stage 1 accepted CIK count is not 477");
  }
  if (accepted.some((cik) => unique.has(cik))) {
    throw new Error("stage 1 recovery write set includes a previously accepted CIK");
  }
  return [...allowlist];
}

export function recoveryTickersForCik(issuerCik: string) {
  return tickersForIssuerCik(issuerCik).sort();
}

export function companyfactsRecoveryInputForCik(input: {
  issuerCik: string;
  rawPayload: string;
  retrievedAt: string;
}): CompanyfactsIngestInput {
  const issuerCik = normalizeCik(input.issuerCik);
  if (!issuerCik) throw new Error("issuer CIK is missing");
  if (!RECOVERY_CIK_SET.has(issuerCik)) {
    throw new Error("stage 1 recovery CIK is outside the authorized allowlist");
  }
  for (const ticker of recoveryTickersForCik(issuerCik)) {
    if (lookupMappedIssuerCik(ticker) !== issuerCik) {
      throw new Error("ticker CIK does not match the bundled identity map");
    }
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

export function expectedRecoveryObservationCount(issuerCik: string, rawPayload: string) {
  const contentHash = rawContentHash(rawPayload);
  return extractCompanyfactsObservations({
    issuerCik,
    payload: JSON.parse(rawPayload),
    contentHash,
    parserVersion: COMPANYFACTS_PARSER_VERSION,
  }).length;
}

function classifyFailure(reason: string): { outcome: RecoveryOutcome; errorCategory: string } {
  if (/ambiguous evidence write|hash reconciliation is required|timeout|Query read timeout|canceling statement due to statement timeout/i.test(reason)) {
    return { outcome: "AMBIGUOUS", errorCategory: "timeout_or_connection" };
  }
  if (/hash|identity|allowlist|malformed|required|mismatch|preserved|Companyfacts only/i.test(reason)) {
    return { outcome: "REJECTED", errorCategory: "rejected" };
  }
  return { outcome: "REJECTED", errorCategory: "writer_rejected" };
}

function record(input: {
  issuerCik: string;
  payloadHash: string;
  expectedObservationCount: number;
  outcome: RecoveryOutcome;
  errorCategory?: string | null;
  errorMessage?: string | null;
  executedAt: string;
  skippedExisting?: boolean;
}): RecoveryCikRecord {
  return {
    issuerCik: input.issuerCik,
    tickers: recoveryTickersForCik(input.issuerCik),
    payloadHash: input.payloadHash,
    expectedObservationCount: input.expectedObservationCount,
    outcome: input.outcome,
    errorCategory: input.errorCategory ?? null,
    errorMessage: input.errorMessage ? redactEvidenceIngestText(input.errorMessage) : null,
    executedAt: input.executedAt,
    skippedExisting: input.skippedExisting === true,
  };
}

export async function dryRunStage1Recovery(input: {
  payloads: Map<string, string>;
  retrievedAt?: string;
}) {
  const allowlist = assertStage1RecoveryAllowlist();
  const executedAt = input.retrievedAt ?? new Date().toISOString();
  const records: RecoveryCikRecord[] = [];
  for (const cik of allowlist) {
    const rawPayload = input.payloads.get(cik);
    if (!rawPayload) throw new Error(`cached Companyfacts payload is missing for ${cik}`);
    const ingestInput = companyfactsRecoveryInputForCik({
      issuerCik: cik,
      rawPayload,
      retrievedAt: executedAt,
    });
    const result = await ingestCompanyfactsEvidence(ingestInput, {
      execute: false,
      identityResolver: universeIdentityResolver(),
    });
    if (result.status !== "accepted") {
      throw new Error(`${cik} recovery dry-run was rejected`);
    }
    records.push(record({
      issuerCik: cik,
      payloadHash: result.contentHash ?? rawContentHash(rawPayload),
      expectedObservationCount: result.observationCount,
      outcome: "ACCEPTED",
      executedAt,
    }));
  }
  return {
    mode: "dry-run" as const,
    recoveryCikCount: records.length,
    acceptedCikCountExcluded: stage1AcceptedCikAllowlist().length,
    records,
  };
}

export async function executeStage1Recovery(input: {
  payloads: Map<string, string>;
  writer: EvidenceWriter;
  hashReconciler: RecoveryHashReconciler;
  retrievedAt?: string;
}) {
  const allowlist = assertStage1RecoveryAllowlist();
  const records: RecoveryCikRecord[] = [];
  for (const cik of allowlist) {
    const executedAt = new Date().toISOString();
    const rawPayload = input.payloads.get(cik);
    if (!rawPayload) {
      records.push(record({
        issuerCik: cik,
        payloadHash: "",
        expectedObservationCount: 0,
        outcome: "REJECTED",
        errorCategory: "missing_payload",
        errorMessage: `cached Companyfacts payload is missing for ${cik}`,
        executedAt,
      }));
      break;
    }
    const ingestInput = companyfactsRecoveryInputForCik({
      issuerCik: cik,
      rawPayload,
      retrievedAt: executedAt,
    });
    const payloadHash = ingestInput.expectedHash!;
    const expectedObservationCount = expectedRecoveryObservationCount(cik, rawPayload);
    const existing = await input.hashReconciler({ issuerCik: cik, contentHash: payloadHash });
    if (existing.present) {
      if (!existing.contentHash || existing.contentHash !== payloadHash) {
        records.push(record({
          issuerCik: cik,
          payloadHash,
          expectedObservationCount,
          outcome: "REJECTED",
          errorCategory: "hash_mismatch",
          errorMessage: "existing Companyfacts hash does not match the approved payload",
          executedAt,
        }));
        break;
      }
      records.push(record({
        issuerCik: cik,
        payloadHash,
        expectedObservationCount,
        outcome: "ACCEPTED",
        executedAt,
        skippedExisting: true,
      }));
      continue;
    }
    const result = await ingestCompanyfactsEvidence(ingestInput, {
      writer: input.writer,
      execute: true,
      retryMode: "canary",
      identityResolver: universeIdentityResolver(),
    });
    if (result.status === "accepted") {
      records.push(record({
        issuerCik: cik,
        payloadHash,
        expectedObservationCount,
        outcome: "ACCEPTED",
        executedAt,
      }));
      continue;
    }
    const classified = classifyFailure(result.reason);
    records.push(record({
      issuerCik: cik,
      payloadHash,
      expectedObservationCount,
      outcome: classified.outcome,
      errorCategory: classified.errorCategory,
      errorMessage: result.reason,
      executedAt,
    }));
    break;
  }
  const unresolved = allowlist.filter((cik) => !records.some((row) => row.issuerCik === cik && row.outcome === "ACCEPTED"));
  return {
    mode: "execute" as const,
    records,
    unresolved,
    stopped: unresolved.length > 0,
  };
}

export function recoveryHasUnresolved(records: RecoveryCikRecord[], allowlist: readonly string[] = STAGE1_RECOVERY_CIKS) {
  return allowlist.some((cik) => !records.some((row) => row.issuerCik === cik && row.outcome === "ACCEPTED"));
}
