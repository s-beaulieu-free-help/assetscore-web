import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeBars, planAdjustments, type RawBar } from "./corporate-actions";

function bar(date: string, close: number): RawBar {
  return { date, open: close, high: close, low: close, close, volume: 100 };
}

describe("corporate action normalization", () => {
  it("applies two confirmed splits once each and leaves the raw close on the bar", () => {
    const bars = [bar("2020-08-28", 1500), bar("2020-08-31", 300), bar("2022-08-24", 900), bar("2022-08-25", 300)];
    const decisions = planAdjustments(bars, [
      { symbol: "EX", date: "2020-08-31", factor: 5 },
      { symbol: "EX", date: "2022-08-25", factor: 3 },
    ]);
    assert.deepEqual(decisions.map((decision) => decision.action), ["apply", "apply"]);
    const normalized = normalizeBars(bars, decisions);
    assert.equal(normalized[0].rawClose, 1500);
    assert.equal(normalized[0].close, 100);
    assert.equal(normalized[2].close, 300);
    assert.equal(normalized[3].close, 300);
    assert.equal(normalized[0].volume, 100);
  });

  it("does not apply a split when the close series has no jump", () => {
    const bars = [bar("2020-08-28", 120), bar("2020-08-31", 125)];
    const [decision] = planAdjustments(bars, [{ symbol: "EX", date: "2020-08-31", factor: 4 }]);
    assert.equal(decision.action, "already-reflected");
    assert.equal(normalizeBars(bars, [decision])[0].close, 120);
  });

  it("ignores a factor that is too close to an ordinary session", () => {
    const bars = [bar("2021-06-02", 100), bar("2021-06-03", 95)];
    const [decision] = planAdjustments(bars, [{ symbol: "EX", date: "2021-06-03", factor: 1.05 }]);
    assert.equal(decision.action, "ignored");
    assert.equal(normalizeBars(bars, [decision])[0].factor, 1);
  });
});
