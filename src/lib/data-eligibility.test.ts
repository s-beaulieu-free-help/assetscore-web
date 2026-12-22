import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { scoreSnapshot } from "./score";
import {
  acceptSecCurrentRatio,
  acceptSecDebt,
  barsForChart,
  barsForMomentum,
  barsForPortfolioHistory,
  BLOCKED_HISTORY,
  fieldEligibility,
  finitePrice,
  historyEligibility,
  latestPriceEligibility,
  nextAuditVersion,
  reproducibleCurrentTickers,
  reproducibleDebtTickers,
} from "./data-eligibility";

const bars = [{ date: "2026-12-02", close: 10 }];

describe("field gates", () => {
  it("keeps a missing debt value null", () => {
    assert.equal(acceptSecDebt("AAPL", null), null);
    assert.equal(acceptSecDebt("AAPL", Number.NaN), null);
    assert.equal(finitePrice(null), null);
    assert.equal(finitePrice(0), null);
  });

  it("accepts the SEC debt ratio only for the reproducible cases", () => {
    const accepted = reproducibleDebtTickers();
    assert.equal(accepted.length, 89);
    assert.equal(acceptSecDebt(accepted[0], 0.4), 0.4);
    assert.equal(acceptSecDebt("ABBV", 1.2), null);
    assert.equal(fieldEligibility("ABBV", "debt_to_equity"), "BLOCKED");
  });

  it("keeps the negative-equity health rule", () => {
    const scored = scoreSnapshot({
      price: 20,
      pe: 10,
      revenueGrowth: 0.1,
      netMargin: 0.2,
      currentRatio: 1.5,
      debtToEquity: 2,
      yearLow: 10,
      yearHigh: 30,
      history: [],
      shareholdersEquity: -5,
    });
    assert.equal(scored.pillars.find((pillar) => pillar.label === "Financial Health")?.score, 40);
  });

  it("does not tie the current ratio to the debt gate", () => {
    const current = reproducibleCurrentTickers();
    assert.equal(current.length, 408);
    const debtBlocked = current.find((ticker) => fieldEligibility(ticker, "debt_to_equity") !== "SAFE");
    assert.ok(debtBlocked);
    assert.equal(acceptSecCurrentRatio(debtBlocked, 1.8), 1.8);
    assert.equal(acceptSecDebt(debtBlocked, 0.5), null);
  });
});

describe("blocked history", () => {
  it("keeps the unresolved unsafe series out of momentum, charts, and portfolio history", () => {
    assert.equal(BLOCKED_HISTORY.length, 10);
    assert.equal(historyEligibility("SNDK") === "BLOCKED", false);
    for (const ticker of BLOCKED_HISTORY) {
      assert.equal(historyEligibility(ticker), "BLOCKED");
      assert.deepEqual(barsForMomentum(ticker, bars), []);
      assert.deepEqual(barsForChart(ticker, bars), []);
      assert.deepEqual(barsForPortfolioHistory(ticker, bars), []);
    }
  });

  it("still allows a latest price when history is blocked", () => {
    assert.equal(historyEligibility("SPCX"), "BLOCKED");
    assert.equal(latestPriceEligibility("SPCX"), "SAFE");
    assert.equal(latestPriceEligibility("BNY"), "SAFE");
  });
});

describe("append-only audit", () => {
  it("adds a new version and keeps the earlier decision", () => {
    const existing = ["1"];
    const next = nextAuditVersion(existing);
    assert.equal(next, "2");
    assert.deepEqual(existing, ["1"]);
  });

  it("starts at version 1 when nothing has been recorded", () => {
    assert.equal(nextAuditVersion([]), "1");
  });
});

describe("unchanged score", () => {
  it("reproduces the same headline from the same inputs", () => {
    const scored = scoreSnapshot({
      price: 20,
      pe: 20,
      revenueGrowth: 0.1,
      netMargin: 0.2,
      currentRatio: 1.5,
      debtToEquity: 0.5,
      yearLow: 10,
      yearHigh: 30,
      history: [],
    });
    assert.equal(scored.score, 66);
    assert.equal(scored.pillars.find((pillar) => pillar.label === "Momentum")?.score, 50);
  });
});
