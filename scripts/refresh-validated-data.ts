/**
 * Orchestrates Marketstack/SEC refresh using the existing ingest scripts, then
 * enforces freshness gates. Read-only dry-run is the default safety mode unless
 * an explicit write action is requested.
 *
 * Usage:
 *   npx tsx scripts/refresh-validated-data.ts --dry-run
 *   npx tsx scripts/refresh-validated-data.ts --marketstack-latest
 *   npx tsx scripts/refresh-validated-data.ts --sec --sec-refresh
 *   npx tsx scripts/refresh-validated-data.ts --all
 *
 * Does not flip ASSETSCORE_DATA_SOURCE. Does not delete rows.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { evaluateFreshness } from "../src/lib/ingest-freshness.ts";
import { collectFreshnessSnapshot } from "./ingest-freshness.ts";
import { loadLocalEnv } from "./ingest-db.ts";

function hasFlag(name: string) {
  return process.argv.includes(name);
}

function runScript(script: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  const result = spawnSync("npx", ["tsx", script, ...args], {
    cwd: process.cwd(),
    env,
    encoding: "utf8",
    shell: true,
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  return result.status ?? 1;
}

async function main() {
  loadLocalEnv();
  const dryRun = hasFlag("--dry-run") || (!hasFlag("--marketstack-latest") && !hasFlag("--marketstack-history") && !hasFlag("--sec") && !hasFlag("--all"));
  const runMarketLatest = hasFlag("--all") || hasFlag("--marketstack-latest");
  const runMarketHistory = hasFlag("--all") || hasFlag("--marketstack-history");
  const runSec = hasFlag("--all") || hasFlag("--sec");
  const secRefresh = hasFlag("--sec-refresh");

  const before = evaluateFreshness(await collectFreshnessSnapshot());
  const steps: Array<{ step: string; exitCode: number }> = [];

  if (dryRun) {
    const directory = path.join(process.cwd(), "shadow", "marketstack", "reports");
    mkdirSync(directory, { recursive: true });
    const outPath = path.join(directory, "validated-refresh-dry-run.json");
    writeFileSync(
      outPath,
      JSON.stringify(
        {
          mode: "dry-run",
          generatedAt: new Date().toISOString(),
          productionDataSourceUnchanged: true,
          before,
        },
        null,
        2,
      ) + "\n",
    );
    console.log(JSON.stringify({ mode: "dry-run", ok: before.ok, failures: before.failures, warnings: before.warnings, outPath }, null, 2));
    // Dry-run reports current freshness; stale data is a gate failure (visible), not a silent pass.
    process.exitCode = before.ok ? 0 : 1;
    return;
  }

  if (runMarketLatest) {
    steps.push({
      step: "marketstack-latest",
      exitCode: runScript("scripts/ingest-marketstack.ts", ["--incremental"]),
    });
  }
  if (runMarketHistory) {
    // Resume/backfill using existing script. --refresh clears the checkpoint for a full rewrite pass.
    const args = hasFlag("--history-refresh") ? ["--refresh"] : [];
    steps.push({
      step: "marketstack-history",
      exitCode: runScript("scripts/ingest-marketstack.ts", args),
    });
  }
  if (runSec) {
    const args = secRefresh ? ["--refresh"] : [];
    const env = { ...process.env };
    if (secRefresh) env.SEC_REFRESH = "1";
    steps.push({
      step: "sec",
      exitCode: runScript("scripts/ingest-sec.ts", args, env),
    });
  }

  const after = evaluateFreshness(await collectFreshnessSnapshot());
  const directory = path.join(process.cwd(), "shadow", "marketstack", "reports");
  mkdirSync(directory, { recursive: true });
  const outPath = path.join(directory, "validated-refresh-report.json");
  const failedStep = steps.find((step) => step.exitCode !== 0);
  const ok = !failedStep && after.ok;
  writeFileSync(
    outPath,
    JSON.stringify(
      {
        mode: "write",
        generatedAt: new Date().toISOString(),
        productionDataSourceUnchanged: true,
        steps,
        before,
        after,
        ok,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(
    JSON.stringify(
      {
        ok,
        failedStep: failedStep?.step ?? null,
        freshnessOk: after.ok,
        failures: after.failures,
        warnings: after.warnings,
        outPath,
      },
      null,
      2,
    ),
  );
  process.exitCode = ok ? 0 : 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "refresh-validated-data failed");
  process.exitCode = 1;
});
