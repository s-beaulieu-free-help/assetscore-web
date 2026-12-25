import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  RANK_CHANGE_UNAVAILABLE,
  currentDatasetMethodology,
  previousDatasetMethodology,
  rankChangeComparison,
  rankChanges,
  rankChangesFromDatasets,
  rankedIndex,
  type RankChangeCurrentRow,
  type RankChangePreviousRow,
} from "./rankings";

function pillars(score: number) {
  return { value: score, growth: score, quality: score, health: score, momentum: score };
}

function currentRow(symbol: string, methodologyVersion: string | null): RankChangeCurrentRow {
  return { symbol, methodologyVersion };
}

function previousRow(symbol: string, score: number, methodologyVersion: string | null): RankChangePreviousRow {
  return { symbol, methodologyVersion, ...pillars(score) };
}

const sameMethodologyCurrent = [
  currentRow("BBB", "5"),
  currentRow("AAA", "5"),
  currentRow("CCC", "5"),
  currentRow("DDD", "5"),
  currentRow("EEE", "5"),
];

const sameMethodologyPreviousM5 = [
  previousRow("AAA", 90, "5"),
  previousRow("BBB", 80, "5"),
  previousRow("CCC", 70, "5"),
  previousRow("DDD", 60, "5"),
  previousRow("EEE", 50, "5"),
];

describe("dataset methodology completeness", () => {
  it("returns M5 only when every current row is explicitly M5", () => {
    assert.equal(currentDatasetMethodology([{ methodologyVersion: "5" }, { methodologyVersion: "5" }]), "5");
  });

  it("returns M4 only when every current row is explicitly M4", () => {
    assert.equal(currentDatasetMethodology([{ methodologyVersion: "4" }, { methodologyVersion: "4" }]), "4");
  });

  it("returns null for mixed M4 and M5 current rows", () => {
    assert.equal(currentDatasetMethodology([{ methodologyVersion: "4" }, { methodologyVersion: "5" }]), null);
  });

  it("returns null when one current row is M5 and another label is missing", () => {
    assert.equal(currentDatasetMethodology([{ methodologyVersion: "5" }, { methodologyVersion: null }]), null);
    assert.equal(currentDatasetMethodology([{ methodologyVersion: "5" }, {}]), null);
  });

  it("returns null when one current row is M5 and another label is invalid", () => {
    assert.equal(currentDatasetMethodology([{ methodologyVersion: "5" }, { methodologyVersion: "6" }]), null);
    assert.equal(currentDatasetMethodology([{ methodologyVersion: "5" }, { methodologyVersion: "m5" }]), null);
  });

  it("returns null for an empty current dataset", () => {
    assert.equal(currentDatasetMethodology([]), null);
  });

  it("keeps previous-dataset methodology equally strict", () => {
    assert.equal(previousDatasetMethodology([{ methodologyVersion: "5" }, { methodologyVersion: "5" }]), "5");
    assert.equal(previousDatasetMethodology([{ methodologyVersion: "4" }, { methodologyVersion: "4" }]), "4");
    assert.equal(previousDatasetMethodology([{ methodologyVersion: "4" }, { methodologyVersion: "5" }]), null);
    assert.equal(previousDatasetMethodology([{ methodologyVersion: "5" }, { methodologyVersion: null }]), null);
    assert.equal(previousDatasetMethodology([{ methodologyVersion: "5" }, { methodologyVersion: "6" }]), null);
    assert.equal(previousDatasetMethodology([]), null);
  });
});

