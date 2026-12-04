import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { scoreSnapshot } from "../../src/lib/score.ts";
import {
  coverageCheckpoint,
  decide,
  emptyStore,
  ingestResponse,
  observation,
  selectCurrent,
  selectHistorical,
  SELECTION_RULE_VERSION,
  storeObservation,
  type FactObservation,
} from "./fact-integrity.ts";

const query = { cik: "0000000001", taxonomy: "us-gaap", concept: "Revenues", periodEnd: "2025-12-31", unit: "USD", periodStart: "2025-01-01" };

function row(overrides: Partial<FactObservation> = {}) {
  return observation({
    cik: "0000000001",
    ticker: "TEST",
    taxonomy: "us-gaap",
    concept: "Revenues",
    value: 100,
    unit: "USD",
    periodStart: "2025-01-01",
    periodEnd: "2025-12-31",
    filed: "2026-02-01",
    accession: "0000000001-26-000001",
    form: "10-K",
    fiscalYear: 2025,
    fiscalPeriod: "FY",
    frame: null,
    dimensions: null,
    ingestedAt: "2026-03-01T00:00:00.000Z",
    ...overrides,
  });
}

function accept(store: ReturnType<typeof emptyStore>, fact: FactObservation, at = "2026-03-01T00:00:00.000Z") {
  storeObservation(store, fact);
  decide(store, fact.sourceId, "accepted", "filing provenance is complete", at);
  return fact;
}

test("an amendment stays beside the original filing", () => {
  const store = emptyStore();
  const original = accept(store, row());
  const amended = accept(store, row({ value: 110, filed: "2026-04-01", accession: "0000000001-26-000002", form: "10-K/A" }), "2026-04-02T00:00:00.000Z");
  assert.equal(store.observations.size, 2);
  assert.equal(selectCurrent(store, query)?.sourceId, amended.sourceId);
  assert.equal(selectHistorical(store, query, "2026-03-01")?.value, original.value);
  assert.equal(selectHistorical(store, query, "2026-04-01")?.value, amended.value);
});

test("a restatement does not overwrite the original value", () => {
  const store = emptyStore();
  const original = accept(store, row({ value: 80, filed: "2025-02-01", accession: "0000000001-25-000001" }));
  accept(store, row({ value: 90, filed: "2026-02-01", accession: "0000000001-26-000009" }), "2026-02-02T00:00:00.000Z");
  assert.equal(store.observations.get(original.sourceId)?.value, 80);
});

test("a newer rejected filing does not replace the accepted selection", () => {
  const store = emptyStore();
  const original = accept(store, row());
  const rejected = storeObservation(store, row({ value: 1, filed: "2026-06-01", accession: "0000000001-26-000099" })).observation;
  decide(store, rejected.sourceId, "rejected", "the value failed validation", "2026-06-02T00:00:00.000Z");
  assert.equal(selectCurrent(store, query)?.sourceId, original.sourceId);
});

test("a newer pending or missing-provenance filing is not selected", () => {
  const store = emptyStore();
  const original = accept(store, row());
  const pending = storeObservation(store, row({ value: 5, filed: "2026-06-01", accession: "0000000001-26-000050" })).observation;
  decide(store, pending.sourceId, "pending", "awaiting review", "2026-06-02T00:00:00.000Z");
  const missing = storeObservation(store, row({ value: 6, filed: null, accession: null })).observation;
  decide(store, missing.sourceId, "missing-provenance", "no accession", "2026-06-03T00:00:00.000Z");
  assert.equal(selectCurrent(store, query)?.sourceId, original.sourceId);
});

test("different accessions for the same period both remain stored", () => {
  const store = emptyStore();
  const first = accept(store, row({ accession: "0000000001-26-000001" }));
  const second = accept(store, row({ accession: "0000000001-26-000002", filed: "2026-02-02" }), "2026-02-03T00:00:00.000Z");
  assert.notEqual(first.sourceId, second.sourceId);
  assert.equal(store.observations.size, 2);
});

test("different units are not mixed when the requested unit is absent", () => {
  const store = emptyStore();
  accept(store, row({ unit: "USD" }));
  accept(store, row({ unit: "EUR", value: 90, accession: "0000000001-26-000003" }), "2026-02-02T00:00:00.000Z");
  assert.equal(selectCurrent(store, { ...query, unit: undefined })?.value ?? null, null);
  assert.equal(selectCurrent(store, { ...query, unit: "EUR" })?.value, 90);
});

test("different period durations are not mixed", () => {
  const store = emptyStore();
  accept(store, row({ periodStart: "2025-01-01" }));
  accept(store, row({ periodStart: "2025-07-01", value: 40, accession: "0000000001-26-000004" }), "2026-02-02T00:00:00.000Z");
  assert.equal(selectCurrent(store, { ...query, periodStart: undefined })?.value ?? null, null);
  assert.equal(selectCurrent(store, { ...query, periodStart: "2025-07-01" })?.value, 40);
});

test("duplicate ingestion of the same source identity adds no second row", () => {
  const store = emptyStore();
  const fact = row();
  assert.equal(storeObservation(store, fact).inserted, true);
  assert.equal(storeObservation(store, fact).inserted, false);
  decide(store, fact.sourceId, "accepted", "filing provenance is complete", "2026-03-01T00:00:00.000Z");
  decide(store, fact.sourceId, "accepted", "filing provenance is complete", "2026-03-02T00:00:00.000Z");
  assert.equal(store.observations.size, 1);
  assert.equal(store.decisions.length, 1);
});

