import {
  ingestCompanyfactsEvidence,
  ingestFilingEvidence,
  type CompanyfactsIngestInput,
  type EvidenceIngestBatchReport,
  type EvidenceIngestItemResult,
  type EvidenceIngestOptions,
  type FilingIngestInput,
} from "./canonical-evidence-ingest";

export const THREE_CIK_CANARY_CONCURRENCY = 1;
export const COMPLETED_CAT_CIK = "0000018230";
export const REMAINING_TWO_CIK_CANARY_ISSUERS = ["0001341439", "0001467373"] as const;

export const PRESERVED_CAT_EVIDENCE = {
  issuerCik: "0000018230",
  companyfactsHash: "0fe50d57bf90ee91f2997ca309353b4b86c2adc192ba9c469623ea7c2f52cfb7",
  filings: [
    {
      accession: "0000018230-26-000008",
      contentHash: "e5090869ccc18acc5f6d48acc940412b6c6de98e182c15d410274622615c923f",
    },
    {
      accession: "0000018230-26-000057",
      contentHash: "2ee03ab198a9171d936e1e5fc76c0e125b4fe3ce355907c81764f91bcf1a7a7f",
    },
  ],
} as const;

export type CanaryIngestItem =
  | { kind: "companyfacts"; input: CompanyfactsIngestInput }
  | { kind: "filing"; input: FilingIngestInput };

export function isPreservedCatEvidence(item: CanaryIngestItem) {
  return item.input.issuerCik === PRESERVED_CAT_EVIDENCE.issuerCik;
}

export function remainingThreeCikCanaryIssuers<T extends { cik: string }>(authorizedIssuers: readonly T[]): T[] {
  return authorizedIssuers.filter((issuer) => issuer.cik !== COMPLETED_CAT_CIK);
}

export async function prepareRemainingCanaryIssuerWork<T extends { cik: string }>(
  authorizedIssuers: readonly T[],
  work: {
    loadCompanyfacts: (issuer: T) => Promise<CompanyfactsIngestInput> | CompanyfactsIngestInput;
    fetchFilings: (issuer: T) => Promise<FilingIngestInput[]>;
  },
) {
  const executionIssuers = remainingThreeCikCanaryIssuers(authorizedIssuers);
  const prepared: Array<{
    issuer: T;
    companyfacts: CompanyfactsIngestInput;
    filings: FilingIngestInput[];
  }> = [];
  for (const issuer of executionIssuers) {
    if (issuer.cik === COMPLETED_CAT_CIK) {
      throw new Error("CAT is excluded from remaining canary execution");
    }
    const companyfacts = await work.loadCompanyfacts(issuer);
    const filings = await work.fetchFilings(issuer);
    prepared.push({ issuer, companyfacts, filings });
  }
  return { executionIssuers, prepared };
}

function skippedCatResult(item: CanaryIngestItem): EvidenceIngestItemResult {
  return {
    kind: item.kind,
    issuerCik: item.input.issuerCik,
    ticker: item.input.ticker ?? null,
    status: "accepted",
    writerKey: null,
    contentHash: item.input.expectedHash ?? null,
    observationCount: 0,
    attempts: 0,
    reason: "preserved CAT production evidence; write skipped",
  };
}

export async function ingestThreeCikCanaryBatch(
  items: CanaryIngestItem[],
  options: EvidenceIngestOptions = {},
): Promise<EvidenceIngestBatchReport> {
  const startedAt = options.now?.() ?? new Date().toISOString();
  const results: EvidenceIngestItemResult[] = [];
  for (const item of items) {
    if (options.execute && isPreservedCatEvidence(item)) {
      results.push(skippedCatResult(item));
      continue;
    }
    const canaryOptions: EvidenceIngestOptions = {
      ...options,
      retryMode: "canary",
      maxConcurrency: THREE_CIK_CANARY_CONCURRENCY,
    };
    results.push(
      item.kind === "companyfacts"
        ? await ingestCompanyfactsEvidence(item.input, canaryOptions)
        : await ingestFilingEvidence(item.input, canaryOptions),
    );
  }
  return {
    mode: options.execute ? "execute" : "dry-run",
    startedAt,
    finishedAt: options.now?.() ?? new Date().toISOString(),
    accepted: results.filter((row) => row.status === "accepted").length,
    rejected: results.filter((row) => row.status === "rejected").length,
    failed: results.filter((row) => row.status === "failed").length,
    items: results,
  };
}
