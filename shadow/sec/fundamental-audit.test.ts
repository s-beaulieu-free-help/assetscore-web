import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { factsAsOf, classifyCalculated, CUTOFF } from "./fundamental-audit.ts";
import { calculateMetrics } from "./metrics.ts";
import { acceptSecDebt } from "../../src/lib/data-eligibility.ts";
import { activeDebtProposals } from "./debt-proposals.ts";
import { scoreSnapshot } from "../../src/lib/score.ts";
import type { SecFact } from "./facts.ts";

function fact(partial: Partial<SecFact> & { concept: string; value: number; end: string }): SecFact {
  return {
    cik: "0000000000", ticker: "TEST", companyName: "Test", taxonomy: "us-gaap", unit: "USD", currency: "USD",
    start: null, filed: "2026-02-01", accession: "0000000000-26-000001", form: "10-K", fiscalYear: 2025, fiscalPeriod: "FY",
    ...partial,
  };
}

test("a filing after the cutoff is excluded and a restatement already on file remains", () => {
  const early = fact({ concept: "Revenues", value: 10, end: "2025-12-31", start: "2025-01-01", filed: "2026-02-01" });
  const late = fact({ concept: "Revenues", value: 99, end: "2025-12-31", start: "2025-01-01", filed: "2026-12-15" });
  const kept = factsAsOf([early, late], CUTOFF);
  assert.deepEqual(kept.map((row) => row.value), [10]);
});

test("diluted weighted-average shares are not accepted as shares outstanding", () => {
  const equity = fact({ concept: "StockholdersEquity", value: 100, end: "2025-12-31" });
  const diluted = fact({ concept: "WeightedAverageNumberOfDilutedSharesOutstanding", value: 50, end: "2025-12-31", start: "2025-01-01", unit: "shares", currency: null });
  const metrics = calculateMetrics([equity, diluted], "general");
  assert.equal(metrics.find((metric) => metric.metric === "shares_outstanding")?.accepted, null);
  assert.equal(metrics.find((metric) => metric.metric === "diluted_weighted_average_shares")?.accepted, null);
});

test("unsupported calculated values stay null rather than zero", () => {
  assert.equal(classifyCalculated(null, 1, false), "C");
  assert.equal(acceptSecDebt("PYPL", 0.49), null);
  assert.equal(acceptSecDebt("PGR", 0.23), null);
  assert.equal(acceptSecDebt("TRV", 0.28), null);
  assert.equal(activeDebtProposals().length, 0);
});

test("the ingestion guard keeps a valid fact when a later write is empty or older", () => {
  const sql = readFileSync("supabase/migrations/20261202220000_ingestion_guards.sql", "utf8");
  assert.match(sql, /new\.value is null and old\.value is not null/);
  assert.match(sql, /old\.filed > new\.filed/);
  assert.match(sql, /return old/);
});

test("net income from another period does not create a margin", () => {
  const revenue = fact({ concept: "Revenues", value: 100, end: "2025-12-31", start: "2025-01-01" });
  const prior = fact({ concept: "Revenues", value: 80, end: "2024-12-31", start: "2024-01-01", filed: "2025-02-01" });
  const otherPeriod = fact({ concept: "NetIncomeLoss", value: 20, end: "2024-12-31", start: "2024-01-01", filed: "2025-02-01" });
  const margin = calculateMetrics([revenue, prior, otherPeriod], "general").find((metric) => metric.metric === "net_margin");
  assert.equal(margin?.accepted, null);
});

test("current liabilities on a different date do not form a current ratio", () => {
  const assets = fact({ concept: "AssetsCurrent", value: 30, end: "2025-12-31" });
  const liabilities = fact({ concept: "LiabilitiesCurrent", value: 10, end: "2024-12-31", filed: "2025-02-01" });
  const ratio = calculateMetrics([assets, liabilities], "general").find((metric) => metric.metric === "current_ratio");
  assert.equal(ratio?.accepted, null);
});

test("a newer filed value replaces the stored row and the migration does not archive the old value", () => {
  const sql = readFileSync("supabase/migrations/20261202220000_ingestion_guards.sql", "utf8");
  assert.match(sql, /return new/);
  assert.doesNotMatch(sql, /insert into public\.sec_statement_fact_history/);
});

test("the audit covers every company and keeps the debt specification inactive", () => {
  const report = JSON.parse(readFileSync("shadow/marketstack/reports/sec-fundamental-readiness.json", "utf8"));
  const coverage = readFileSync("shadow/marketstack/reports/sec-fundamental-company-coverage.csv", "utf8").trim().split(/\n/);
  assert.equal(report.universe, 518);
  assert.equal(report.debtEligible, 89);
  assert.equal(coverage.length, 519);
  assert.equal(report.debtApprovedButPillarOmitted + report.debtUsedByFinancialHealth, 89);
});

test("the fixed score samples stay unchanged", () => {
  assert.equal(scoreSnapshot({ price: 20, pe: 20, revenueGrowth: 0.1, netMargin: 0.2, currentRatio: 1.5, debtToEquity: 0.5, yearLow: 10, yearHigh: 30 }).score, 66);
  assert.equal(scoreSnapshot({ price: 20, pe: 10, revenueGrowth: null, netMargin: null, currentRatio: 1.5, debtToEquity: 2, shareholdersEquity: -5, yearLow: 10, yearHigh: 30 }).pillars.find((pillar) => pillar.label === "Financial Health")?.score, 40);
});
