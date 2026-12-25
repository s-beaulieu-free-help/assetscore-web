import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { headlineScore, scoreFillClass, scoreSnapshot, scoreStep, scoreTextClass, type ScoreInput } from "./score";

function input(overrides: Partial<ScoreInput> = {}): ScoreInput {
  return {
    price: 20,
    pe: 20,
    revenueGrowth: 0.1,
    netMargin: 0.2,
    currentRatio: 1.5,
    debtToEquity: 0.5,
    yearLow: 10,
    yearHigh: 30,
    history: [],
    revenue: 100,
    operatingIncome: 20,
    eps: 1,
    shareholdersEquity: 50,
    ...overrides,
  };
}

describe("score colors", () => {
  it("uses one step for each ten points and leaves invalid scores uncolored", () => {
    assert.equal(scoreStep(100), 90);
    assert.equal(scoreStep(90), 90);
    assert.equal(scoreStep(89), 80);
    assert.equal(scoreStep(9), 0);
    assert.equal(scoreStep(0), 0);
    assert.equal(scoreStep(null), null);
    assert.equal(scoreStep(Number.NaN), null);
    assert.equal(scoreTextClass(92), scoreTextClass(100));
    assert.notEqual(scoreTextClass(92), scoreTextClass(80));
    assert.equal(scoreTextClass(null), "text-muted");
    assert.equal(scoreFillClass(undefined), "bg-white/15");
    assert.equal(scoreFillClass(55), "bg-score-50");
  });
});

describe("headline score", () => {
  it("moves five scores 15% toward the median and rounds the average", () => {
    assert.equal(headlineScore([90, 80, 75, 70, 20]), 68);
  });

  it("does not score two pillars", () => {
    assert.equal(headlineScore([90, 60]), null);
  });

  it("does not score a single pillar", () => {
    assert.equal(headlineScore([82]), null);
  });

  it("does not redistribute missing pillar weights", () => {
    assert.equal(headlineScore([90, null, 70, undefined, 30]), null);
  });

  it("stays put when every score is equal", () => {
    assert.equal(headlineScore([75, 75, 75, 75, 75]), 75);
  });

  it("returns null when nothing is available", () => {
    assert.equal(headlineScore([null, undefined]), null);
  });

  it("keeps boundary and decimal inputs inside 0–100", () => {
    assert.equal(headlineScore([0, 0, 0, 0, 0]), 0);
    assert.equal(headlineScore([100, 100, 100, 100, 100]), 100);
    assert.equal(headlineScore([0, 100, 0, 100, 50]), 50);
    assert.equal(headlineScore([99.6, 99.6, 99.6, 99.6, 99.6]), 100);
    assert.equal(headlineScore([10.2, 80.4, 40.5, 50, 60]), 48);
    const score = headlineScore([0.4, 99.8, 50.2, 40, 60]);
    assert.ok(score != null && score >= 0 && score <= 100);
  });
});

describe("distorted annual results", () => {
  it("does not treat a one-time profit as cheap, profitable, or low debt", () => {
    const scored = scoreSnapshot(
      input({
        price: 4.62,
        pe: 0.3,
        revenueGrowth: null,
        netMargin: 0.795,
        currentRatio: 4.56,
        debtToEquity: -10,
        yearLow: null,
        yearHigh: null,
        revenue: 275_500_000,
        operatingIncome: -333_600_000,
        eps: -1.83,
        shareholdersEquity: -1_000_000,
      }),
    );
    const pillar = (label: string) => scored.pillars.find((item) => item.label === label);
    assert.equal(pillar("Value")?.score, null);
    assert.equal(pillar("Quality")?.score, 0);
    assert.equal(pillar("Financial Health")?.score, 40);
  });

  it("keeps an ordinary positive margin and a positive multiple", () => {
    const scored = scoreSnapshot(input());
    const pillar = (label: string) => scored.pillars.find((item) => item.label === label);
    assert.equal(pillar("Value")?.score, 81);
    assert.equal(pillar("Quality")?.score, 63);
    assert.equal(pillar("Financial Health")?.score, 80);
  });

  it("does not score zero or negative trailing earnings as a cheap valuation", () => {
    const negative = scoreSnapshot(input({ pe: -4, operatingIncome: -10, eps: -1 }));
    const zero = scoreSnapshot(input({ pe: 0, eps: 0 }));
    assert.equal(negative.pillars.find((item) => item.label === "Value")?.score, null);
    assert.equal(zero.pillars.find((item) => item.label === "Value")?.score, null);
  });
});
