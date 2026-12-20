/**
 * Generic single-ticker production ingestion runner.
 * Default is dry-run. Production writes require --authorize-production, --execute,
 * and an explicit --manifest-hash. allowProduction is never accepted from the caller.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  assertProductionExecutionGate,
  createAuthorizedProductionClient,
  dryRunProductionTickerIngest,
  executeProductionTickerIngest,
  parseProductionCliArgs,
  verifyProductionManifest,
} from "../src/lib/sec-ticker-production.ts";

function loadJson(file: string) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function loadLocalEnv() {
  const file = path.join(process.cwd(), ".env.local");
  try {
    const text = readFileSync(file, "utf8");
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^([A-Za-z0-9_]+)=(.*)$/);
      if (!match || process.env[match[1]]) continue;
      process.env[match[1]] = match[2].trim().replace(/^"|"$/g, "");
    }
  } catch {
    // Optional local env file.
  }
}

async function main() {
  const parsed = parseProductionCliArgs(process.argv.slice(2));
  const rawManifest = loadJson(parsed.manifestPath);
  const cik = (parsed.cik || rawManifest.cik || "").padStart(10, "0");
  const factsPath = path.join(process.cwd(), "shadow", "sec", "cache", "companyfacts", `${cik}.json`);
  const factsTree = loadJson(factsPath);

  if (!parsed.execute) {
    const report = dryRunProductionTickerIngest({
      ticker: parsed.ticker,
      cik,
      factsTree,
      rawManifest,
      expectedHash: parsed.manifestHash,
    });
    console.log(JSON.stringify(report, null, 2));
    if (!report.manifestVerification.ok) process.exitCode = 1;
    return;
  }

  loadLocalEnv();
  const verification = verifyProductionManifest({
    rawManifest,
    ticker: parsed.ticker,
    cik,
    factsTree,
    expectedHash: parsed.manifestHash,
  });
  if (!verification.ok) {
    throw new Error(`manifest verification failed: ${verification.errors.join("; ")}`);
  }

  const databaseUrl = process.env.SEC_TICKER_INGEST_DATABASE_URL || "";
  const caPath = process.env.SEC_TICKER_INGEST_SSL_CA;
  assertProductionExecutionGate({
    execute: parsed.execute,
    authorizeProduction: parsed.authorizeProduction,
    manifestHash: parsed.manifestHash,
    verifiedHash: verification.recalculatedHash,
    databaseUrl,
    caPath,
  });

  const client = await createAuthorizedProductionClient({
    databaseUrl,
    manifestHash: verification.recalculatedHash,
    gatePassed: true,
  });
  try {
    const report = await executeProductionTickerIngest({
      ticker: parsed.ticker,
      cik,
      factsTree,
      rawManifest,
      expectedHash: verification.recalculatedHash,
      client,
      executeFlag: true,
      authorizeProduction: true,
    });
    console.log(JSON.stringify(report, null, 2));
    if (report.stoppedOnError) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "production ingestion failed");
  process.exitCode = 1;
});
