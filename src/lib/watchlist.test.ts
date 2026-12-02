import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evolutionSeries, scoreDirection, type ScoreObservation } from "./score-history";
import { watchlistNotices } from "./watchlist";

function observation(overrides: Partial<ScoreObservation> & Pick<ScoreObservation, "asOf" | "score">): ScoreObservation {
  return {
    symbol: "AAPL",
    name: "Apple",
    methodologyVersion: "3",
    industryGroup: "general",
    value: 50,
    growth: 60,
    quality: 70,
    health: 80,
    momentum: 90,
    ...overrides,
  };
}

describe("score evolution", () => {
  it("keeps one methodology and describes the stored change", () => {
    const rows = [
      observation({ asOf: "2026-11-01", score: 70, methodologyVersion: "2" }),
      observation({ asOf: "2026-11-02", score: 60, methodologyVersion: "3" }),
      observation({ asOf: "2026-11-20", score: 68, methodologyVersion: "3" }),
    ];
    const series = evolutionSeries(rows);
    assert.deepEqual(series.map((row) => row.score), [60, 68]);
    assert.equal(scoreDirection(series)?.label, "improving");
    assert.equal(scoreDirection([{ score: 70 }, { score: 67 }])?.label, "stable");
    assert.equal(scoreDirection([{ score: 70 }, { score: 64 }])?.label, "deteriorating");
    assert.equal(scoreDirection([{ score: 70 }]), null);
  });
});

describe("watchlist notices", () => {
  it("flags a large score move and a pillar drop, and stays quiet otherwise", () => {
    const previous = observation({ asOf: "2026-11-01", score: 80, quality: 74 });
    const moved = watchlistNotices(
      {
        score: 72,
        pillars: [
          { label: "Value", score: 50 },
          { label: "Growth", score: 60 },
          { label: "Quality", score: 60 },
          { label: "Financial Health", score: 80 },
          { label: "Momentum", score: 90 },
        ],
      },
      previous,
    );
    assert.equal(moved[0], "AssetScore moved from 80 on 2026-11-01 to 72.");
    assert.equal(moved[1], "Quality fell from 74 to 60.");
    assert.deepEqual(
      watchlistNotices({ score: 82, pillars: [{ label: "Quality", score: 70 }] }, previous),
      [],
    );
    assert.deepEqual(watchlistNotices({ score: 40, pillars: [] }, null), []);
  });
});
