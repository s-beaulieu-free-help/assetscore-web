/**
 * Normalized filing observation. Extraction preserves evidence.
 * It does not approve a fact for scoring.
 */

export const XBRL_PARSER_VERSION = "m5-phase2-inline-xbrl-1";

export type ObservationPeriodKind = "instant" | "quarter" | "year_to_date" | "annual" | "duration" | "unknown";

export type ExplicitDimension = {
  dimension: string;
  member: string;
};

export type TypedDimension = {
  dimension: string;
  raw: string;
};

export type FilingObservation = {
  cik: string | null;
  ticker: string | null;
  listedSecurityClass: string | null;
  shareClassIdentifier: string | null;
  accession: string | null;
  namespace: string;
  localName: string;
  qualifiedConcept: string;
  standardConcept: boolean;
  issuerExtension: boolean;
  rawValue: string;
  numericValue: number | null;
  normalizationError: string | null;
  originalUnit: string | null;
  normalizedUnit: string | null;
  scale: number | null;
  sign: string | null;
  decimals: string | null;
  contextId: string;
  periodStart: string | null;
  periodEnd: string | null;
  instant: string | null;
  periodKind: ObservationPeriodKind;
  entityIdentifier: string | null;
  explicitDimensions: ExplicitDimension[];
  typedDimensions: TypedDimension[];
  memberValues: string[];
  rawContext: string | null;
  form: string | null;
  filingDate: string | null;
  reportDate: string | null;
  filingUrl: string | null;
  sourceDocument: string | null;
  extractedAt: string;
  parserVersion: string;
  hidden: boolean;
  duplicate: boolean;
  conflict: boolean;
  scoringEligible: false;
  accountingStatus: "PENDING_ACCOUNTING_APPROVAL" | "EVIDENCE_ONLY";
};

export type ParseIssue = {
  code: string;
  detail: string;
};

export type ParsedFiling = {
  observations: FilingObservation[];
  issues: ParseIssue[];
  parserVersion: string;
  contentHash: string;
};