describe("rankChanges methodology comparability", () => {
  it("calculates rank changes when both datasets are methodology 5", () => {
    const result = rankChangesFromDatasets(sameMethodologyCurrent, sameMethodologyPreviousM5);
    assert.equal(result.available, true);
    assert.equal(result.methodologyVersion, "5");
    assert.equal(result.changes.get("BBB")?.label, "↑ 1");
    assert.equal(result.changes.get("AAA")?.label, "↓ 1");
    assert.equal(result.changes.has("CCC"), false);
  });

  it("calculates rank changes when both datasets are methodology 4", () => {
    const current = sameMethodologyCurrent.map((row) => ({ ...row, methodologyVersion: "4" }));
    const previous = sameMethodologyPreviousM5.map((row) => ({ ...row, methodologyVersion: "4" }));
    const result = rankChangesFromDatasets(current, previous);
    assert.equal(result.available, true);
    assert.equal(result.methodologyVersion, "4");
    assert.equal(result.changes.get("BBB")?.direction, "up");
    assert.equal(result.changes.get("AAA")?.direction, "down");
  });

  it("suppresses M5 versus M4 rank-change comparisons", () => {
    const previous = sameMethodologyPreviousM5.map((row) => ({ ...row, methodologyVersion: "4" }));
    const result = rankChangesFromDatasets(sameMethodologyCurrent, previous);
    assert.equal(result.available, false);
    assert.equal(result.changes.size, 0);
  });

  it("suppresses rank changes when the current methodology is missing", () => {
    const current = sameMethodologyCurrent.map((row) => ({ ...row, methodologyVersion: null }));
    const result = rankChangesFromDatasets(current, sameMethodologyPreviousM5);
    assert.equal(result.available, false);
    assert.equal(result.changes.size, 0);
  });

  it("keeps rank changes available only when both complete datasets have the same methodology", () => {
    const complete = rankChangesFromDatasets(sameMethodologyCurrent, sameMethodologyPreviousM5);
    assert.equal(complete.available, true);
    const partialCurrent = rankChangesFromDatasets(
      [...sameMethodologyCurrent.slice(0, 4), currentRow("EEE", null)],
      sameMethodologyPreviousM5,
    );
    assert.equal(partialCurrent.available, false);
    assert.equal(partialCurrent.changes.size, 0);
    const invalidCurrent = rankChangesFromDatasets(
      [...sameMethodologyCurrent.slice(0, 4), currentRow("EEE", "6")],
      sameMethodologyPreviousM5,
    );
    assert.equal(invalidCurrent.available, false);
    const partialPrevious = rankChangesFromDatasets(
      sameMethodologyCurrent,
      [...sameMethodologyPreviousM5.slice(0, 4), previousRow("EEE", 50, null)],
    );
    assert.equal(partialPrevious.available, false);
    assert.equal(partialPrevious.changes.size, 0);
  });

  it("suppresses rank changes when the previous methodology is missing", () => {
    const previous = sameMethodologyPreviousM5.map((row) => ({ ...row, methodologyVersion: null }));
    const result = rankChangesFromDatasets(sameMethodologyCurrent, previous);
    assert.equal(result.available, false);
    assert.equal(result.changes.size, 0);
  });

  it("keeps same-methodology rank-change calculations unchanged", () => {
    const current = [
      currentRow("MU", "4"),
      currentRow("NVDA", "4"),
      currentRow("AAPL", "4"),
      currentRow("KO", "4"),
      currentRow("WELL", "4"),
    ];
    const previous = [
      previousRow("NVDA", 88, "4"),
      previousRow("MU", 80, "4"),
      previousRow("AAPL", 70, "4"),
      previousRow("KO", 60, "4"),
      previousRow("IBM", 50, "4"),
    ];
    const result = rankChangesFromDatasets(current, previous);
    assert.equal(result.available, true);
    assert.deepEqual(result.changes.get("MU"), {
      label: "↑ 1",
      direction: "up",
      title: "Rank is 1 place higher than the previous stored list.",
    });
    assert.deepEqual(result.changes.get("NVDA"), {
      label: "↓ 1",
      direction: "down",
      title: "Rank is 1 place lower than the previous stored list.",
    });
    assert.deepEqual(result.changes.get("WELL"), {
      label: "New",
      direction: "new",
      title: "Not in the previous stored list.",
    });
    assert.equal(result.changes.has("AAPL"), false);
  });

  it("does not compare the current published ranking with a different stored methodology", () => {
    const ranked = rankedIndex("sp500");
    const comparison = rankChangeComparison("sp500", ranked.rows);
    assert.equal(comparison.available, false);
    assert.equal(comparison.changes.size, 0);
    assert.equal(rankChanges("sp500", ranked.rows).size, 0);
    assert.equal(rankChanges("nasdaq100", rankedIndex("nasdaq100").rows).size, 0);
    assert.equal(rankChanges("dow", rankedIndex("dow").rows).size, 0);
  });

  it("keeps the homepage from displaying misleading rank-change arrows when comparison is unavailable", () => {
    const source = readFileSync(path.join(process.cwd(), "src", "components", "top-rated-lists.tsx"), "utf8");
    assert.match(source, /rankChangeComparison/);
    assert.match(source, /RANK_CHANGE_UNAVAILABLE/);
    assert.match(source, /comparison\.available \? comparison\.changes\.get\(row\.symbol\) \?\? null : null/);
    assert.match(source, /lists\.some\(\(list\) => !list\.rankChangesAvailable\)/);
    assert.equal(RANK_CHANGE_UNAVAILABLE.includes("same methodology"), true);
    const incomplete = rankChangesFromDatasets(
      [...sameMethodologyCurrent.slice(0, 4), currentRow("EEE", null)],
      sameMethodologyPreviousM5,
    );
    assert.equal(incomplete.available, false);
    assert.equal(incomplete.changes.size, 0);
  });
});
