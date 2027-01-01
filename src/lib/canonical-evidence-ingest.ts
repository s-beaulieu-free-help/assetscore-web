import { COMPANYFACTS_PARSER_VERSION } from "./canonical-versions";
import {
  extractCompanyfactsObservations,
  parseCompanyfactsPayload,
  rawContentHash,
} from "./canonical-evidence-store";
import {
  redactEvidenceIngestText,
  type EvidenceWriter,
} from "./canonical-evidence-ingest-writer";
import { filingContentHash } from "./filing-evidence-persistence";
import { filingDocumentUrl, selectDiagnosticFilings } from "./filing-selection";
import { parseInlineXbrlFiling } from "./inline-xbrl-parser";
import { createSecRequestPolicy, type SecRequestPolicy } from "./sec-request-policy";
import {
  filingObservationMatchesIssuer,
  identityAllowsFilingEvidence,
  normalizeAssetScoreTicker,
  normalizeCik,
  type SecurityIdentity,
} from "./security-identity";
import { XBRL_PARSER_VERSION, type FilingObservation } from "./xbrl-observation";

export const EVIDENCE_INGEST_BOUNDS = {
  maxBatchSize: 8,
  maxConcurrency: 2,
  maxAttempts: 3,
  writerTimeoutMs: 15_000,
  secTimeoutMs: 20_000,
  secMinIntervalMs: 200,
} as const;

export type IngestIdentityResolver = (
  ticker: string,
  issuerCik: string,
) => Pick<SecurityIdentity, "cik" | "validationStatus" | "listedSecurityClass" | "shareClassIdentifier"> | null;

export type CompanyfactsIngestInput = {
  issuerCik: string;
  ticker?: string | null;
  rawPayload: string;
  sourceUrl: string;
  retrievedAt: string;
  sourceIdentity?: string | null;
  expectedHash?: string | null;
};

export type FilingIngestInput = {
  issuerCik: string;
  ticker?: string | null;
  accession: string;
  document: string;
  rawDocument: string;
  sourceUrl?: string | null;
  retrievedAt?: string | null;
  expectedHash?: string | null;
  form?: string | null;
  filingDate?: string | null;
  reportDate?: string | null;
  listedSecurityClass?: string | null;
  shareClassIdentifier?: string | null;
  amendmentOfAccession?: string | null;
  supersedesAccession?: string | null;
};

export type EvidenceIngestItemResult = {
  kind: "companyfacts" | "filing";
  issuerCik: string | null;
  ticker: string | null;
  status: "accepted" | "rejected" | "failed";
  writerKey: string | null;
  contentHash: string | null;
  observationCount: number;
  attempts: number;
  reason: string;
};

export type EvidenceIngestBatchReport = {
  mode: "dry-run" | "execute";
  startedAt: string;
  finishedAt: string;
  accepted: number;
  rejected: number;
  failed: number;
  items: EvidenceIngestItemResult[];
};

export type EvidenceHashReconciliation = "present" | "absent" | "unknown";

export type EvidenceHashReconciler = (input: {
  kind: "companyfacts" | "filing";
  issuerCik: string;
  contentHash: string;
}) => Promise<EvidenceHashReconciliation>;

export type EvidenceIngestOptions = {
  writer?: EvidenceWriter | null;
  identityResolver?: IngestIdentityResolver | null;
  execute?: boolean;
  maxAttempts?: number;
  maxConcurrency?: number;
  retryMode?: "default" | "canary";
  hashReconciler?: EvidenceHashReconciler | null;
  now?: () => string;
};

function stamp(options: EvidenceIngestOptions) {
  return options.now?.() ?? new Date().toISOString();
}

function boundedAttempts(options: EvidenceIngestOptions) {
  return Math.min(Math.max(options.maxAttempts ?? EVIDENCE_INGEST_BOUNDS.maxAttempts, 1), EVIDENCE_INGEST_BOUNDS.maxAttempts);
}

