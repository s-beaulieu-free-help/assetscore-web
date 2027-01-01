import { createHash } from "node:crypto";
import { reconciliationAllowsScoring, reconcileIssuerMetrics, type CanonicalReconciliationResult } from "./canonical-reconciliation";
import { FilingDocumentCache } from "./filing-document-cache";
import { filingDocumentUrl, selectDiagnosticFilings, type SubmissionFiling } from "./filing-selection";
import { parseFilingOnce } from "./inline-xbrl-parser";
import { canonicalMetricBundle } from "./on-demand-sec";
import type { CompanyIdentity } from "./on-demand-sec";
import type { SecRequestPolicy } from "./sec-request-policy";
import { companyfactsCikMatchesIssuer, filingObservationMatchesIssuer, identityAllowsFilingEvidence, normalizeCik, resolveSecurityIdentity } from "./security-identity";
import { observationContinuityDecision } from "./issuer-succession";
import { XBRL_PARSER_VERSION, type FilingObservation, type ParsedFiling } from "./xbrl-observation";

export const FILING_ACQUISITION_BOUNDS = {
  maxFilingsConsidered: 2,
  maxDownloadsPerIssuer: 2,
  maxConcurrentSecRequests: 1,
  maxAttempts: 3,
  timeoutMs: 20_000,
} as const;

const FALLBACK_STATUSES = new Set(["MISSING", "STALE", "WRONG_PERIOD", "WRONG_DIMENSION", "WRONG_CLASS", "CONFLICTING", "INSUFFICIENT_HISTORY"]);
const REQUIRED_METRICS = ["annual_revenue", "net_income", "shares_outstanding"] as const;

export type AcquisitionOutcome =
  | "not_needed"
  | "filing_candidate_unavailable"
  | "filing_retrieval_failed"
  | "filing_parsed"
  | "filing_no_suitable_observation"
  | "filing_observation_rejected"
  | "accepted_filing_observation_selected"
  | "review_required";

export type AcquisitionDecision = {
  needed: boolean;
  reason: string;
  metrics: string[];
};

export type FilingAcquisitionResult = {
  decision: AcquisitionDecision;
  outcome: AcquisitionOutcome;
  accession: string | null;
  form: string | null;
  document: string | null;
  observations: FilingObservation[];
  companyfactsReconciliation: CanonicalReconciliationResult[];
  reconciliation: CanonicalReconciliationResult[];
  rows: ReturnType<typeof canonicalMetricBundle>["rows"];
  downloads: number;
  cacheHits: number;
  parses: number;
  reason: string;
};

type SubmissionsPayload = Parameters<typeof selectDiagnosticFilings>[0] & { cik?: string };

export class FilingParseCache {
  private readonly parsed = new Map<string, ParsedFiling>();
  private readonly inflight = new Map<string, ParsedFiling>();
  parses = 0;
  hits = 0;

  key(cik: string, accession: string, html: string) {
    const hash = createHash("sha256").update(html).digest("hex");
    return `${cik}|${accession}|${XBRL_PARSER_VERSION}|${hash}`;
  }

  parse(cik: string, accession: string, html: string, options: Parameters<typeof parseFilingOnce>[1]) {
    const key = this.key(cik, accession, html);
    const cached = this.parsed.get(key);
    if (cached) {
      this.hits += 1;
      return cached;
    }
    const pending = this.inflight.get(key);
    if (pending) {
      this.hits += 1;
      return pending;
    }
    const parsed = parseFilingOnce(new Map(), options);
    this.inflight.set(key, parsed);
    this.parsed.set(key, parsed);
    this.parses += 1;
    this.inflight.delete(key);
    return parsed;
  }
}

