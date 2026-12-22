/**
 * Curated-universe SEC ingestion using the restricted sec_ticker_ingest identity.
 * Default is dry-run. Production writes stay closed while batch execution is disabled.
 * The service-role key is never accepted.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_SEC_BATCH_MAX_SIZE,
  SEC_BATCH_IDENTITY,
  productionBatchExecutionAllowed,
} from "../src/lib/sec-batch-authorization.ts";
import { loadCuratedUniverse } from "../src/lib/universe-population.ts";
import { PRODUCTION_PROJECT_REF } from "../src/lib/sec-ticker-production.ts";

function batches(tickers: string[], size: number) {
  const groups: string[][] = [];
  for (let index = 0; index < tickers.length; index += size) groups.push(tickers.slice(index, index + size));
  return groups;
}

function main() {
  const execute = process.argv.includes("--execute");
  const authorizeProduction = process.argv.includes("--authorize-production");
  const manifestHash = process.argv.find((arg) => arg.startsWith("--manifest-hash="))?.slice("--manifest-hash=".length) ?? "";
  const universe = loadCuratedUniverse();
  const plan = batches(universe, DEFAULT_SEC_BATCH_MAX_SIZE);
  const report = {
    mode: execute ? "execute" : "dry-run",
    identity: SEC_BATCH_IDENTITY,
    universe: universe.length,
    batchSize: DEFAULT_SEC_BATCH_MAX_SIZE,
    batches: plan.length,
    productionBatchEnabled: productionBatchExecutionAllowed(),
    writesAttempted: 0,
  };

  if (!execute) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (!authorizeProduction) throw new Error("production execution requires --authorize-production");
  if (!manifestHash) throw new Error("explicit manifest hash verification is required");
  if (!productionBatchExecutionAllowed()) throw new Error("production batch execution is disabled");
  const databaseUrl = process.env.SEC_TICKER_INGEST_DATABASE_URL || "";
  if (!databaseUrl) throw new Error("restricted ingest identity is unavailable");
  if (databaseUrl.includes("service_role") || databaseUrl.includes("postgres.")) {
    throw new Error("service_role and owner logins are rejected");
  }
  if (!databaseUrl.includes(PRODUCTION_PROJECT_REF)) throw new Error("production execution requires the production project ref");
  const dataset = JSON.parse(readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8")) as { universe?: unknown[] };
  if ((dataset.universe?.length ?? 0) !== universe.length) throw new Error("canonical universe changed");
  throw new Error("production curated execution remains closed until each ticker is authorized");
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "curated ingestion failed");
  process.exitCode = 1;
}
