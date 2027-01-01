/**
 * Local Phase 11 evidence ingestion CLI.
 * Default is dry-run. --execute writes only through the restricted writer functions.
 * Production ingestion remains blocked.
 */
import { readFileSync } from "node:fs";
import {
  ingestCompanyfactsEvidence,
  ingestFilingEvidence,
} from "../src/lib/canonical-evidence-ingest.ts";
import { createEvidenceWriterFromEnvironment } from "../src/lib/canonical-evidence-ingest-writer.ts";

function arg(name: string) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main() {
  const execute = process.argv.includes("--execute");
  const issuerCik = arg("--cik");
  const companyfactsFile = arg("--companyfacts-file");
  const filingFile = arg("--filing-file");
  if (!issuerCik) throw new Error("issuer CIK is required");
  const writer = execute ? createEvidenceWriterFromEnvironment() : null;
  if (execute && !writer) throw new Error("restricted evidence writer is unavailable");
  const retrievedAt = new Date().toISOString();
  const reports = [];
  if (companyfactsFile) {
    reports.push(await ingestCompanyfactsEvidence({
      issuerCik,
      ticker: arg("--ticker") ?? null,
      rawPayload: readFileSync(companyfactsFile, "utf8"),
      sourceUrl: arg("--source-url") ?? `local://${companyfactsFile}`,
      retrievedAt,
    }, { writer, execute, identityResolver: null }));
  }
  if (filingFile) {
    const accession = arg("--accession");
    const document = arg("--document");
    if (!accession || !document) throw new Error("filing accession and document are required");
    reports.push(await ingestFilingEvidence({
      issuerCik,
      ticker: arg("--ticker") ?? null,
      accession,
      document,
      rawDocument: readFileSync(filingFile, "utf8"),
      sourceUrl: arg("--source-url") ?? `local://${filingFile}`,
      retrievedAt,
      form: arg("--form") ?? null,
      filingDate: arg("--filing-date") ?? null,
      reportDate: arg("--report-date") ?? null,
    }, { writer, execute, identityResolver: null }));
  }
  if (!reports.length) throw new Error("companyfacts or filing evidence is required");
  console.log(JSON.stringify({ mode: execute ? "execute" : "dry-run", items: reports }, null, 2));
  await writer?.close();
  if (reports.some((row) => row.status !== "accepted")) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "evidence ingest failed");
  process.exitCode = 1;
});