export function decideFilingFallback(reconciliation: CanonicalReconciliationResult[]): AcquisitionDecision {
  const metrics = reconciliation
    .filter((row) => (REQUIRED_METRICS as readonly string[]).includes(row.metric))
    .filter((row) => !reconciliationAllowsScoring(row) && FALLBACK_STATUSES.has(row.status))
    .map((row) => row.metric);
  if (!metrics.length) {
    const review = reconciliation.some((row) => row.status === "UNAPPROVED_EQUIVALENCE" || row.status === "REVIEW_REQUIRED");
    return {
      needed: false,
      metrics: [],
      reason: review
        ? "review required; a filing cannot approve an unapproved concept or class mapping"
        : "not needed — Companyfacts accepted",
    };
  }
  return {
    needed: true,
    metrics,
    reason: `Companyfacts cannot safely supply ${metrics.join(", ")}`,
  };
}

function submissionsUrl(cik: string) {
  return `https://data.sec.gov/submissions/CIK${cik}.json`;
}

function sameIssuer(observations: FilingObservation[], cik: string) {
  return observations.filter((row) => filingObservationMatchesIssuer(row, cik) && observationContinuityDecision({
    issuerCik: cik,
    accession: row.accession,
    entityCik: row.entityIdentifier,
  }).allowed);
}

