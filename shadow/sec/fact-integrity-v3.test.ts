import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { scoreSnapshot } from "../../src/lib/score.ts";
import {
  decide,
  emptyStore,
  ingestBatch,
  isCalculatedMetric,
  observation,
  observationFingerprint,
  recordSelection,
  selectCurrent,
  selectHistorical,
  sourceIdentity,
  storeObservation,
  type FactObservation,
} from "./fact-integrity.ts";

function row(overrides: Partial<FactObservation> = {}) {
  return observation({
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
    ingestedAt: "2026-03-01T00:00:00.000Z",
    ...overrides,
  });
}

const query = { cik: "0000320193", taxonomy: "us-gaap", concept: "Revenues", periodEnd: "2025-12-31", unit: "USD", periodStart: "2025-01-01" };

test("the same observation ingested twice is one row", () => {
  const store = emptyStore();
  const fact = row();
  assert.equal(storeObservation(store, fact).outcome, "inserted");
  assert.equal(storeObservation(store, fact).outcome, "duplicate");
  assert.equal(store.observations.size, 1);
  assert.equal(store.conflicts.length, 0);
});

test("the same accession and value share one fingerprint", () => {
  const left = row();
  const right = row({ ticker: "AAPL" });
  assert.equal(left.sourceId, right.sourceId);
  assert.equal(left.fingerprint, right.fingerprint);
});

test("the same accession with a different value is a conflict and does not overwrite", () => {
  const store = emptyStore();
  const stored = storeObservation(store, row({ value: 100 })).observation;
  const incoming = row({ value: 125 });
  assert.equal(stored?.sourceId, incoming.sourceId);
  assert.notEqual(stored?.fingerprint, incoming.fingerprint);
  const result = storeObservation(store, incoming);
  assert.equal(result.outcome, "conflict");
  assert.equal(store.observations.get(incoming.sourceId)?.value, 100);
  assert.equal(store.conflicts.length, 1);
});

test("the same period from another accession is a new observation", () => {
  const store = emptyStore();
  const first = row();
  const second = row({ accession: "0000320193-26-000002", filed: "2026-02-15", value: 110 });
  storeObservation(store, first);
  storeObservation(store, second);
  assert.notEqual(first.sourceId, second.sourceId);
  assert.equal(store.observations.size, 2);
});

test("an amended filing and a later restatement both remain", () => {
  const store = emptyStore();
  const original = row();
  const amendment = row({ form: "10-K/A", accession: "0000320193-26-000003", filed: "2026-04-01", value: 108 });
  const restatement = row({ accession: "0000320193-27-000001", filed: "2027-02-01", value: 112, fiscalYear: 2026 });
  storeObservation(store, original);
  storeObservation(store, amendment);
  storeObservation(store, restatement);
  decide(store, original.sourceId, "accepted", "original filing", "2026-02-02T00:00:00.000Z");
  decide(store, amendment.sourceId, "accepted", "amendment", "2026-04-02T00:00:00.000Z");
  decide(store, restatement.sourceId, "accepted", "later filing", "2027-02-02T00:00:00.000Z");
  assert.equal(store.observations.size, 3);
  assert.equal(selectHistorical(store, query, "2026-03-01")?.value, 100);
  assert.equal(selectHistorical(store, query, "2026-05-01")?.value, 108);
  assert.equal(selectCurrent(store, query)?.accession, restatement.accession);
  assert.equal(store.decisions.filter((decision) => decision.previousDecisionId != null).length, 0);
});

test("a different unit, duration, frame, or dimension is a different identity", () => {
  const base = row();
  assert.notEqual(base.sourceId, row({ unit: "EUR" }).sourceId);
  assert.notEqual(base.sourceId, row({ periodStart: "2025-07-01" }).sourceId);
  assert.notEqual(base.sourceId, row({ frame: "CY2025" }).sourceId);
  assert.notEqual(base.sourceId, row({ dimensions: "segment=Americas" }).sourceId);
  assert.equal(sourceIdentity(base), base.sourceId);
  assert.equal(observationFingerprint(base), base.fingerprint);
});

test("a ticker change does not create a new observation", () => {
  const store = emptyStore();
  const first = storeObservation(store, row({ ticker: "AAPL" })).observation;
  const renamed = storeObservation(store, row({ ticker: "APPL" }));
  assert.equal(renamed.outcome, "duplicate");
  assert.equal(store.observations.get(first!.sourceId)?.ticker, "AAPL");
});

test("a decision revision is appended and the earlier decision remains", () => {
  const store = emptyStore();
  const fact = storeObservation(store, row()).observation!;
  const accepted = decide(store, fact.sourceId, "accepted", "complete", "2026-03-01T00:00:00.000Z");
  const superseded = decide(store, fact.sourceId, "superseded", "a later filing is selected", "2026-04-01T00:00:00.000Z");
  assert.equal(superseded.previousDecisionId, accepted.id);
  assert.equal(store.decisions.length, 2);
  assert.equal(store.decisions[0].status, "accepted");
});

test("rejected, pending, null, and missing-provenance observations are not selected", () => {
  const store = emptyStore();
  const good = storeObservation(store, row()).observation!;
  decide(store, good.sourceId, "accepted", "complete", "2026-03-01T00:00:00.000Z");
  const rejected = storeObservation(store, row({ accession: "0000320193-26-000090", filed: "2026-06-01", value: 1 })).observation!;
  decide(store, rejected.sourceId, "rejected", "failed", "2026-06-02T00:00:00.000Z");
  const pending = storeObservation(store, row({ accession: "0000320193-26-000091", filed: "2026-07-01", value: 2 })).observation!;
  decide(store, pending.sourceId, "pending", "waiting", "2026-07-02T00:00:00.000Z");
  const empty = storeObservation(store, row({ accession: "0000320193-26-000092", filed: "2026-08-01", value: null })).observation!;
  assert.equal(decide(store, empty.sourceId, "accepted", "empty", "2026-08-02T00:00:00.000Z").status, "invalid");
  const missing = storeObservation(store, row({ accession: null, filed: null, value: 9 })).observation!;
  assert.equal(decide(store, missing.sourceId, "accepted", "no filing", "2026-08-03T00:00:00.000Z").status, "missing-provenance");
  assert.equal(selectCurrent(store, query)?.sourceId, good.sourceId);
});

