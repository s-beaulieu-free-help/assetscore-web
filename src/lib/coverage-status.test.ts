import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { historyStatus, latestPriceStatus, normalizationStatus, rangeStatus } from "./coverage-status";

describe("validated coverage", () => {
  it("treats the current weekday as safe and an older session as stale", () => {
    assert.equal(latestPriceStatus("2026-12-02", "2026-12-02"), "SAFE");
    assert.equal(latestPriceStatus("2026-12-01", "2026-12-02"), "LIMITED");
    assert.equal(latestPriceStatus("2026-11-20", "2026-12-02"), "STALE");
    assert.equal(latestPriceStatus(null, "2026-12-02"), "UNSUPPORTED");
  });

  it("does not call a short or gapped history safe", () => {
    assert.equal(historyStatus([]), "UNSUPPORTED");
    assert.equal(historyStatus(["2026-12-01", "2026-12-02"]), "LIMITED");
    const dates = Array.from({ length: 2400 }, (_, index) => new Date(Date.UTC(2016, 0, 1 + index)).toISOString().slice(0, 10));
    assert.equal(historyStatus(dates), "SAFE");
  });

  it("leaves an ambiguous split limited and a missing range unsupported", () => {
    assert.equal(normalizationStatus(["apply", "ambiguous"], true), "LIMITED");
    assert.equal(normalizationStatus(["ignored"], true), "SAFE");
    assert.equal(normalizationStatus([], false), "UNSUPPORTED");
    assert.equal(rangeStatus(10, 10), "UNSUPPORTED");
    assert.equal(rangeStatus(12, 9), "SAFE");
  });
});
