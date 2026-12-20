/** Versioned single-ticker SEC candidate manifest. Hash is always recalculated. */

import { createHash } from "node:crypto";
import { normalizeDate, secFactKey, type SecIngestRow } from "./sec-ingest-accounting";

export const SEC_TICKER_MANIFEST_SCHEMA = "x5.13-sec-ticker-manifest-1";

export const SEC_TICKER_EXPECTED_OUTCOMES = [
  "records_inserted",
  "records_updated",
  "records_unchanged",
  "records_retained_conflict",
  "records_retained_older_or_invalid",
] as const;

export type SecTickerExpectedOutcome = (typeof SEC_TICKER_EXPECTED_OUTCOMES)[number];

export type SecTickerManifestCandidate = {
  ticker: string;
  concept: string;
  period_end: string;
  method: string;
  filed: string | null;
  fingerprint: string;
  expectedOutcome: SecTickerExpectedOutcome | "unresolved";
  unresolved: boolean;
};

export type SecTickerManifest = {
  schemaVersion: string;
  ticker: string;
  cik: string;
  concepts: string[];
  periodRange: { min: string; max: string };
  filingCutoff: string;
  candidateCount: number;
  candidates: SecTickerManifestCandidate[];
  manifestHash: string;
};

export function fingerprintSecFact(row: Pick<SecIngestRow, "ticker" | "concept" | "period_end" | "method" | "value" | "unit" | "form" | "accession" | "filed" | "validation_status" | "limitation">): string {
  const canonical = [
    row.ticker,
    row.concept,
    normalizeDate(row.period_end) ?? row.period_end,
    row.method,
    row.value == null ? "" : String(row.value),
    row.unit ?? "",
    row.form ?? "",
    row.accession ?? "",
    row.filed ?? "",
    row.validation_status ?? "",
    row.limitation ?? "",
  ].join("|");
  return createHash("sha256").update(canonical).digest("hex");
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

function candidateSortKey(candidate: SecTickerManifestCandidate): string {
  return `${candidate.ticker}|${candidate.concept}|${candidate.period_end}|${candidate.method}`;
}

export function canonicalizeManifest(manifest: Omit<SecTickerManifest, "manifestHash"> | SecTickerManifest): Omit<SecTickerManifest, "manifestHash"> {
  return {
    schemaVersion: manifest.schemaVersion,
    ticker: manifest.ticker,
    cik: manifest.cik,
    concepts: [...manifest.concepts].sort(),
    periodRange: { min: manifest.periodRange.min, max: manifest.periodRange.max },
    filingCutoff: manifest.filingCutoff,
    candidateCount: manifest.candidateCount,
    candidates: [...manifest.candidates]
      .map((candidate) => ({
        ticker: candidate.ticker,
        concept: candidate.concept,
        period_end: candidate.period_end,
        method: candidate.method,
        filed: candidate.filed,
        fingerprint: candidate.fingerprint,
        expectedOutcome: candidate.expectedOutcome,
        unresolved: candidate.unresolved,
      }))
      .sort((left, right) => candidateSortKey(left).localeCompare(candidateSortKey(right))),
  };
}

export function hashManifest(manifest: Omit<SecTickerManifest, "manifestHash"> | SecTickerManifest): string {
  return createHash("sha256").update(canonicalJson(canonicalizeManifest(manifest))).digest("hex");
}

export function withManifestHash(manifest: Omit<SecTickerManifest, "manifestHash">): SecTickerManifest {
  const canonical = canonicalizeManifest(manifest);
  return { ...canonical, manifestHash: hashManifest(canonical) };
}

export type ManifestVerification = {
  ok: boolean;
  errors: string[];
  recalculatedHash: string;
};

export function verifyManifestAgainstCandidates(options: {
  manifest: SecTickerManifest;
  ticker: string;
  cik: string;
  candidates: SecIngestRow[];
}): ManifestVerification {
  const errors: string[] = [];
  const { manifest, ticker, cik, candidates } = options;
  const recalculatedHash = hashManifest(manifest);

  if (manifest.schemaVersion !== SEC_TICKER_MANIFEST_SCHEMA) {
    errors.push(`unsupported schemaVersion ${manifest.schemaVersion}`);
  }
  if (manifest.manifestHash !== recalculatedHash) {
    errors.push("manifest hash is invalid");
  }
  if (manifest.ticker !== ticker) errors.push("manifest ticker differs");
  if (manifest.cik !== cik) errors.push("manifest CIK differs");
  if (manifest.candidateCount !== candidates.length) errors.push("candidate count differs");
  if (manifest.candidateCount !== manifest.candidates.length) errors.push("manifest candidateCount does not match candidate list");

  const manifestKeys = manifest.candidates.map((candidate) => secFactKey(candidate));
  if (new Set(manifestKeys).size !== manifestKeys.length) errors.push("manifest contains duplicate primary keys");

  const reconstructed = new Map(candidates.map((row) => [secFactKey(row), row]));
  const approved = new Map(manifest.candidates.map((candidate) => [secFactKey(candidate), candidate]));

  for (const key of reconstructed.keys()) {
    if (!approved.has(key)) errors.push(`unexpected candidate ${key}`);
  }
  for (const candidate of manifest.candidates) {
    const key = secFactKey(candidate);
    const row = reconstructed.get(key);
    if (!row) {
      errors.push(`missing candidate ${key}`);
      continue;
    }
    if (candidate.ticker !== ticker || row.ticker !== ticker) errors.push(`cross-ticker candidate ${key}`);
    if (candidate.unresolved || candidate.expectedOutcome === "unresolved") {
      errors.push(`unresolved expected outcome for ${key}`);
    }
    if (!SEC_TICKER_EXPECTED_OUTCOMES.includes(candidate.expectedOutcome as SecTickerExpectedOutcome)) {
      errors.push(`invalid expected outcome for ${key}`);
    }
    if ((normalizeDate(candidate.filed) ?? candidate.filed) !== (normalizeDate(row.filed) ?? row.filed ?? null)) {
      errors.push(`filed date differs for ${key}`);
    }
    if (candidate.fingerprint !== fingerprintSecFact(row)) errors.push(`fingerprint differs for ${key}`);
    if (!manifest.concepts.includes(candidate.concept) || !manifest.concepts.includes(row.concept)) {
      errors.push(`out-of-scope concept ${candidate.concept}`);
    }
    const period = normalizeDate(row.period_end) ?? row.period_end;
    if (period < manifest.periodRange.min || period > manifest.periodRange.max) {
      errors.push(`out-of-scope period ${period}`);
    }
    const filed = normalizeDate(row.filed);
    if (!filed || filed > manifest.filingCutoff) errors.push(`filing after cutoff for ${key}`);
    if (row.concept.startsWith("metric:") || row.method.startsWith("metric:")) {
      errors.push(`metric candidate rejected ${key}`);
    }
  }

  return { ok: errors.length === 0, errors, recalculatedHash };
}