function isRetryable(reason: string, options: EvidenceIngestOptions = {}) {
  if (options.retryMode === "canary") {
    if (/too many connections for role|ambiguous evidence write|hash reconciliation is required/i.test(reason)) {
      return false;
    }
    if (/permission denied|immutable|CIK|hash|required|malformed|rejected|identity|unavailable|blocked|must be/i.test(reason)) {
      return false;
    }
    return /temporar|deadlock|serialize|429|5\d\d/i.test(reason);
  }
  if (/permission denied|immutable|CIK|hash|required|malformed|rejected|identity|unavailable|blocked|must be/i.test(reason)) {
    return false;
  }
  return /timeout|temporar|deadlock|serialize|ECONN|429|5\d\d|connection/i.test(reason);
}

function isAmbiguousCanaryWrite(reason: string) {
  return /ambiguous evidence write|hash reconciliation is required/i.test(reason);
}

function requireIssuerCik(value: string) {
  const cik = normalizeCik(value);
  if (!cik) throw new Error("issuer CIK is missing");
  return cik;
}

function requireIdentity(input: {
  issuerCik: string;
  ticker?: string | null;
  resolver?: IngestIdentityResolver | null;
}) {
  const ticker = input.ticker ? normalizeAssetScoreTicker(input.ticker) : null;
  if (!ticker) return { ticker: null, identity: null };
  if (!input.resolver) {
    throw new Error("identity is unavailable");
  }
  const identity = input.resolver(ticker, input.issuerCik);
  if (!identity) throw new Error("identity is unavailable");
  if (!identityAllowsFilingEvidence(identity as SecurityIdentity)) {
    throw new Error("identity is conflicting or ambiguous");
  }
  if (normalizeCik(identity.cik) !== input.issuerCik) {
    throw new Error("ticker identity CIK does not match the issuer");
  }
  return { ticker, identity };
}

function companyfactsUrl(cik: string) {
  return `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`;
}

function submissionsUrl(cik: string) {
  return `https://data.sec.gov/submissions/CIK${cik}.json`;
}

export function mapCompanyfactsWriterPayload(input: CompanyfactsIngestInput, options: EvidenceIngestOptions = {}) {
  const issuerCik = requireIssuerCik(input.issuerCik);
  const identity = requireIdentity({ issuerCik, ticker: input.ticker, resolver: options.identityResolver });
  if (!input.sourceUrl || !input.sourceUrl.trim()) throw new Error("source URL is required");
  if (!input.retrievedAt || !input.retrievedAt.trim()) throw new Error("retrieval timestamp is required");
  if (!input.rawPayload || !input.rawPayload.trim()) throw new Error("raw payload is required");
  const contentHash = rawContentHash(input.rawPayload);
  if (input.expectedHash && input.expectedHash !== contentHash) {
    throw new Error("Companyfacts content hash does not match the payload");
  }
  const parsed = parseCompanyfactsPayload(input.rawPayload, issuerCik, contentHash);
  if (parsed.status !== "ok" || !parsed.value) {
    throw new Error(parsed.reason ?? "Companyfacts payload is malformed");
  }
  const facts = (parsed.value.payload as { facts?: unknown }).facts;
  if (!facts || typeof facts !== "object") throw new Error("Companyfacts facts are required");
  const observations = extractCompanyfactsObservations({
    issuerCik,
    ticker: identity.ticker,
    payload: parsed.value.payload,
    contentHash,
    parserVersion: COMPANYFACTS_PARSER_VERSION,
  }).map((row) => ({
    issuer_cik: row.issuerCik,
    ticker: row.ticker,
    accession: row.accession,
    taxonomy: row.taxonomy,
    concept: row.concept,
    unit: row.unit,
    numeric_value: row.value,
    scale: row.scale,
    decimals: row.decimals,
    period_start: row.periodStart,
    period_end: row.periodEnd,
    filed: row.filed,
    form: row.form,
    dimensions: row.dimensions,
    parser_version: row.parserVersion,
    observation_status: row.observationStatus,
    rejection_reason: row.rejectionReason,
  }));
  return {
    issuerCik,
    ticker: identity.ticker,
    contentHash,
    raw: {
      issuer_cik: issuerCik,
      source_url: input.sourceUrl,
      source_identity: input.sourceIdentity?.trim() || issuerCik,
      retrieved_at: input.retrievedAt,
      content_hash: contentHash,
      raw_payload: input.rawPayload,
    },
    observations,
  };
}

