import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { trailingDilutedEps, trailingPriceToEarnings, type QuarterEps } from "./trailing-pe";

function quarters(values: Array<number | null>, currency = "USD"): QuarterEps[] {
  return values.map((epsDiluted, index) => ({
    date: `2026-0${4 - index}-01`,
    epsDiluted,
    currency,
  }));
}

describe("trailing price-to-earnings", () => {
  it("divides the latest price by four quarters of diluted earnings", () => {
    const rows = quarters([1.25, 1.1, 0.9, 0.75]);
    assert.equal(trailingDilutedEps(rows), 4);
    assert.equal(trailingPriceToEarnings(80, rows), 20);
  });

  it("leaves the multiple unavailable when a quarter, the currency, or the earnings cannot support it", () => {
    assert.equal(trailingPriceToEarnings(80, quarters([1, 1, 1])), null);
    assert.equal(trailingPriceToEarnings(80, quarters([1, null, 1, 1])), null);
    assert.equal(trailingPriceToEarnings(80, quarters([1, 1, 1, -4])), null);
    assert.equal(trailingPriceToEarnings(80, quarters([0, 0, 0, 0])), null);
    assert.equal(trailingPriceToEarnings(0, quarters([1, 1, 1, 1])), null);
    assert.equal(trailingPriceToEarnings(80, quarters([1, 1, 1, 1], "EUR")), null);
    const mixed = quarters([1, 1, 1, 1]);
    mixed[0] = { ...mixed[0], currency: "CAD" };
    assert.equal(trailingPriceToEarnings(80, mixed), null);
  });
});
