import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { calculateMetrics } from "./metrics.ts";
import { activeDebtProposals, DEBT_PROPOSALS, verifiedDebtProposals } from "./debt-proposals.ts";
import { scoreSnapshot } from "../../src/lib/score.ts";

function fact(concept: string, value: number, end = "2025-12-31") {
  return {
    cik: "0000000000", ticker: "TEST", companyName: "Test", taxonomy: "us-gaap", concept, value,
    unit: "USD", currency: "USD", start: null, end, filed: "2026-02-03", accession: "0000000000-26-000001",
    form: "10-K", fiscalYear: 2025, fiscalPeriod: "FY",
  };
}

test("the original 89 debt mappings are unchanged in the baseline snapshot", () => {
  const report = JSON.parse(readFileSync("shadow/marketstack/reports/health-debt-three-proposals.json", "utf8")) as { baseline: { classA: number; classAStillMatch: number; regressed: string[] } };
  assert.equal(report.baseline.classA, 89);
  assert.equal(report.baseline.classAStillMatch, 89);
  assert.deepEqual(report.baseline.regressed, []);
});

test("PayPal is not an equivalent debt mapping", () => {
  const proposal = DEBT_PROPOSALS.find((row) => row.ticker === "PYPL");
  assert.equal(proposal?.verdict, "NOT EQUIVALENT");
  assert.equal(proposal?.periodEnd, proposal?.filed ? "2025-12-31" : "");
  assert.equal(proposal?.currency, "USD");
  assert.equal(proposal?.unit, "USD");
  assert.ok(proposal && proposal.debt / proposal.equity !== (proposal.debt + 1_397_000_000) / proposal.equity);
});

test("Progressive is not verified", () => {
  const proposal = DEBT_PROPOSALS.find((row) => row.ticker === "PGR");
  assert.equal(proposal?.verdict, "INSUFFICIENT EVIDENCE");
  assert.equal(proposal?.periodEnd, "2025-12-31");
  assert.equal(proposal?.currency, proposal?.unit);
});

test("Travelers is judged separately and is not verified", () => {
  const proposal = DEBT_PROPOSALS.find((row) => row.ticker === "TRV");
  assert.equal(proposal?.verdict, "INSUFFICIENT EVIDENCE");
  assert.notEqual(proposal?.reason, DEBT_PROPOSALS.find((row) => row.ticker === "PGR")?.reason);
});

test("a lease-inclusive amount is not an active proposal", () => {
  assert.equal(DEBT_PROPOSALS.some((row) => /Lease|Liabilities/.test(row.proposedMapping)), false);
});

test("a current portion is not treated as zero when the noncurrent tag is the only annual tag", () => {
  const equity = fact("StockholdersEquity", 20_256_000_000);
  const noncurrent = fact("LongTermDebtNoncurrent", 9_987_000_000);
  const ratio = calculateMetrics([equity, noncurrent], "general").find((metric) => metric.metric === "debt_to_equity");
  assert.equal(ratio?.accepted, null);
  assert.notEqual(ratio?.accepted, 0);
});

test("unapproved proposals do not become an active mapping", () => {
  assert.equal(activeDebtProposals().length, 0);
  assert.equal(verifiedDebtProposals().length, 0);
  for (const proposal of DEBT_PROPOSALS) assert.equal(proposal.active, false);
});

test("negative equity and identical inputs keep the existing scores", () => {
  assert.equal(scoreSnapshot({ price: 20, pe: 10, revenueGrowth: null, netMargin: null, currentRatio: 1.5, debtToEquity: 2, shareholdersEquity: -5, yearLow: 10, yearHigh: 30 }).pillars.find((pillar) => pillar.label === "Financial Health")?.score, 40);
  assert.equal(scoreSnapshot({ price: 20, pe: 20, revenueGrowth: 0.1, netMargin: 0.2, currentRatio: 1.5, debtToEquity: 0.5, yearLow: 10, yearHigh: 30 }).score, 66);
});
