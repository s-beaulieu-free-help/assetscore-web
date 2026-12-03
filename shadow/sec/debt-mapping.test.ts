import assert from "node:assert/strict";
import test from "node:test";
import { classifyDebtCase, equivalentDebtConcept } from "./debt-mapping.ts";
import { healthPillar } from "./metrics.ts";
import { scoreSnapshot } from "../../src/lib/score.ts";

const base = {
  published: 0.5,
  currentConcept: "LongTermDebt",
  currentRatio: 0.5,
  currentUnit: "USD",
  equity: 100,
  equityUnit: "USD",
  equityEnd: "2025-12-31",
  negativeEquity: false,
  priorComplete: null,
};

test("a lease-inclusive amount is not an equivalent debt concept", () => {
  assert.equal(equivalentDebtConcept("LongTermDebtAndCapitalLeaseObligations"), false);
  assert.equal(equivalentDebtConcept("Liabilities"), false);
  assert.equal(equivalentDebtConcept("LongTermDebtNoncurrent+DebtCurrent"), true);
});

test("a matching lease total is not accepted in place of debt", () => {
  const result = classifyDebtCase({
    ...base,
    currentConcept: "none",
    currentRatio: null,
    sameDate: [{ concept: "LongTermDebtAndCapitalLeaseObligations", value: 50, unit: "USD", end: "2025-12-31", filed: "2026-02-01", accession: "a", form: "10-K", equivalent: false }],
  });
  assert.equal(result.outcome, "DEFINITION_MISMATCH");
  assert.equal(result.proposed, null);
});

test("a missed non-lease total can be proposed only when nothing equivalent was selected", () => {
  const result = classifyDebtCase({
    ...base,
    currentConcept: "none",
    currentRatio: null,
    sameDate: [{ concept: "DebtLongtermAndShorttermCombinedAmount", value: 50, unit: "USD", end: "2025-12-31", filed: "2026-02-01", accession: "a", form: "10-K", equivalent: true }],
  });
  assert.equal(result.outcome, "ALTERNATIVE_TAG_EQUIVALENT");
  assert.equal(result.proposed?.concept, "DebtLongtermAndShorttermCombinedAmount");
  assert.equal(result.proposed?.end, "2025-12-31");
  assert.equal(result.proposed?.unit, "USD");
});

test("another matching debt presentation does not replace the current debt presentation", () => {
  const result = classifyDebtCase({
    ...base,
    currentRatio: 0.8,
    sameDate: [
      { concept: "LongTermDebt", value: 80, unit: "USD", end: "2025-12-31", filed: "2026-02-01", accession: "a", form: "10-K", equivalent: true },
      { concept: "DebtLongtermAndShorttermCombinedAmount", value: 50, unit: "USD", end: "2025-12-31", filed: "2026-02-01", accession: "a", form: "10-K", equivalent: true },
    ],
  });
  assert.equal(result.outcome, "INSUFFICIENT_EVIDENCE");
  assert.equal(result.proposed, null);
});

test("negative equity does not become a usable debt ratio", () => {
  const result = classifyDebtCase({ ...base, negativeEquity: true, equity: -5, sameDate: [] });
  assert.equal(result.outcome, "NO_ACCEPTED_VALUE");
  assert.equal(result.proposed, null);
  assert.equal(healthPillar(1.5, 2, -5), 40);
  const scored = scoreSnapshot({ price: 20, pe: 10, revenueGrowth: null, netMargin: null, currentRatio: 1.5, debtToEquity: 2, shareholdersEquity: -5, yearLow: 10, yearHigh: 30 });
  assert.equal(scored.pillars.find((pillar) => pillar.label === "Financial Health")?.score, 40);
});

test("the reviewed proposals stay inside the non-lease debt totals", async () => {
  const { readFileSync } = await import("node:fs");
  const review = JSON.parse(readFileSync("shadow/marketstack/reports/health-debt-mapping-review.json", "utf8")) as {
    referenceGroup: { classA: number; stillMatch: number; regressed: string[] };
    proposals: number;
    companies: Array<{ proposedConcept: string | null; outcome: string }>;
  };
  assert.equal(review.referenceGroup.classA, 89);
  assert.equal(review.referenceGroup.stillMatch, 89);
  assert.deepEqual(review.referenceGroup.regressed, []);
  const proposed = review.companies.filter((row) => row.proposedConcept);
  assert.equal(proposed.length, 3);
  for (const row of proposed) {
    assert.equal(row.outcome, "ALTERNATIVE_TAG_EQUIVALENT");
    assert.equal(equivalentDebtConcept(row.proposedConcept ?? ""), true);
    assert.equal(/Lease|Liabilities/.test(row.proposedConcept ?? ""), false);
  }
});

test("a missing debt value stays null", () => {
  const result = classifyDebtCase({ ...base, published: null, currentConcept: "none", currentRatio: null, sameDate: [] });
  assert.equal(result.proposed, null);
  assert.equal(result.outcome, "NO_ACCEPTED_VALUE");
});
