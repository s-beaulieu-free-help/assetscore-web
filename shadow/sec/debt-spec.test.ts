import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { acceptSecDebt } from "../../src/lib/data-eligibility.ts";
import { classifyDebtCase } from "./debt-mapping.ts";
import { activeDebtProposals } from "./debt-proposals.ts";
import { scoreSnapshot } from "../../src/lib/score.ts";

type Spec = {
  specificationVersion: string;
  active: boolean;
  counts: Record<string, number>;
  approved: Array<{ ticker: string; concept: string; reportingDate: string | null; unit: string | null; accession: string | null; calculatedRatio: number | null; validationStatus: string }>;
  rejected: Array<{ ticker: string; proposedMapping: string; active: boolean; verdict: string }>;
};

function load() {
  const spec = JSON.parse(readFileSync("shadow/marketstack/reports/health-debt-approved-mapping-spec.json", "utf8")) as Spec;
  const baseline = JSON.parse(readFileSync("shadow/marketstack/reports/health-debt-three-proposals.json", "utf8")) as { baseline: { rows: Array<{ ticker: string; class: string; concept: string; periodEnd: string | null; unit: string | null; accession: string | null; secRatio: number | null }> } };
  const coverage = readFileSync("shadow/marketstack/reports/health-debt-coverage.csv", "utf8").trim().split(/\n/).slice(1);
  return { spec, baseline, coverage };
}

test("the 89 approved mappings keep the audited concept, period, unit, accession, and ratio", () => {
  const { spec, baseline } = load();
  assert.equal(spec.specificationVersion, "sec-debt-mapping-1");
  assert.equal(spec.active, false);
  assert.equal(spec.approved.length, 89);
  const audited = new Map(baseline.baseline.rows.filter((row) => row.class === "A").map((row) => [row.ticker, row]));
  for (const mapping of spec.approved) {
    const prior = audited.get(mapping.ticker);
    assert.ok(prior);
    assert.equal(mapping.concept, prior?.concept);
    assert.equal(mapping.reportingDate, prior?.periodEnd);
    assert.equal(mapping.unit, prior?.unit);
    assert.equal(mapping.accession, prior?.accession);
    assert.equal(mapping.calculatedRatio, prior?.secRatio);
    assert.equal(mapping.validationStatus, "approved");
  }
});

test("rejected proposals stay out of the approved set and out of the debt input", () => {
  const { spec } = load();
  const approved = new Set(spec.approved.map((row) => row.ticker));
  for (const proposal of spec.rejected) {
    assert.equal(approved.has(proposal.ticker), false);
    assert.equal(proposal.active, false);
    assert.equal(acceptSecDebt(proposal.ticker, 1), null);
  }
  assert.equal(spec.rejected.map((row) => `${row.ticker}:${row.proposedMapping}:${row.verdict}`).join("|"), "PYPL:LongTermDebtNoncurrent:NOT EQUIVALENT|PGR:DebtLongtermAndShorttermCombinedAmount:INSUFFICIENT EVIDENCE|TRV:DebtLongtermAndShorttermCombinedAmount:INSUFFICIENT EVIDENCE");
  assert.equal(activeDebtProposals().length, 0);
});

test("unresolved, unavailable, and mismatched debt stays null", () => {
  const { spec, coverage } = load();
  const counts: Record<string, number> = {};
  for (const line of coverage) {
    const status = line.match(/,(approved|rejected|definition-mismatch|unavailable|negative-equity|unresolved),/)?.[1];
    assert.ok(status);
    counts[status] = (counts[status] ?? 0) + 1;
  }
  assert.equal(coverage.length, 518);
  assert.deepEqual(counts, spec.counts);
  assert.equal(acceptSecDebt("ADI", 0.3), null);
  assert.equal(acceptSecDebt("PYPL", 9_987_000_000 / 20_256_000_000), null);
  assert.equal(acceptSecDebt("PGR", 6_897_000_000 / 30_323_000_000), null);
  assert.equal(acceptSecDebt("TRV", 9_267_000_000 / 32_894_000_000), null);
  const approved = spec.approved[0];
  assert.equal(acceptSecDebt(approved.ticker, approved.calculatedRatio), approved.calculatedRatio);
  assert.equal(acceptSecDebt(approved.ticker, null), null);
});

test("an earlier period or a second debt assembly is not approved", () => {
  const { spec } = load();
  const approved = new Set(spec.approved.map((row) => row.ticker));
  for (const ticker of ["ADI", "BF-B", "CEG", "IEX", "LIN"]) assert.equal(approved.has(ticker), false);
  const earlier = classifyDebtCase({
    published: 0.5,
    currentConcept: "LongTermDebt",
    currentRatio: 0.8,
    currentUnit: "USD",
    equity: 100,
    equityUnit: "USD",
    equityEnd: "2025-12-31",
    negativeEquity: false,
    sameDate: [],
    priorComplete: { concept: "LongTermDebt", value: 50, unit: "USD", end: "2024-12-31", filed: "2025-02-01", accession: "old", form: "10-K", equivalent: true },
  });
  assert.equal(earlier.proposed, null);
  assert.equal(scoreSnapshot({ price: 20, pe: 10, revenueGrowth: null, netMargin: null, currentRatio: 1.5, debtToEquity: 2, shareholdersEquity: -5, yearLow: 10, yearHigh: 30 }).pillars.find((pillar) => pillar.label === "Financial Health")?.score, 40);
  assert.equal(scoreSnapshot({ price: 20, pe: 20, revenueGrowth: 0.1, netMargin: 0.2, currentRatio: 1.5, debtToEquity: 0.5, yearLow: 10, yearHigh: 30 }).score, 66);
});
