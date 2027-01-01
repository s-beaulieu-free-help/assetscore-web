/**
 * Three-CIK Phase 12 evidence canary runner.
 * Uses the existing ingest pipeline and restricted writer.
 * Default is dry-run. --execute writes only through the approved writer functions.
 * Production URL refusal remains enforced by the existing writer.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  createEvidenceSecPolicy,
  fetchSelectedFilingsForIngest,
  ingestEvidenceBatch,
  type CompanyfactsIngestInput,
  type EvidenceIngestBatchReport,
  type FilingIngestInput,
} from "../src/lib/canonical-evidence-ingest.ts";
import {
  ingestThreeCikCanaryBatch,
  prepareRemainingCanaryIssuerWork,
} from "../src/lib/canonical-evidence-canary-runtime.ts";
import {
  createThreeCikCanaryEvidenceWriterFromEnvironment,
  THREE_CIK_CANARY_ALLOWLIST,
} from "../src/lib/canonical-evidence-ingest-writer.ts";
import { rawContentHash } from "../src/lib/canonical-evidence-store.ts";
import { filingContentHash } from "../src/lib/filing-evidence-persistence.ts";
import { normalizeCik } from "../src/lib/security-identity.ts";

const ALLOWLIST = [
  {
    cik: "0000018230",
    companyfactsFile: "src/lib/fixtures/m5-phase3/companyfacts/0000018230.json",
    companyfactsHash: "0fe50d57bf90ee91f2997ca309353b4b86c2adc192ba9c469623ea7c2f52cfb7",
  },
  {
    cik: "0001341439",
    companyfactsFile: "src/lib/fixtures/x521/orcl-companyfacts.json",
    companyfactsHash: "715c9a7a161d9f14ee25ac532fc037304b9aa56eb9eb51ec609aa89b6e6fc785",
  },
  {
    cik: "0001467373",
    companyfactsFile: "src/lib/fixtures/x521/acn-companyfacts.json",
    companyfactsHash: "aafa8f1a1fa49d7a71cb38a8628c520cb5e55ee31eea833294ddc7e91d2127a9",
  },
] as const;

function companyfactsUrl(cik: string) {
  return `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`;
}

function summarize(report: EvidenceIngestBatchReport) {
  return {
    mode: report.mode,
    accepted: report.accepted,
    rejected: report.rejected,
    failed: report.failed,
    items: report.items.map((item) => ({
      kind: item.kind,
      issuerCik: item.issuerCik,
      status: item.status,
      contentHash: item.contentHash,
      observationCount: item.observationCount,
      attempts: item.attempts,
      reason: item.reason,
    })),
  };
}

async function main() {
  const execute = process.argv.includes("--execute");
  const retrievedAt = new Date().toISOString();
  const policy = createEvidenceSecPolicy();
  const batches: Array<Array<{ kind: "companyfacts"; input: CompanyfactsIngestInput } | { kind: "filing"; input: FilingIngestInput }>> = [];
  const prepared = [];

  if (ALLOWLIST.map((row) => row.cik).join(",") !== THREE_CIK_CANARY_ALLOWLIST.join(",")) {
    throw new Error("canary allowlist does not match the authorized CIKs");
  }

  const preparedWork = await prepareRemainingCanaryIssuerWork(ALLOWLIST, {
    loadCompanyfacts(issuer) {
      const cik = normalizeCik(issuer.cik);
      if (cik !== issuer.cik) throw new Error("allowlist CIK failed normalization");
      const rawPayload = readFileSync(path.join(process.cwd(), issuer.companyfactsFile), "utf8");
      const contentHash = rawContentHash(rawPayload);
      if (contentHash !== issuer.companyfactsHash) {
        throw new Error(`Companyfacts hash mismatch for ${cik}`);
      }
      return {
        issuerCik: cik,
        rawPayload,
        sourceUrl: companyfactsUrl(cik),
        retrievedAt,
        sourceIdentity: cik,
        expectedHash: issuer.companyfactsHash,
      };
    },
    async fetchFilings(issuer) {
      const cik = normalizeCik(issuer.cik);
      if (cik !== issuer.cik) throw new Error("allowlist CIK failed normalization");
      const filings = await fetchSelectedFilingsForIngest(cik, policy, retrievedAt);
      if (filings.length !== 2) throw new Error(`expected two eligible filings for ${cik}`);
      for (const filing of filings) {
        if (normalizeCik(filing.issuerCik) !== cik) throw new Error("filing CIK is outside the allowlist");
        const hash = filingContentHash(filing.rawDocument);
        if (filing.expectedHash !== hash) throw new Error("filing content hash does not match the document");
      }
      return filings;
    },
  });

  for (const row of preparedWork.prepared) {
    const cik = row.companyfacts.issuerCik;
    prepared.push({
      cik,
      companyfactsHash: row.companyfacts.expectedHash,
      filings: row.filings.map((filing) => ({
        accession: filing.accession,
        document: filing.document,
        form: filing.form ?? null,
        sourceUrl: filing.sourceUrl ?? null,
        contentHash: filing.expectedHash,
        bytes: filing.rawDocument.length,
      })),
    });
    batches.push([
      { kind: "companyfacts", input: row.companyfacts },
      ...row.filings.map((input) => ({ kind: "filing" as const, input })),
    ]);
  }

  const dryRuns = [];
  for (const batch of batches) {
    dryRuns.push(summarize(await ingestEvidenceBatch(batch, { execute: false, identityResolver: null })));
  }
  if (dryRuns.some((report) => report.accepted !== report.items.length)) {
    console.log(JSON.stringify({ mode: "dry-run", retrievedAt, prepared, dryRuns }, null, 2));
    throw new Error("dry-run validation failed; no write attempted");
  }

  if (!execute) {
    console.log(JSON.stringify({ mode: "dry-run", retrievedAt, prepared, dryRuns }, null, 2));
    return;
  }

  const writer = createThreeCikCanaryEvidenceWriterFromEnvironment();
  if (!writer) throw new Error("restricted evidence writer is unavailable");
  const executions = [];
  try {
    for (const batch of batches) {
      executions.push(summarize(await ingestThreeCikCanaryBatch(batch, { writer, execute: true, identityResolver: null })));
    }
  } finally {
    await writer.close();
  }

  console.log(JSON.stringify({ mode: "execute", retrievedAt, prepared, dryRuns, executions }, null, 2));
  if (executions.some((report) => report.accepted !== report.items.length)) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "three-CIK canary failed");
  process.exitCode = 1;
});
