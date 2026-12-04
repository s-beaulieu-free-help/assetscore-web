import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { observation, sourceIdentity } from "./fact-integrity.ts";
import { scoreSnapshot } from "../../src/lib/score.ts";

const sql = readFileSync("supabase/migrations/20261203180000_sec_fact_versions.sql", "utf8");

test("PostgreSQL proposal keeps identity and fingerprint separate", () => {
  const stored = observation({
    cik: "0000320193",
    ticker: "AAPL",
    taxonomy: "us-gaap",
    concept: "Revenues",
    value: 100,
    unit: "USD",
    periodStart: "2025-01-01",
    periodEnd: "2025-12-31",
    filed: "2026-02-01",
    accession: "0000320193-26-000001",
    form: "10-K",
    fiscalYear: 2025,
    fiscalPeriod: "FY",
    frame: null,
    dimensions: null,
  });
  const duplicate = observation({ ...stored, ticker: "DIFFERENT", sourceId: stored.sourceId, fingerprint: stored.fingerprint });
  assert.equal(sourceIdentity(duplicate), stored.sourceId);
  assert.equal(duplicate.fingerprint, stored.fingerprint);
  const conflict = observation({ ...stored, value: 101, sourceId: stored.sourceId, fingerprint: stored.fingerprint });
  assert.equal(conflict.sourceId, stored.sourceId);
  assert.notEqual(conflict.fingerprint, stored.fingerprint);
});

test("PostgreSQL proposal enforces immutability, selection, and restricted grants in SQL", () => {
  assert.match(sql, /fingerprint text not null/);
  assert.match(sql, /dimensions text/);
  assert.match(sql, /value numeric/);
  assert.match(sql, /concept not like 'metric:%'/);
  assert.match(sql, /sec_fact_observations are immutable/);
  assert.match(sql, /sec_fact_conflicts are append-only/);
  assert.match(sql, /sec_fact_decisions are append-only/);
  assert.match(sql, /sec_fact_selections are append-only/);
  assert.match(sql, /this file is not an upgrade/);
  assert.match(sql, /pg_advisory_xact_lock/);
  assert.match(sql, /chosen.value is null or chosen.accession is null or chosen.filed is null/);
  assert.match(sql, /status in \('accepted', 'rejected', 'pending', 'superseded', 'missing-provenance', 'invalid'\)/);
  assert.match(sql, /enable row level security/);
  assert.match(sql, /revoke all on public\.sec_fact_observations, public\.sec_fact_conflicts, public\.sec_fact_decisions, public\.sec_fact_selections from anon, authenticated/);
  assert.match(sql, /grant select, insert on public\.sec_fact_observations to service_role/);
  assert.doesNotMatch(sql, /grant (update|delete)/i);
  assert.doesNotMatch(sql, /alter table public\.sec_statement_facts/i);
  assert.doesNotMatch(sql, /policy /i);
});

test("frozen score and debt baselines stay unchanged beside the PostgreSQL proposal", () => {
  assert.equal(scoreSnapshot({ price: 20, pe: 20, revenueGrowth: 0.1, netMargin: 0.2, currentRatio: 1.5, debtToEquity: 0.5, yearLow: 10, yearHigh: 30 }).score, 66);
  assert.equal(scoreSnapshot({ price: 20, pe: 10, revenueGrowth: null, netMargin: null, currentRatio: 1.5, debtToEquity: 2, shareholdersEquity: -5, yearLow: 10, yearHigh: 30 }).pillars.find((pillar) => pillar.label === "Financial Health")?.score, 40);
  const spec = JSON.parse(readFileSync("shadow/marketstack/reports/health-debt-approved-mapping-spec.json", "utf8"));
  assert.equal(spec.specificationVersion, "sec-debt-mapping-1");
  assert.equal(spec.active, false);
  assert.equal(spec.approved.length, 89);
  assert.deepEqual(spec.rejected.map((row: { ticker: string }) => row.ticker).sort(), ["PGR", "PYPL", "TRV"]);
});
