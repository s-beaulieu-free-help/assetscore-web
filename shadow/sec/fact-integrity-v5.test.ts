import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { scoreSnapshot } from "../../src/lib/score.ts";

const sql = readFileSync("supabase/migrations/20261203175900_sec_fact_hosted_reconcile.sql", "utf8");

test("the hosted reconciliation aborts unless the catalog is a recognized shape", () => {
  assert.match(sql, /NOT APPLIED/);
  assert.match(sql, /legacy sec fact tables contain rows/);
  assert.match(sql, /sec fact schema is not the recognized legacy or V4 shape/);
  assert.match(sql, /a view depends on the legacy sec fact tables/);
  assert.match(sql, /legacy sec fact indexes do not match the recognized shape/);
  assert.match(sql, /fingerprint text not null/);
  assert.match(sql, /previous_decision_id bigint/);
  assert.match(sql, /pg_advisory_xact_lock/);
  assert.doesNotMatch(sql, /^grant (update|delete)/im);
  assert.doesNotMatch(sql, /alter table public\.sec_statement_facts/i);
  assert.doesNotMatch(sql, /create table if not exists public\.sec_fact_observations/i);
});

test("score and debt baselines stay unchanged beside the hosted reconciliation", () => {
  assert.equal(scoreSnapshot({ price: 20, pe: 20, revenueGrowth: 0.1, netMargin: 0.2, currentRatio: 1.5, debtToEquity: 0.5, yearLow: 10, yearHigh: 30 }).score, 66);
  assert.equal(scoreSnapshot({ price: 20, pe: 10, revenueGrowth: null, netMargin: null, currentRatio: 1.5, debtToEquity: 2, shareholdersEquity: -5, yearLow: 10, yearHigh: 30 }).pillars.find((pillar) => pillar.label === "Financial Health")?.score, 40);
  const spec = JSON.parse(readFileSync("shadow/marketstack/reports/health-debt-approved-mapping-spec.json", "utf8"));
  assert.equal(spec.specificationVersion, "sec-debt-mapping-1");
  assert.equal(spec.active, false);
  assert.equal(spec.approved.length, 89);
  const ingest = readFileSync("scripts/ingest-sec.ts", "utf8");
  assert.match(ingest, /sec_statement_facts/);
  assert.doesNotMatch(ingest, /sec_fact_observations/);
});
