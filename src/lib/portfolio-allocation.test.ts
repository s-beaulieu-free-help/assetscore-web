import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { percentWeights, portfolioPositions, roundMoney, sharesForCost } from "./portfolio-allocation";

describe("portfolio allocation", () => {
  it("turns dollar amounts into percentages that total 100", () => {
    const weights = percentWeights([50, 30, 20]);
    assert.deepEqual(weights, [50, 30, 20]);
    const uneven = percentWeights([1, 1, 1]);
    assert.ok(uneven);
    assert.equal(Math.round(uneven.reduce((sum, weight) => sum + Math.round(weight * 10000), 0)), 1_000_000);
  });

  it("keeps share counts fixed when the price changes", () => {
    const entered = portfolioPositions(
      [{ allocation: 100, amount: 1000, shares: sharesForCost(1000, 100), price: 100 }],
      { mode: "dollar", strategy: "market", baseValue: null },
    );
    const later = portfolioPositions(
      [{ allocation: 100, amount: 1000, shares: entered.positions[0].shares, price: 125 }],
      { mode: "dollar", strategy: "market", baseValue: null },
    );
    assert.equal(later.positions[0].shares, entered.positions[0].shares);
    assert.equal(roundMoney(later.positions[0].marketValue ?? 0), 1250);
    assert.equal(roundMoney(later.positions[0].gain ?? 0), 250);
    assert.equal(later.positions[0].currentPercent, 100);
    assert.equal(later.positions[0].targetPercent, null);
  });

  it("shows the gap between a fixed target and the weight after prices move", () => {
    const first = sharesForCost(6000, 100);
    const second = sharesForCost(4000, 50);
    const result = portfolioPositions(
      [
        { allocation: 60, amount: 6000, shares: first, price: 150 },
        { allocation: 40, amount: 4000, shares: second, price: 40 },
      ],
      { mode: "dollar", strategy: "fixed", baseValue: null },
    );
    assert.equal(roundMoney(result.totalValue ?? 0), 12200);
    assert.ok(Math.abs((result.positions[0].currentPercent ?? 0) - (9000 / 12200) * 100) < 1e-9);
    assert.ok(Math.abs((result.positions[0].targetPercent ?? 0) - 60) < 1e-9);
    assert.ok((result.positions[0].gap ?? 0) > 0);
    assert.ok((result.positions[1].gap ?? 0) < 0);
    const gap = result.positions.reduce((sum, row) => sum + (row.gap ?? 0), 0);
    assert.ok(Math.abs(gap) < 1e-8);
  });

  it("uses a portfolio value to price percentage weights without inventing a gain before shares exist", () => {
    const result = portfolioPositions(
      [
        { allocation: 25, amount: null, shares: null, price: 50 },
        { allocation: 75, amount: null, shares: null, price: 100 },
      ],
      { mode: "percent", strategy: "fixed", baseValue: 10000 },
    );
    assert.equal(roundMoney(result.positions[0].cost ?? 0), 2500);
    assert.equal(roundMoney(result.positions[1].cost ?? 0), 7500);
    assert.equal(roundMoney(result.totalValue ?? 0), 10000);
    assert.equal(roundMoney(result.positions[0].gain ?? 0), 0);
  });

  it("keeps an unpriced percentage target as the current weight", () => {
    const result = portfolioPositions([{ allocation: 40, amount: null, shares: null, price: null }], {
      mode: "percent",
      strategy: "fixed",
      baseValue: null,
    });
    assert.equal(result.positions[0].currentPercent, 40);
    assert.equal(result.positions[0].gap, 0);
    assert.equal(result.totalValue, null);
  });

  it("leaves market value empty when a price is missing", () => {
    const result = portfolioPositions(
      [{ allocation: 100, amount: 500, shares: 2, price: null }],
      { mode: "dollar", strategy: "market", baseValue: null },
    );
    assert.equal(result.totalValue, null);
    assert.equal(result.positions[0].marketValue, null);
    assert.equal(result.positions[0].currentPercent, null);
    assert.equal(result.positions[0].gain, null);
  });
});
