import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

describe("marketstack ingest workflow", () => {
  const yaml = readFileSync(path.join(process.cwd(), ".github/workflows/ingest-marketstack-latest.yml"), "utf8");

  it("keeps concurrency protection with cancel-in-progress false", () => {
    assert.match(yaml, /group:\s*ingest-marketstack-latest/);
    assert.match(yaml, /cancel-in-progress:\s*false/);
  });

  it("documents the approved primary and retry crons", () => {
    assert.match(yaml, /45 22 \* \* 1-5/);
    assert.match(yaml, /15 1 \* \* 2-6/);
  });

  it("enables the approved primary and retry schedules with workflow_dispatch", () => {
    assert.match(yaml, /^[ \t]*schedule:/m);
    assert.match(yaml, /cron:\s*"45 22 \* \* 1-5"/);
    assert.match(yaml, /cron:\s*"15 1 \* \* 2-6"/);
    assert.match(yaml, /workflow_dispatch:/);
  });

  it("uses skip-if-fresh for Marketstack refresh", () => {
    assert.match(yaml, /--marketstack-latest --skip-if-fresh/);
  });
});
