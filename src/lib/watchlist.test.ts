import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { evolutionSeries, scoreDirection, type ScoreObservation } from "./score-history";
import { METHODOLOGY_CHANGED_NOTICE, watchlistNotices } from "./watchlist";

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

const currentPillars = [
  { label: "Value", score: 50 },
  { label: "Growth", score: 60 },
  { label: "Quality", score: 60 },
  { label: "Financial Health", score: 80 },
  { label: "Momentum", score: 90 },
];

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

  it("keeps latest-methodology chart filtering when M4 and M5 observations are mixed", () => {
    const rows = [
      observation({ asOf: "2026-12-20", score: 71, methodologyVersion: "4" }),
      observation({ asOf: "2026-12-23", score: 64, methodologyVersion: "4" }),
      observation({ asOf: "2026-12-24", score: 66, methodologyVersion: "5" }),
      observation({ asOf: "2026-12-25", score: 70, methodologyVersion: "5" }),
    ];
    const series = evolutionSeries(rows);
    assert.deepEqual(
      series.map((row) => ({ asOf: row.asOf, score: row.score, methodologyVersion: row.methodologyVersion })),
      [
        { asOf: "2026-12-24", score: 66, methodologyVersion: "5" },
        { asOf: "2026-12-25", score: 70, methodologyVersion: "5" },
      ],
    );
    assert.equal(series.every((row) => row.methodologyVersion === "5"), true);
    assert.equal(rows.filter((row) => row.methodologyVersion === "4").length, 2);
  });
});

describe("watchlist notices", () => {
  it("flags a large score move and a pillar drop, and stays quiet otherwise", () => {
    const previous = observation({ asOf: "2026-11-01", score: 80, quality: 74 });
    const moved = watchlistNotices(
      {
        score: 72,
        methodologyVersion: "3",
        pillars: currentPillars,
      },
      previous,
    );
    assert.equal(moved[0], "AssetScore moved from 80 on 2026-11-01 to 72.");
    assert.equal(moved[1], "Quality fell from 74 to 60.");
    assert.deepEqual(
      watchlistNotices({ score: 82, methodologyVersion: "3", pillars: [{ label: "Quality", score: 70 }] }, previous),
      [],
    );
    assert.deepEqual(watchlistNotices({ score: 40, methodologyVersion: "3", pillars: [] }, null), []);
  });

  it("compares M5 scores only with a previous M5 observation", () => {
    const previous = observation({ asOf: "2026-12-24", score: 80, quality: 74, methodologyVersion: "5" });
    const moved = watchlistNotices(
      { score: 72, methodologyVersion: "5", pillars: currentPillars },
      previous,
    );
    assert.deepEqual(moved, [
      "AssetScore moved from 80 on 2026-12-24 to 72.",
      "Quality fell from 74 to 60.",
    ]);
  });

  it("compares M4 scores only with a previous M4 observation", () => {
    const previous = observation({ asOf: "2026-12-23", score: 80, quality: 74, methodologyVersion: "4" });
    const moved = watchlistNotices(
      { score: 72, methodologyVersion: "4", pillars: currentPillars },
      previous,
    );
    assert.deepEqual(moved, [
      "AssetScore moved from 80 on 2026-12-23 to 72.",
      "Quality fell from 74 to 60.",
    ]);
  });

  it("suppresses M5 versus M4 numerical score and pillar comparisons", () => {
    const previous = observation({ asOf: "2026-12-23", score: 80, quality: 74, methodologyVersion: "4" });
    const notices = watchlistNotices(
      { score: 64, methodologyVersion: "5", pillars: currentPillars },
      previous,
    );
    assert.deepEqual(notices, [METHODOLOGY_CHANGED_NOTICE]);
    assert.equal(notices.some((notice) => notice.includes("moved from") || notice.includes("fell from")), false);
  });

  it("fails closed when a methodology label is missing", () => {
    const previous = observation({ asOf: "2026-12-23", score: 80, quality: 74, methodologyVersion: "4" });
    assert.deepEqual(
      watchlistNotices({ score: 64, pillars: currentPillars }, previous),
      [METHODOLOGY_CHANGED_NOTICE],
    );
    assert.deepEqual(
      watchlistNotices(
        { score: 64, methodologyVersion: "5", pillars: currentPillars },
        { ...previous, methodologyVersion: undefined as unknown as ScoreObservation["methodologyVersion"] },
      ),
      [METHODOLOGY_CHANGED_NOTICE],
    );
    assert.deepEqual(
      watchlistNotices(
        { score: 64, methodologyVersion: null, pillars: currentPillars },
        previous,
      ),
      [METHODOLOGY_CHANGED_NOTICE],
    );
  });
});

describe("stored history labels", () => {
  it("preserves historical observations and their original methodology labels", () => {
    const parsed = JSON.parse(readFileSync(path.join(process.cwd(), "src", "data", "score-history.json"), "utf8")) as {
      observations?: Array<{ methodologyVersion?: string; score?: number }>;
    };
    const rows = parsed.observations ?? [];
    assert.equal(rows.length, 9837);
    assert.equal(rows.filter((row) => row.methodologyVersion === "3").length, 9321);
    assert.equal(rows.filter((row) => row.methodologyVersion === "4").length, 516);
    assert.equal(rows.some((row) => row.methodologyVersion === "5"), false);
    assert.equal(rows.every((row) => row.methodologyVersion === "3" || row.methodologyVersion === "4"), true);
    assert.equal(rows.every((row) => typeof row.score === "number"), true);
  });

  it("shows methodology labels on the stock-page history table and keeps chart filtering", () => {
    const stockView = readFileSync(path.join(process.cwd(), "src", "components", "stock-view.tsx"), "utf8");
    const chart = readFileSync(path.join(process.cwd(), "src", "components", "score-evolution.tsx"), "utf8");
    const favorites = readFileSync(path.join(process.cwd(), "src", "components", "favorites-board.tsx"), "utf8");
    assert.match(stockView, /Methodology/);
    assert.match(stockView, /row\.methodologyVersion/);
    assert.match(stockView, /not directly comparable/);
    assert.match(chart, /evolutionSeries\(rows\)/);
    assert.match(chart, /latest methodology series/);
    assert.match(favorites, /methodologyVersion: saved\.methodologyVersion/);
    assert.match(favorites, /methodologyVersion: stock\.methodologyVersion/);
  });
});
