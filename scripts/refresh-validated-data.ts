/**
 * Orchestrates Marketstack refresh using the existing ingest scripts, then
 * enforces freshness gates. Read-only dry-run is the default safety mode unless
 * an explicit write action is requested.
 *
 * Usage:
 *   npx tsx scripts/refresh-validated-data.ts --dry-run
 *   npx tsx scripts/refresh-validated-data.ts --marketstack-latest
 *   npx tsx scripts/refresh-validated-data.ts --marketstack-latest --skip-if-fresh
 *
 * Does not flip ASSETSCORE_DATA_SOURCE. Does not delete rows.
 * Does not run SEC ingest (Stage 7 Marketstack-only scope).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { evaluateFreshness, shouldSkipMarketstackLatest } from "../src/lib/ingest-freshness.ts";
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
  const dryRun =
    hasFlag("--dry-run") ||
    (!hasFlag("--marketstack-latest") && !hasFlag("--marketstack-history") && !hasFlag("--all"));
  const runMarketLatest = hasFlag("--all") || hasFlag("--marketstack-latest");
  const runMarketHistory = hasFlag("--all") || hasFlag("--marketstack-history");
  const skipIfFresh = hasFlag("--skip-if-fresh");

  const before = evaluateFreshness(await collectFreshnessSnapshot());
  const steps: Array<{ step: string; exitCode: number; skipped?: boolean; reason?: string }> = [];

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
    console.log(
      JSON.stringify(
        { mode: "dry-run", ok: before.ok, failures: before.failures, warnings: before.warnings, outPath },
        null,
        2,
      ),
    );
    process.exitCode = before.ok ? 0 : 1;
    return;
  }

  if (runMarketLatest) {
    const decision = shouldSkipMarketstackLatest({
      skipIfFresh,
      maxTradingDate: before.snapshot.latest.maxTradingDate,
      expectedTradingDate: before.snapshot.expectedTradingDate,
    });
    if (decision.skip) {
      steps.push({ step: "marketstack-latest", exitCode: 0, skipped: true, reason: decision.reason });
      console.log(JSON.stringify({ skipped: true, step: "marketstack-latest", reason: decision.reason }, null, 2));
    } else {
      if (skipIfFresh) {
        console.log(JSON.stringify({ skipped: false, step: "marketstack-latest", reason: decision.reason }, null, 2));
      }
      steps.push({
        step: "marketstack-latest",
        exitCode: runScript("scripts/ingest-marketstack.ts", ["--incremental"]),
      });
    }
  }
  if (runMarketHistory) {
    const args = hasFlag("--history-refresh") ? ["--refresh"] : [];
    steps.push({
      step: "marketstack-history",
      exitCode: runScript("scripts/ingest-marketstack.ts", args),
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
        steps,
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