function filingDimensions(observation: FilingObservation) {
  return [
    ...observation.explicitDimensions.map((item) => `${item.dimension}=${item.member}`),
    ...observation.typedDimensions.map((item) => `${item.dimension}=${item.raw}`),
  ];
}

export function mapFilingWriterPayload(input: FilingIngestInput, options: EvidenceIngestOptions = {}) {
  const issuerCik = requireIssuerCik(input.issuerCik);
  const identity = requireIdentity({ issuerCik, ticker: input.ticker, resolver: options.identityResolver });
  if (!input.accession || !input.accession.trim()) throw new Error("accession is required");
  if (!input.document || !input.document.trim()) throw new Error("document identity is required");
  if (!input.rawDocument || !input.rawDocument.trim()) throw new Error("raw filing document is required");
  const contentHash = filingContentHash(input.rawDocument);
  if (input.expectedHash && input.expectedHash !== contentHash) {
    throw new Error("filing content hash does not match the document");
  }
  const parsed = parseInlineXbrlFiling({
    html: input.rawDocument,
    cik: issuerCik,
    ticker: identity.ticker,
    accession: input.accession,
    form: input.form ?? null,
    filingDate: input.filingDate ?? null,
    reportDate: input.reportDate ?? null,
    filingUrl: input.sourceUrl ?? null,
    sourceDocument: input.document,
    extractedAt: input.retrievedAt ?? stamp(options),
  });
  if (parsed.parserVersion !== XBRL_PARSER_VERSION) {
    throw new Error("filing parser version is unsupported");
  }
  const observations = parsed.observations.map((row) => {
    if ((row.localName || "").startsWith("metric:") || (row.qualifiedConcept || "").startsWith("metric:")) {
      throw new Error("filing evidence cannot store canonical metrics");
    }
    if (!filingObservationMatchesIssuer(row, issuerCik)) {
      throw new Error("filing entity CIK does not match the issuer");
    }
    const entity = normalizeCik(row.entityIdentifier);
    if (!entity) throw new Error("filing entity CIK does not match the issuer");
    return {
      issuer_cik: issuerCik,
      accession: input.accession,
      context_id: row.contextId,
      taxonomy: row.namespace,
      concept: row.localName,
      qualified_concept: row.qualifiedConcept,
      raw_value: row.rawValue,
      numeric_value: row.numericValue,
      normalized_value: row.numericValue,
      unit: row.originalUnit,
      normalized_unit: row.normalizedUnit,
      scale: row.scale,
      decimals: row.decimals,
      period_start: row.periodStart,
      period_end: row.periodEnd,
      instant: row.instant,
      fiscal_period: row.periodKind,
      entity_identifier: entity,
      listed_security_class: row.listedSecurityClass ?? identity.identity?.listedSecurityClass ?? input.listedSecurityClass ?? null,
      share_class_identifier: row.shareClassIdentifier ?? identity.identity?.shareClassIdentifier ?? input.shareClassIdentifier ?? null,
      dimensions: filingDimensions(row),
      observation_status: row.conflict ? "review_required" : "preserved",
      rejection_reason: row.conflict ? "filing observation values conflict" : null,
      scoring_eligible: false,
    };
  });
  if (!observations.length) throw new Error("filing evidence observations are required");
  return {
    issuerCik,
    ticker: identity.ticker,
    contentHash,
    document: {
      issuer_cik: issuerCik,
      ticker: identity.ticker,
      listed_security_class: identity.identity?.listedSecurityClass ?? input.listedSecurityClass ?? null,
      share_class_identifier: identity.identity?.shareClassIdentifier ?? input.shareClassIdentifier ?? null,
      accession: input.accession,
      document: input.document,
      form: input.form ?? null,
      filing_date: input.filingDate ?? null,
      report_date: input.reportDate ?? null,
      parser_version: parsed.parserVersion,
      content_hash: contentHash,
      source_hash: contentHash,
      raw_document: input.rawDocument,
      source_url: input.sourceUrl ?? filingDocumentUrl(issuerCik, input.accession, input.document),
      retrieved_at: input.retrievedAt ?? null,
      archive_reference: input.sourceUrl ?? null,
      amendment_of_accession: input.amendmentOfAccession ?? null,
      supersedes_accession: input.supersedesAccession ?? null,
      evidence_status: observations.some((row) => row.observation_status === "review_required") ? "review_required" : "preserved",
    },
    observations,
  };
}