export async function refreshCanonicalFundamentals(input: {
  ticker: string;
  identity: CompanyIdentity;
  companyfacts: unknown;
  retrievedAt: string;
  splits?: Array<{ date: string; factor: number }>;
  submissions?: SubmissionsPayload | null;
  loadSubmissions?: (cik: string) => Promise<SubmissionsPayload>;
  cache: FilingDocumentCache;
  parseCache: FilingParseCache;
}) {
  const cik = normalizeCik(input.identity.cik);
  if (!cik) throw new Error("Filing acquisition requires a normalized CIK.");
  const resolved = resolveSecurityIdentity(input.ticker, cik);
  const verified = resolved.validationStatus === "verified" ? resolved : null;
  const companyfactsReconciliation = reconcileIssuerMetrics({
    ticker: input.ticker,
    identity: verified,
    issuerCik: cik,
    companyfacts: input.companyfacts,
  });
  const decision = decideFilingFallback(companyfactsReconciliation);
  const downloadsBefore = input.cache.downloadCount;
  const hitsBefore = input.cache.cacheHitCount;
  const parsesBefore = input.parseCache.parses;

  const finish = (
    outcome: AcquisitionOutcome,
    reason: string,
    observations: FilingObservation[],
    filing: SubmissionFiling | null,
  ): FilingAcquisitionResult => {
    const bundle = canonicalMetricBundle(
      input.ticker,
      input.companyfacts,
      input.identity,
      input.retrievedAt,
      input.splits ?? [],
      observations,
    );
    return {
      decision,
      outcome,
      accession: filing?.accession ?? null,
      form: filing?.form ?? null,
      document: filing?.primaryDocument ?? null,
      observations,
      companyfactsReconciliation,
      reconciliation: bundle.reconciliation,
      rows: bundle.rows,
      downloads: input.cache.downloadCount - downloadsBefore,
      cacheHits: input.cache.cacheHitCount - hitsBefore,
      parses: input.parseCache.parses - parsesBefore,
      reason,
    };
  };

  if (input.companyfacts && !companyfactsCikMatchesIssuer(input.companyfacts, cik)) {
    return finish("filing_observation_rejected", "Companyfacts CIK does not match the refresh issuer", [], null);
  }
  if (!decision.needed) return finish("not_needed", decision.reason, [], null);
  if (!identityAllowsFilingEvidence(resolved)) {
    return finish("filing_observation_rejected", "conflicting identity blocks filing evidence", [], null);
  }

  let submissions = input.submissions ?? null;
  if (!submissions && input.loadSubmissions) {
    try {
      submissions = await input.loadSubmissions(cik);
    } catch (error) {
      const message = error instanceof Error ? error.message : "submissions retrieval failed";
      return finish("filing_retrieval_failed", message, [], null);
    }
  }
  if (!submissions) return finish("filing_candidate_unavailable", "submissions are unavailable, so no filing candidate can be selected", [], null);
  const submissionsCik = normalizeCik(submissions.cik);
  if (submissionsCik && submissionsCik !== cik) {
    return finish("filing_candidate_unavailable", "submissions CIK does not match the refresh issuer", [], null);
  }

  const selected = selectDiagnosticFilings(submissions);
  const annualAmendments = new Set(["10-K/A", "20-F/A", "40-F/A"]);
  const candidates = [selected.annual, selected.amendments.find((row) => annualAmendments.has(row.form) && row.accession !== selected.annual?.accession) ?? null]
    .filter((row): row is SubmissionFiling => Boolean(row))
    .slice(0, FILING_ACQUISITION_BOUNDS.maxFilingsConsidered);
  const annual = candidates.find((row) => row.form === "10-K" || row.form === "20-F" || row.form === "40-F" || annualAmendments.has(row.form)) ?? null;
  if (!annual?.primaryDocument) {
    return finish("filing_candidate_unavailable", selected.proxy ? "DEF 14A is not an annual filing candidate" : "no suitable annual filing candidate", [], null);
  }

  const attemptedDownloads = 1;
  if (attemptedDownloads > FILING_ACQUISITION_BOUNDS.maxDownloadsPerIssuer || candidates.length > FILING_ACQUISITION_BOUNDS.maxFilingsConsidered) {
    return finish("filing_retrieval_failed", "filing acquisition bound reached for this issuer refresh", [], annual);
  }

  let html: string;
  try {
    html = await input.cache.get(cik, annual.accession, annual.primaryDocument);
  } catch (error) {
    const message = error instanceof Error ? error.message : "filing retrieval failed";
    return finish("filing_retrieval_failed", message, [], annual);
  }

  const parsed = input.parseCache.parse(cik, annual.accession, html, {
    html,
    cik,
    ticker: input.ticker,
    identity: verified,
    accession: annual.accession,
    form: annual.form,
    filingDate: annual.filed,
    reportDate: annual.reportDate,
    filingUrl: filingDocumentUrl(cik, annual.accession, annual.primaryDocument),
    sourceDocument: annual.primaryDocument,
    extractedAt: input.retrievedAt,
  });
  const observations = sameIssuer(parsed.observations, cik);
  if (!observations.length) {
    const mismatched = parsed.observations.some((row) => row.entityIdentifier && !filingObservationMatchesIssuer(row, cik));
    return finish(
      mismatched ? "filing_observation_rejected" : "filing_no_suitable_observation",
      mismatched
        ? "filing entity CIK does not match the refresh issuer"
        : "filing parsed successfully but contained no observation for this issuer",
      [],
      annual,
    );
  }

  const reconciled = finish("filing_parsed", "filing parsed successfully", observations, annual);
  const accepted = reconciled.reconciliation.some((row) => decision.metrics.includes(row.metric) && reconciliationAllowsScoring(row) && row.source === "filing");
  const review = reconciled.reconciliation.some((row) => decision.metrics.includes(row.metric) && row.status === "REVIEW_REQUIRED");
  if (accepted) return { ...reconciled, outcome: "accepted_filing_observation_selected", reason: "accepted filing observation selected" };
  if (review) return { ...reconciled, outcome: "review_required", reason: "filing observation remains review required" };
  return { ...reconciled, outcome: "filing_observation_rejected", reason: "filing observation rejected" };
}

export function createSubmissionsLoader(policy: SecRequestPolicy) {
  const cache = new Map<string, Promise<SubmissionsPayload>>();
  return (cik: string) => {
    const existing = cache.get(cik);
    if (existing) return existing;
    const pending = policy.json<SubmissionsPayload>(submissionsUrl(cik)).catch((error) => {
      cache.delete(cik);
      throw error;
    });
    cache.set(cik, pending);
    return pending;
  };
}
