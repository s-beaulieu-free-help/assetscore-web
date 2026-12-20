/**
 * Dedicated single-ticker SEC fact ingestion CLI.
 * Default is dry-run. --execute uses only the restricted sec_ticker_ingest login.
 * Production canary execution remains blocked in this stage.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  dryRunTickerIngest,
  executeTickerIngest,
  parseTickerCliArgs,
} from "../src/lib/sec-ticker-ingest.ts";
import { createRestrictedIngestClient } from "../src/lib/sec-ticker-ingest-client.ts";
import type { SecTickerManifest } from "../src/lib/sec-ticker-manifest.ts";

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
  const parsed = parseTickerCliArgs(process.argv.slice(2));
  const manifest = loadJson(parsed.manifestPath) as SecTickerManifest;
  const cik = (parsed.cik || manifest.cik || "").padStart(10, "0");
  const factsPath = path.join(process.cwd(), "shadow", "sec", "cache", "companyfacts", `${cik}.json`);
  const factsTree = loadJson(factsPath);

  if (!parsed.execute) {
    const report = dryRunTickerIngest({
      ticker: parsed.ticker,
      cik,
      factsTree,
      manifest,
    });
    console.log(JSON.stringify(report, null, 2));
    if (!report.manifestVerification.ok) process.exitCode = 1;
    return;
  }

  loadLocalEnv();
  const databaseUrl = process.env.SEC_TICKER_INGEST_DATABASE_URL || "";
  if (!databaseUrl) {
    throw new Error("restricted ingest identity is unavailable");
  }
  if (databaseUrl.includes("egmjrygfanjnsfldzmsy")) {
    throw new Error("production execution is blocked");
  }

  const client = await createRestrictedIngestClient({
    databaseUrl,
    manifestHash: manifest.manifestHash,
  });
  try {
    const report = await executeTickerIngest({
      ticker: parsed.ticker,
      cik,
      factsTree,
      manifest,
      client,
      executeFlag: true,
    });
    console.log(JSON.stringify(report, null, 2));
    if (report.stoppedOnError) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "single-ticker ingestion failed");
  process.exitCode = 1;
});
