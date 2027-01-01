import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  approvedAcceptedEvidence,
  approvedPreservedEvidence,
  approvedRecoveryEvidence,
  assertApprovedStage1EvidenceInventory,
} from "./canonical-universe-recovery-approved";
import { extractCompanyfactsObservations, rawContentHash } from "./canonical-evidence-store";
import { COMPANYFACTS_PARSER_VERSION } from "./canonical-versions";
import {
  PRESERVED_PRODUCTION_CIKS,
  remainingUniqueIssuerCiks,
  remainingUniverseMembers,
  tickersForIssuerCik,
} from "./canonical-universe-dry-run";
import { lookupMappedIssuerCik } from "./issuer-cik-map";
import { normalizeAssetScoreTicker, normalizeCik } from "./security-identity";

export const STAGE2_FROZEN_RETRIEVED_AT = "2026-12-31T12:00:00.000Z";
export const STAGE2_TICKER_COUNT = 515;
export const STAGE2_CIK_COUNT = 512;
export const STAGE2_INVENTORY_VERSION = "phase12-stage2-derivation-515";

export type Stage2ApprovedCikEvidence = {
  issuerCik: string;
  contentHash: string;
  observationCount: number;
};

export function approvedStage2CikEvidence(): Stage2ApprovedCikEvidence[] {
  return [...approvedAcceptedEvidence(), ...approvedRecoveryEvidence()]
    .map((row) => ({
      issuerCik: row.issuerCik,
      contentHash: row.contentHash,
      observationCount: row.observationCount,
    }))
    .sort((left, right) => left.issuerCik.localeCompare(right.issuerCik));
}

export function assertFrozenStage2RetrievedAt(value: string | undefined) {
  if (value !== STAGE2_FROZEN_RETRIEVED_AT) {
    throw new Error(`Stage 2 retrievedAt must be the frozen value ${STAGE2_FROZEN_RETRIEVED_AT}`);
  }
  if (Number.isNaN(Date.parse(value))) {
    throw new Error("Stage 2 retrievedAt is not a valid timestamp");
  }
  return value;
}

export function stage2TickerAllowlist() {
  const members = remainingUniverseMembers();
  if (members.length !== STAGE2_TICKER_COUNT) {
    throw new Error("Stage 2 ticker allowlist is not 515");
  }
  const preservedTickers = new Set(["CAT", "ORCL", "ACN"]);
  const preservedCiks = new Set<string>(PRESERVED_PRODUCTION_CIKS);
  const seenTickers = new Set<string>();
  for (const member of members) {
    const ticker = normalizeAssetScoreTicker(member.ticker);
    const cik = normalizeCik(member.issuerCik);
    if (!ticker || !cik) throw new Error("Stage 2 identity is malformed");
    if (preservedTickers.has(ticker) || preservedCiks.has(cik)) {
      throw new Error("Stage 2 write scope cannot include CAT, ORCL, or ACN");
    }
    if (lookupMappedIssuerCik(ticker) !== cik) {
      throw new Error("ticker CIK does not match the bundled identity map");
    }
    if (seenTickers.has(ticker)) throw new Error("Stage 2 ticker allowlist contains duplicates");
    seenTickers.add(ticker);
  }
  const ciks = remainingUniqueIssuerCiks(members);
  if (ciks.length !== STAGE2_CIK_COUNT) {
    throw new Error("Stage 2 CIK allowlist is not 512");
  }
  return members;
}

export function assertApprovedStage2ObservationCount(
  issuerCik: string,
  payload: unknown,
  contentHash: string,
  expectedCount: number,
) {
  const observationCount = extractCompanyfactsObservations({
    issuerCik,
    payload,
    contentHash,
    parserVersion: COMPANYFACTS_PARSER_VERSION,
  }).length;
  if (observationCount !== expectedCount) {
    throw new Error(`cached Companyfacts observation count does not match the approved payload for ${issuerCik}`);
  }
  return observationCount;
}

export function loadStage2CachePayloads(cacheDir: string) {
  const expected = approvedStage2CikEvidence();
  const payloads = new Map<string, string>();
  for (const row of expected) {
    const cacheFile = path.join(cacheDir, `${row.issuerCik}.json`);
    if (!existsSync(cacheFile)) {
      throw new Error(`cached Companyfacts payload is missing for ${row.issuerCik}`);
    }
    payloads.set(row.issuerCik, readFileSync(cacheFile, "utf8"));
  }
  return payloads;
}

export function assertApprovedStage2Payloads(payloads: Map<string, string>) {
  assertApprovedStage1EvidenceInventory();
  const expected = approvedStage2CikEvidence();
  if (expected.length !== STAGE2_CIK_COUNT) {
    throw new Error("approved Stage 2 CIK inventory is not 512");
  }
  const expectedSet = new Set(expected.map((row) => row.issuerCik));
  if (expectedSet.size !== STAGE2_CIK_COUNT) {
    throw new Error("approved Stage 2 CIK inventory contains duplicates");
  }
  if (payloads.size !== STAGE2_CIK_COUNT) {
    throw new Error("Stage 2 cache payload count is not 512");
  }
  for (const cik of payloads.keys()) {
    if (!expectedSet.has(cik)) {
      throw new Error(`unexpected Stage 2 cache CIK ${cik}`);
    }
  }
  const members = stage2TickerAllowlist();
  const memberCiks = new Set(members.map((row) => row.issuerCik));
  if (memberCiks.size !== STAGE2_CIK_COUNT || [...memberCiks].some((cik) => !expectedSet.has(cik))) {
    throw new Error("Stage 2 ticker scope does not match the approved 512 CIK inventory");
  }

  for (const row of expected) {
    const rawPayload = payloads.get(row.issuerCik);
    if (!rawPayload) {
      throw new Error(`cached Companyfacts payload is missing for ${row.issuerCik}`);
    }
    const payloadHash = rawContentHash(rawPayload);
    if (payloadHash !== row.contentHash) {
      throw new Error(`cached Companyfacts hash does not match the approved payload for ${row.issuerCik}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawPayload);
    } catch {
      throw new Error(`cached Companyfacts payload is malformed for ${row.issuerCik}`);
    }
    assertApprovedStage2ObservationCount(row.issuerCik, parsed, payloadHash, row.observationCount);
  }
  for (const cik of PRESERVED_PRODUCTION_CIKS) {
    if (payloads.has(cik)) {
      throw new Error("Stage 2 cache validation cannot load preserved CAT/ORCL/ACN payloads");
    }
  }
  for (const member of members) {
    if (!payloads.has(member.issuerCik)) {
      throw new Error(`Stage 2 ticker ${member.ticker} is missing approved cache evidence`);
    }
    const tickers = tickersForIssuerCik(member.issuerCik);
    if (!tickers.includes(member.ticker)) {
      throw new Error(`Stage 2 ticker ${member.ticker} is missing from the bundled identity map`);
    }
  }
  return { members, payloads, expected };
}

export function assertApprovedStage2Cache(cacheDir: string) {
  return assertApprovedStage2Payloads(loadStage2CachePayloads(cacheDir));
}

export function approvedStage2EvidenceByCik() {
  return new Map(approvedStage2CikEvidence().map((row) => [row.issuerCik, row]));
}

export function approvedPreservedStage2Baseline() {
  return approvedPreservedEvidence();
}