async function withRetry<T>(
  attempts: number,
  run: () => Promise<T>,
  options: EvidenceIngestOptions = {},
): Promise<{ value: T; attempts: number }> {
  let last = "evidence ingest failed";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return { value: await run(), attempts: attempt };
    } catch (error) {
      last = redactEvidenceIngestText(error instanceof Error ? error.message : "evidence ingest failed");
      if (attempt === attempts || !isRetryable(last, options)) throw Object.assign(new Error(last), { attempts: attempt });
    }
  }
  throw Object.assign(new Error(last), { attempts });
}

async function ingestMapped(
  kind: "companyfacts" | "filing",
  mapped: { issuerCik: string; ticker: string | null; contentHash: string; observations: unknown[] },
  write: () => Promise<string>,
  options: EvidenceIngestOptions,
): Promise<EvidenceIngestItemResult> {
  if (!options.execute) {
    return {
      kind,
      issuerCik: mapped.issuerCik,
      ticker: mapped.ticker,
      status: "accepted",
      writerKey: null,
      contentHash: mapped.contentHash,
      observationCount: mapped.observations.length,
      attempts: 0,
      reason: "dry-run validation passed; no write attempted",
    };
  }
  if (!options.writer) {
    return {
      kind,
      issuerCik: mapped.issuerCik,
      ticker: mapped.ticker,
      status: "failed",
      writerKey: null,
      contentHash: mapped.contentHash,
      observationCount: mapped.observations.length,
      attempts: 0,
      reason: "restricted evidence writer is unavailable",
    };
  }
  try {
    const result = await withRetry(boundedAttempts(options), write, options);
    return {
      kind,
      issuerCik: mapped.issuerCik,
      ticker: mapped.ticker,
      status: "accepted",
      writerKey: result.value,
      contentHash: mapped.contentHash,
      observationCount: mapped.observations.length,
      attempts: result.attempts,
      reason: "restricted writer accepted immutable evidence",
    };
  } catch (error) {
    const reason = redactEvidenceIngestText(error instanceof Error ? error.message : "evidence ingest failed");
    const attempts = typeof error === "object" && error && "attempts" in error ? Number((error as { attempts: number }).attempts) : 1;
    if (options.retryMode === "canary" && isAmbiguousCanaryWrite(reason)) {
      return {
        kind,
        issuerCik: mapped.issuerCik,
        ticker: mapped.ticker,
        status: "failed",
        writerKey: null,
        contentHash: mapped.contentHash,
        observationCount: mapped.observations.length,
        attempts,
        reason: `${reason}; automatic retry is blocked until content-hash reconciliation`,
      };
    }
    const rejected = !isRetryable(reason, options);
    return {
      kind,
      issuerCik: mapped.issuerCik,
      ticker: mapped.ticker,
      status: rejected ? "rejected" : "failed",
      writerKey: null,
      contentHash: mapped.contentHash,
      observationCount: mapped.observations.length,
      attempts,
      reason,
    };
  }
}

