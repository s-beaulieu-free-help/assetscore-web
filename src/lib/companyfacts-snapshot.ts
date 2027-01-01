import { createHash } from "node:crypto";
import { normalizeCik } from "./security-identity";

export type CompanyfactsValidationStatus = "valid" | "invalid" | "incomplete";

export type LatestFilingMetadata = {
  accession: string;
  form: string;
  filed: string;
  reportDate: string | null;
};

export type CompanyfactsSnapshot = {
  cik: string;
  retrievedAt: string;
  source: string;
  responseStatus: number;
  contentHash: string;
  payloadVersion: string;
  latestFiling: LatestFilingMetadata | null;
  reportingPeriods: string[];
  cacheHit: boolean;
  validationStatus: CompanyfactsValidationStatus;
  requiredConceptsPresent: Record<string, boolean>;
  missingConceptIsNotNonDisclosure: true;
};

type CompanyfactsPayload = {
  cik?: number | string;
  entityName?: string;
  facts?: Record<string, Record<string, { units?: Record<string, Array<{ end?: string; filed?: string; form?: string; accn?: string }>> }>>;
};

type SubmissionsPayload = {
  filings?: {
    recent?: {
      accessionNumber?: string[];
      form?: string[];
      filingDate?: string[];
      reportDate?: string[];
    };
  };
};

const FINANCIAL_FORMS = new Set(["10-K", "10-K/A", "10-Q", "10-Q/A", "20-F", "20-F/A", "40-F", "40-F/A"]);

export function companyfactsContentHash(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function latestFinancialFiling(submissions: SubmissionsPayload | null | undefined): LatestFilingMetadata | null {
  const recent = submissions?.filings?.recent;
  if (!recent?.form || !recent.filingDate || !recent.accessionNumber) return null;
  for (let index = 0; index < recent.form.length; index += 1) {
    const form = recent.form[index] ?? "";
    if (!FINANCIAL_FORMS.has(form)) continue;
    return {
      accession: recent.accessionNumber[index] ?? "",
      form,
      filed: recent.filingDate[index] ?? "",
      reportDate: recent.reportDate?.[index] ? recent.reportDate[index] : null,
    };
  }
  return null;
}

export function conceptPresent(payload: CompanyfactsPayload, taxonomy: string, concept: string): boolean {
  return Boolean(payload.facts?.[taxonomy]?.[concept]);
}

function reportingPeriods(payload: CompanyfactsPayload): string[] {
  const periods = new Set<string>();
  for (const taxonomy of Object.values(payload.facts ?? {})) {
    for (const concept of Object.values(taxonomy ?? {})) {
      for (const rows of Object.values(concept.units ?? {})) {
        for (const row of rows) {
          if (row.end) periods.add(row.end);
        }
      }
    }
  }
  return [...periods].sort();
}

/**
 * Builds snapshot metadata. The original payload is not mutated.
 * HTTP 200 is not treated as proof that required metrics are present.
 */
export function buildCompanyfactsSnapshot(options: {
  cik: string | number;
  payload: unknown;
  retrievedAt: string;
  source: string;
  responseStatus: number;
  cacheHit?: boolean;
  submissions?: SubmissionsPayload | null;
  requiredConcepts?: Array<{ taxonomy: string; concept: string }>;
}): { snapshot: CompanyfactsSnapshot; payload: unknown } {
  const cik = normalizeCik(options.cik);
  if (!cik) throw new Error("Companyfacts snapshot requires a normalized CIK.");
  const payload = options.payload as CompanyfactsPayload;
  const required = options.requiredConcepts ?? [
    { taxonomy: "us-gaap", concept: "EarningsPerShareDiluted" },
    { taxonomy: "us-gaap", concept: "NetIncomeLoss" },
  ];
  const requiredConceptsPresent = Object.fromEntries(
    required.map((item) => [`${item.taxonomy}:${item.concept}`, conceptPresent(payload, item.taxonomy, item.concept)]),
  );
  const hash = companyfactsContentHash(options.payload);
  const complete = Object.values(requiredConceptsPresent).every(Boolean);
  return {
    payload: options.payload,
    snapshot: {
      cik,
      retrievedAt: options.retrievedAt,
      source: options.source,
      responseStatus: options.responseStatus,
      contentHash: hash,
      payloadVersion: hash,
      latestFiling: latestFinancialFiling(options.submissions),
      reportingPeriods: reportingPeriods(payload),
      cacheHit: options.cacheHit === true,
      validationStatus: options.responseStatus === 200 ? (complete ? "valid" : "incomplete") : "invalid",
      requiredConceptsPresent,
      missingConceptIsNotNonDisclosure: true,
    },
  };
}

export class CompanyfactsPayloadCache {
  private readonly payloads = new Map<string, unknown>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private downloads = 0;

  get downloadCount() {
    return this.downloads;
  }

  remember(cik: string, payload: unknown) {
    const key = normalizeCik(cik);
    if (!key) throw new Error("Companyfacts cache requires a normalized CIK.");
    this.payloads.set(key, payload);
  }

  get(cik: string): unknown | undefined {
    const key = normalizeCik(cik);
    return key ? this.payloads.get(key) : undefined;
  }

  async load(cik: string, fetcher: (normalizedCik: string) => Promise<unknown>): Promise<{ payload: unknown; cacheHit: boolean }> {
    const key = normalizeCik(cik);
    if (!key) throw new Error("Companyfacts cache requires a normalized CIK.");
    const cached = this.payloads.get(key);
    if (cached !== undefined) return { payload: cached, cacheHit: true };
    const pending = this.inflight.get(key);
    if (pending) return { payload: await pending, cacheHit: true };
    this.downloads += 1;
    const request = fetcher(key).then((payload) => {
      this.payloads.set(key, payload);
      return payload;
    }).finally(() => {
      this.inflight.delete(key);
    });
    this.inflight.set(key, request);
    return { payload: await request, cacheHit: false };
  }
}