test("a calculated net-margin row is not stored as an SEC observation", () => {
  const store = emptyStore();
  const calculated = row({ concept: "metric:net_margin", value: null, accession: null, filed: null });
  assert.equal(isCalculatedMetric(calculated.concept), true);
  assert.equal(storeObservation(store, calculated).outcome, "calculated-metric");
  assert.equal(store.observations.size, 0);
  const repair = readFileSync("shadow/marketstack/reports/sec-fact-provenance-repair.csv", "utf8").trim().split(/\n/).slice(1);
  assert.equal(repair.length, 40);
  assert.equal(repair.every((line) => line.includes("metric:net_margin") && line.includes("missing-provenance")), true);
});

test("selection history keeps the earlier pointer when a later filing is chosen", () => {
  const store = emptyStore();
  const original = storeObservation(store, row()).observation!;
  const amendment = storeObservation(store, row({ form: "10-K/A", accession: "0000320193-26-000004", filed: "2026-04-01", value: 140 })).observation!;
  decide(store, original.sourceId, "accepted", "original", "2026-02-02T00:00:00.000Z");
  decide(store, amendment.sourceId, "accepted", "amendment", "2026-04-02T00:00:00.000Z");
  const first = recordSelection(store, "current", query, original.sourceId, "2026-02-02T00:00:00.000Z");
  const second = recordSelection(store, "current", query, amendment.sourceId, "2026-04-02T00:00:00.000Z");
  const historical = recordSelection(store, "historical", query, original.sourceId, "2026-05-01T00:00:00.000Z", "2026-03-01");
  assert.equal(store.selections.length, 3);
  assert.equal(first?.sourceId, original.sourceId);
  assert.equal(second?.sourceId, amendment.sourceId);
  assert.equal(historical?.sourceId, original.sourceId);
  assert.equal(selectHistorical(store, query, "2026-03-01")?.value, 100);
});

test("an older filing recorded later does not become the latest selection", () => {
  const store = emptyStore();
  const newer = storeObservation(store, row({ filed: "2026-04-01", accession: "0000320193-26-000008" })).observation!;
  const older = storeObservation(store, row({ filed: "2025-02-01", accession: "0000320193-25-000008", value: 70 })).observation!;
  decide(store, newer.sourceId, "accepted", "newer", "2026-04-02T00:00:00.000Z");
  decide(store, older.sourceId, "accepted", "older arrived late", "2026-05-01T00:00:00.000Z");
  recordSelection(store, "current", query, newer.sourceId, "2026-04-02T00:00:00.000Z");
  const late = recordSelection(store, "current", query, older.sourceId, "2026-05-01T00:00:00.000Z");
  assert.equal(late?.sourceId, newer.sourceId);
  assert.equal(store.selections.length, 1);
});

test("a batch is atomic, a second job waits, and an empty failure keeps the last good fact", () => {
  const store = emptyStore();
  const first = ingestBatch(store, [row()]);
  assert.equal(first.stored, 1);
  store.ingestionLock = true;
  const blocked = ingestBatch(store, [row({ accession: "0000320193-26-000077", filed: "2026-06-01" })]);
  assert.equal(blocked.failed, true);
  store.ingestionLock = false;
  const failed = ingestBatch(store, [row({ accession: "0000320193-26-000078", filed: "2026-07-01" }), row({ accession: "0000320193-26-000079", filed: "2026-08-01" })], { failAfter: 1 });
  assert.equal(failed.failed, true);
  assert.equal(store.observations.size, 1);
  assert.equal(ingestBatch(store, []).stored, 0);
  assert.equal(store.observations.get(row().sourceId)?.value, 100);
});

test("the old table key would collapse filings that the new identity keeps apart", () => {
  const original = row();
  const amendment = row({ form: "10-K/A", accession: "0000320193-26-000010", filed: "2026-04-01", value: 130 });
  const oldKey = `${original.ticker}|${original.concept}|${original.periodEnd}|annual_fact`;
  const amendedKey = `${amendment.ticker}|${amendment.concept}|${amendment.periodEnd}|annual_fact`;
  assert.equal(oldKey, amendedKey);
  assert.notEqual(original.sourceId, amendment.sourceId);
});

test("the unchanged score and frozen debt specification still match", () => {
  assert.equal(scoreSnapshot({ price: 20, pe: 20, revenueGrowth: 0.1, netMargin: 0.2, currentRatio: 1.5, debtToEquity: 0.5, yearLow: 10, yearHigh: 30 }).score, 66);
  assert.equal(scoreSnapshot({ price: 20, pe: 10, revenueGrowth: null, netMargin: null, currentRatio: 1.5, debtToEquity: 2, shareholdersEquity: -5, yearLow: 10, yearHigh: 30 }).pillars.find((pillar) => pillar.label === "Financial Health")?.score, 40);
  const spec = JSON.parse(readFileSync("shadow/marketstack/reports/health-debt-approved-mapping-spec.json", "utf8"));
  assert.equal(spec.active, false);
  assert.equal(spec.approved.length, 89);
  assert.equal(spec.counts.rejected, 3);
});