function rejectedItem(
  kind: "companyfacts" | "filing",
  input: { issuerCik?: string; ticker?: string | null },
  error: unknown,
): EvidenceIngestItemResult {
  return {
    kind,
    issuerCik: normalizeCik(input.issuerCik ?? null),
    ticker: input.ticker ? normalizeAssetScoreTicker(input.ticker) : null,
    status: "rejected",
    writerKey: null,
    contentHash: null,
    observationCount: 0,
    attempts: 0,
    reason: redactEvidenceIngestText(error instanceof Error ? error.message : "evidence ingest rejected"),
  };
}

export async function ingestCompanyfactsEvidence(
  input: CompanyfactsIngestInput,
  options: EvidenceIngestOptions = {},
): Promise<EvidenceIngestItemResult> {
  try {
    const mapped = mapCompanyfactsWriterPayload(input, options);
    return ingestMapped(
      "companyfacts",
      mapped,
      () => options.writer!.insertCompanyfacts(mapped.raw, mapped.observations),
      options,
    );
  } catch (error) {
    return rejectedItem("companyfacts", input, error);
  }
}

export async function ingestFilingEvidence(
  input: FilingIngestInput,
  options: EvidenceIngestOptions = {},
): Promise<EvidenceIngestItemResult> {
  try {
    const mapped = mapFilingWriterPayload(input, options);
    return ingestMapped(
      "filing",
      mapped,
      () => options.writer!.insertFiling(mapped.document, mapped.observations),
      options,
    );
  } catch (error) {
    return rejectedItem("filing", input, error);
  }
}

async function runBounded<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>) {
  const limit = Math.max(1, Math.min(concurrency, EVIDENCE_INGEST_BOUNDS.maxConcurrency));
  const results: R[] = new Array(items.length);
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = index;
      index += 1;
      results[current] = await worker(items[current] as T);
    }
  }));
  return results;
}

export async function ingestEvidenceBatch(
  items: Array<{ kind: "companyfacts"; input: CompanyfactsIngestInput } | { kind: "filing"; input: FilingIngestInput }>,
  options: EvidenceIngestOptions = {},
): Promise<EvidenceIngestBatchReport> {
  const startedAt = stamp(options);
  if (items.length > EVIDENCE_INGEST_BOUNDS.maxBatchSize) {
    throw new Error(`evidence ingest batch exceeds ${EVIDENCE_INGEST_BOUNDS.maxBatchSize} items`);
  }
  const concurrency = options.maxConcurrency ?? EVIDENCE_INGEST_BOUNDS.maxConcurrency;
  const results = await runBounded(items, concurrency, async (item) =>
    item.kind === "companyfacts"
      ? ingestCompanyfactsEvidence(item.input, options)
      : ingestFilingEvidence(item.input, options),
  );
  return {
    mode: options.execute ? "execute" : "dry-run",
    startedAt,
    finishedAt: stamp(options),
    accepted: results.filter((row) => row.status === "accepted").length,
    rejected: results.filter((row) => row.status === "rejected").length,
    failed: results.filter((row) => row.status === "failed").length,
    items: results,
  };
}

export async function retryFailedEvidenceBatch(
  previous: EvidenceIngestBatchReport,
  items: Array<{ kind: "companyfacts"; input: CompanyfactsIngestInput } | { kind: "filing"; input: FilingIngestInput }>,
  options: EvidenceIngestOptions = {},
) {
  const retryItems = items.filter((_, index) => previous.items[index]?.status === "failed");
  if (options.retryMode === "canary") {
    const blocked = previous.items.filter((item) => item.status === "failed" && isAmbiguousCanaryWrite(item.reason));
    if (blocked.length) {
      throw new Error("hash reconciliation is required before retry");
    }
  }
  return ingestEvidenceBatch(retryItems, options);
}