test("an older accepted filing does not replace a newer accepted selection", () => {
  const store = emptyStore();
  const newer = accept(store, row({ filed: "2026-02-01", accession: "0000000001-26-000010" }));
  accept(store, row({ filed: "2025-02-01", accession: "0000000001-25-000010", value: 70 }), "2026-05-01T00:00:00.000Z");
  assert.equal(selectCurrent(store, query)?.sourceId, newer.sourceId);
});

test("a rejected observation can be followed by a separate accepted observation", () => {
  const store = emptyStore();
  const rejected = storeObservation(store, row({ value: 1, accession: "0000000001-26-000011" })).observation;
  decide(store, rejected.sourceId, "rejected", "failed validation", "2026-03-01T00:00:00.000Z");
  const accepted = accept(store, row({ value: 120, accession: "0000000001-26-000012", filed: "2026-04-01" }), "2026-04-02T00:00:00.000Z");
  assert.equal(selectCurrent(store, query)?.sourceId, accepted.sourceId);
  assert.equal(store.observations.get(rejected.sourceId)?.value, 1);
});

test("an empty or null ingestion does not erase a stored fact", () => {
  const store = emptyStore();
  const fact = accept(store, row());
  assert.deepEqual(ingestResponse(store, null), { stored: 0, conflicts: 0 });
  assert.deepEqual(ingestResponse(store, []), { stored: 0, conflicts: 0 });
  assert.equal(store.observations.get(fact.sourceId)?.value, 100);
});

test("a null value is stored and cannot become the selection", () => {
  const store = emptyStore();
  const good = accept(store, row());
  const empty = storeObservation(store, row({ value: null, accession: "0000000001-26-000013", filed: "2026-07-01" })).observation;
  const decision = decide(store, empty.sourceId, "accepted", "incoming value was empty", "2026-07-02T00:00:00.000Z");
  assert.equal(decision.status, "invalid");
  assert.equal(selectCurrent(store, query)?.sourceId, good.sourceId);
});

test("multiple fiscal periods stay separate", () => {
  const store = emptyStore();
  accept(store, row({ fiscalPeriod: "FY", periodEnd: "2025-12-31" }));
  const quarter = accept(store, row({ fiscalPeriod: "Q1", periodStart: "2025-01-01", periodEnd: "2025-03-31", value: 20, accession: "0000000001-25-000020", filed: "2025-05-01", form: "10-Q" }));
  assert.equal(selectCurrent(store, query)?.value, 100);
  assert.equal(selectCurrent(store, { ...query, periodEnd: "2025-03-31" })?.sourceId, quarter.sourceId);
});

test("a company checkpoint does not claim that every metric is present", () => {
  const checkpoint = coverageCheckpoint({ symbol: "TEST", observationsStored: 10, requiredMetrics: ["revenue", "net_margin"], acceptedMetrics: ["revenue"] });
  assert.equal(checkpoint.complete, false);
  assert.deepEqual(checkpoint.missingMetrics, ["net_margin"]);
});

test("the same historical snapshot produces the same score inputs", () => {
  const store = emptyStore();
  const fact = accept(store, row({ concept: "RevenueGrowth", value: 0.1, unit: "ratio", periodStart: null }));
  const selected = selectHistorical(store, { cik: fact.cik, taxonomy: fact.taxonomy, concept: fact.concept, periodEnd: fact.periodEnd, unit: "ratio" }, "2026-12-02");
  const input = { price: 20, pe: 20, revenueGrowth: 0.1, netMargin: 0.2, currentRatio: 1.5, debtToEquity: 0.5, yearLow: 10, yearHigh: 30 };
  assert.equal(selected?.value, input.revenueGrowth);
  assert.equal(scoreSnapshot(input).score, 66);
  assert.equal(scoreSnapshot({ ...input, revenueGrowth: selected?.value ?? null }).score, 66);
  assert.equal(scoreSnapshot({ price: 20, pe: 10, revenueGrowth: null, netMargin: null, currentRatio: 1.5, debtToEquity: 2, shareholdersEquity: -5, yearLow: 10, yearHigh: 30 }).pillars.find((pillar) => pillar.label === "Financial Health")?.score, 40);
});

test("the frozen debt specification and readiness counts stay in place", () => {
  const spec = JSON.parse(readFileSync("shadow/marketstack/reports/health-debt-approved-mapping-spec.json", "utf8"));
  const readiness = JSON.parse(readFileSync("shadow/marketstack/reports/sec-fundamental-readiness.json", "utf8"));
  assert.equal(spec.specificationVersion, "sec-debt-mapping-1");
  assert.equal(spec.active, false);
  assert.equal(spec.approved.length, 89);
  assert.equal(spec.counts.rejected, 3);
  assert.deepEqual(spec.rejected.map((row: { ticker: string }) => row.ticker).sort(), ["PGR", "PYPL", "TRV"]);
  assert.equal(readiness.universe, 518);
  assert.equal(readiness.debtEligible, 89);
  assert.equal(readiness.metrics.annual_revenue_growth.verified, 437);
  assert.equal(SELECTION_RULE_VERSION, "sec-fact-selection-2");
});

test("the versioned migration is a proposal and does not rewrite the current fact table", () => {
  const sql = readFileSync("supabase/migrations/20261203180000_sec_fact_versions.sql", "utf8");
  assert.match(sql, /NOT APPLIED/);
  assert.match(sql, /sec_fact_observations are immutable/);
  assert.match(sql, /sec_fact_decisions are append-only/);
  assert.match(sql, /latest_status is distinct from 'accepted'/);
  assert.doesNotMatch(sql, /grant delete/i);
  assert.doesNotMatch(sql, /alter table public\.sec_statement_facts/i);
  assert.doesNotMatch(sql, /delete from public\.sec_statement_facts/i);
});