export async function retryCanaryWriteAfterHashReconciliation(
  previous: EvidenceIngestItemResult,
  item: { kind: "companyfacts"; input: CompanyfactsIngestInput } | { kind: "filing"; input: FilingIngestInput },
  options: EvidenceIngestOptions = {},
): Promise<EvidenceIngestItemResult> {
  if (previous.status !== "failed" || !isAmbiguousCanaryWrite(previous.reason)) {
    throw new Error("hash reconciliation is required before retry");
  }
  if (!options.hashReconciler || !previous.issuerCik || !previous.contentHash) {
    throw new Error("hash reconciliation is required before retry");
  }
  const state = await options.hashReconciler({
    kind: previous.kind,
    issuerCik: previous.issuerCik,
    contentHash: previous.contentHash,
  });
  if (state === "present") {
    return {
      ...previous,
      status: "accepted",
      writerKey: previous.writerKey,
      reason: "content hash already present; duplicate write skipped",
    };
  }
  if (state !== "absent") {
    throw new Error("hash reconciliation is required before retry");
  }
  return item.kind === "companyfacts"
    ? ingestCompanyfactsEvidence(item.input, { ...options, retryMode: "canary", maxAttempts: 1 })
    : ingestFilingEvidence(item.input, { ...options, retryMode: "canary", maxAttempts: 1 });
}

export function createEvidenceSecPolicy(userAgent = "AssetScore research contact@assetscore.net") {
  return createSecRequestPolicy({
    userAgent,
    minIntervalMs: EVIDENCE_INGEST_BOUNDS.secMinIntervalMs,
    timeoutMs: EVIDENCE_INGEST_BOUNDS.secTimeoutMs,
    maxAttempts: EVIDENCE_INGEST_BOUNDS.maxAttempts,
  });
}

export async function fetchCompanyfactsForIngest(
  issuerCik: string,
  policy: SecRequestPolicy,
  retrievedAt: string,
): Promise<CompanyfactsIngestInput> {
  const cik = requireIssuerCik(issuerCik);
  const sourceUrl = companyfactsUrl(cik);
  const rawPayload = await policy.text(sourceUrl, "application/json");
  return {
    issuerCik: cik,
    rawPayload,
    sourceUrl,
    retrievedAt,
    sourceIdentity: cik,
    expectedHash: rawContentHash(rawPayload),
  };
}

export async function fetchSelectedFilingsForIngest(
  issuerCik: string,
  policy: SecRequestPolicy,
  retrievedAt: string,
): Promise<FilingIngestInput[]> {
  const cik = requireIssuerCik(issuerCik);
  const submissions = await policy.json<Parameters<typeof selectDiagnosticFilings>[0] & { cik?: string }>(submissionsUrl(cik));
  const payloadCik = normalizeCik(submissions.cik ?? cik);
  if (payloadCik !== cik) throw new Error("submissions CIK does not match the issuer");
  const selected = selectDiagnosticFilings(submissions);
  const filings = [selected.annual, selected.quarterly].filter((row): row is NonNullable<typeof row> => Boolean(row?.primaryDocument));
  const inputs: FilingIngestInput[] = [];
  for (const filing of filings.slice(0, 2)) {
    const document = filing.primaryDocument as string;
    const sourceUrl = filingDocumentUrl(cik, filing.accession, document);
    const rawDocument = await policy.text(sourceUrl);
    inputs.push({
      issuerCik: cik,
      accession: filing.accession,
      document,
      rawDocument,
      sourceUrl,
      retrievedAt,
      expectedHash: filingContentHash(rawDocument),
      form: filing.form,
      filingDate: filing.filed,
      reportDate: filing.reportDate,
    });
  }
  return inputs;
}
