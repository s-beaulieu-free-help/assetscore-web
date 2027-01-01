import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { assembleCanonicalPublication, currentSessionPriceFields, methodology5HistoryAppend, type PublishedScoreRow } from "./ranking-publication";
import { datasetFromPublished, sortScreener } from "./screener";
import { headlineScore, scoreSnapshot, type ScoreInput } from "./score";
import { rankSectors } from "./sectors";
import { loadCuratedUniverse } from "./universe-population";

function completeInput(overrides: Partial<ScoreInput> = {}): ScoreInput {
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
    operatingCashFlow: 15,
    cash: 20,
    currentLiabilities: 10,
    totalDebt: 25,
    sector: "Technology",
    industry: "Software",
    ...overrides,
  };
}

function publishedRow(overrides: Partial<PublishedScoreRow> = {}): PublishedScoreRow {
  return {
    symbol: "AAPL",
    name: "Apple Inc.",
    score: 66,
    band: "Mixed",
    indexes: ["sp500"],
    price: 20,
    ...currentSessionPriceFields(),
    marketCap: null,
    pe: 20,
    annualPe: null,
    revenueGrowth: 0.1,
    netMargin: 0.2,
    currentRatio: 1.5,
    debtToEquity: 0.5,
    value: 81,
    growth: 58,
    quality: 63,
    health: 80,
    momentum: 50,
    sector: "Technology",
    industry: "Software",
    industryGroup: "general",
    methodologyVersion: "5",
    scoreStatus: "current",
    ...overrides,
  };
}

describe("Methodology 5 eligibility", () => {
  it("does not produce an overall score from two, three, or four pillars", () => {
    const two = scoreSnapshot(completeInput({ pe: null, netMargin: null, currentRatio: null, debtToEquity: null, cash: null, totalDebt: null }));
    const three = scoreSnapshot(completeInput({ pe: null, currentRatio: null, debtToEquity: null, cash: null, totalDebt: null }));
    const four = scoreSnapshot(completeInput({ pe: null }));
    for (const scored of [two, three, four]) {
      assert.equal(scored.score, null);
      assert.equal(scored.band, null);
      assert.equal(scored.methodologyVersion, "5");
      assert.ok(scored.unscoredReason === "incomplete-pillars" || scored.unscoredReason === "insufficient-inputs");
    }
    assert.equal(two.coverage.available, 2);
    assert.equal(three.coverage.available, 3);
    assert.equal(four.coverage.available, 4);
  });

  it("scores five valid pillars with the existing weights", () => {
    const scored = scoreSnapshot(completeInput());
    assert.equal(scored.coverage.available, 5);
    assert.equal(scored.score, headlineScore(scored.pillars.map((pillar) => pillar.score)));
    assert.equal(scored.methodologyVersion, "5");
    assert.equal(scored.unscoredReason, null);
    assert.ok(scored.score != null);
  });

  it("never redistributes missing weights and does not convert missing data to zero", () => {
    assert.equal(headlineScore([90, 100, null, 80, 70]), null);
    const scored = scoreSnapshot(completeInput({ revenueGrowth: null }));
    assert.equal(scored.pillars.find((pillar) => pillar.label === "Growth")?.score, null);
    assert.equal(scored.score, null);
    assert.notEqual(scored.pillars.find((pillar) => pillar.label === "Growth")?.score, 0);
  });

  it("keeps weak fundamentals scored low when the required evidence exists", () => {
    const scored = scoreSnapshot(
      completeInput({
        pe: 80,
        revenueGrowth: -0.25,
        netMargin: -0.2,
        currentRatio: 0.4,
        debtToEquity: 4,
        operatingIncome: -10,
        operatingCashFlow: -5,
        yearLow: 18,
        yearHigh: 22,
        price: 18.2,
      }),
    );
    assert.equal(scored.coverage.available, 4);
    assert.equal(scored.pillars.find((pillar) => pillar.label === "Value")?.score, null);
    const weak = scoreSnapshot(
      completeInput({
        pe: 80,
        revenueGrowth: -0.25,
        netMargin: -0.2,
        currentRatio: 0.4,
        debtToEquity: 4,
        operatingIncome: 5,
        operatingCashFlow: -5,
        yearLow: 18,
        yearHigh: 22,
        price: 18.2,
      }),
    );
    assert.equal(weak.coverage.available, 5);
    assert.ok(weak.score != null && weak.score < 50);
    assert.equal(weak.band, "Weak");
    assert.ok((weak.pillars.find((pillar) => pillar.label === "Quality")?.score ?? 100) < 20);
  });

  it("does not count Financial Health from one incidental metric", () => {
    const scored = scoreSnapshot(completeInput({ debtToEquity: null, totalDebt: null, shareholdersEquity: 50 }));
    assert.equal(scored.pillars.find((pillar) => pillar.label === "Financial Health")?.score, null);
    assert.equal(scored.score, null);
  });

  it("keeps REITs, insurers, and banks represented but unscored", () => {
    for (const [industry, group] of [
      ["REIT - Healthcare", "reit"],
      ["Insurance - Property & Casualty", "insurance"],
      ["Banks - Diversified", "bank"],
    ] as const) {
      const scored = scoreSnapshot(completeInput({ sector: group === "reit" ? "Real Estate" : "Financial Services", industry }));
      assert.equal(scored.industryGroup, group);
      assert.equal(scored.score, null);
      assert.equal(scored.band, null);
      assert.equal(scored.unscoredReason, "sector-metrics-unavailable");
      assert.equal(scored.methodologyVersion, "5");
    }
    const well = scoreSnapshot(
      completeInput({
        sector: "Real Estate",
        industry: "REIT - Healthcare Facilities",
        revenueGrowth: 0.36,
        yearLow: 150,
        yearHigh: 230,
        price: 229,
      }),
    );
    assert.equal(well.score, null);
    assert.equal(well.pillars.find((pillar) => pillar.label === "Growth")?.score != null, true);
    assert.equal(well.pillars.find((pillar) => pillar.label === "Momentum")?.score != null, true);
  });
});

describe("Methodology 5 publication and consumers", () => {
  it("does not carry SPCX, ECHO, or any legacy score forward as a current M5 score", () => {
    const previous = new Map<string, PublishedScoreRow>([
      ["ECHO", publishedRow({ symbol: "ECHO", score: 39, methodologyVersion: "3", scoreStatus: "carried-forward" })],
      ["SPCX", publishedRow({ symbol: "SPCX", score: 71, methodologyVersion: "3", scoreStatus: "carried-forward", momentum: 71, value: null, growth: null, quality: null, health: null })],
    ]);
    const published = assembleCanonicalPublication({
      members: [
        { symbol: "ECHO", name: "EchoStar", indexes: ["sp500"] },
        { symbol: "SPCX", name: "SpaceX", indexes: ["nasdaq100"] },
        { symbol: "AAPL", name: "Apple Inc.", indexes: ["sp500"] },
      ],
      previous,
      current: new Map([
        ["AAPL", publishedRow()],
        ["SPCX", publishedRow({ symbol: "SPCX", score: null, band: null, methodologyVersion: "5", scoreStatus: "unavailable", value: null, growth: null, quality: null, health: null, momentum: 71, unscoredReason: "incomplete-pillars" })],
      ]),
    });
    assert.equal(published.length, 3);
    assert.equal(published.find((row) => row.symbol === "ECHO")?.score, null);
    assert.equal(published.find((row) => row.symbol === "SPCX")?.score, null);
    assert.equal(published.find((row) => row.symbol === "ECHO")?.methodologyVersion, null);
    assert.equal(published.some((row) => row.scoreStatus === "carried-forward"), false);
    assert.equal(published.find((row) => row.symbol === "AAPL")?.methodologyVersion, "5");
    const history = methodology5HistoryAppend([], published, "2026-12-24");
    assert.deepEqual(history.map((row) => row.symbol), ["AAPL"]);
    assert.equal(history[0]?.methodologyVersion, "5");
  });

  it("does not mislabel an old methodology score as M5 and keeps 518 members loadable", () => {
    const dataset = JSON.parse(readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8")) as {
      universe: Array<PublishedScoreRow>;
    };
    assert.equal(dataset.universe.length, 518);
    assert.equal(loadCuratedUniverse().length, 518);
    const loaded = datasetFromPublished({
      universe: dataset.universe.map((row) => ({
        ...row,
        band: row.band ?? undefined,
        indexes: row.indexes.filter((index): index is "sp500" | "nasdaq100" | "dow" => index === "sp500" || index === "nasdaq100" || index === "dow"),
      })),
    });
    assert.equal(loaded.rows.length, 518);
    assert.equal(loaded.rows.every((row) => row.methodologyVersion !== "5" ? row.score == null : true), true);
    const well = loaded.rows.find((row) => row.symbol === "WELL");
    assert.equal(well?.score, null);
    const sorted = sortScreener(loaded.rows, "score", "desc");
    assert.equal(sorted.length, 518);
    const sectors = rankSectors(loaded.rows);
    assert.equal(sectors.length, 11);
  });

  it("permits methodology 5 on score_snapshots without rewriting history or privileges", () => {
    const migration = readFileSync(
      path.join(process.cwd(), "supabase", "migrations", "20261224210000_m5_score_snapshots_methodology_5.sql"),
      "utf8",
    );
    const sql = migration.replace(/--.*$/gm, "");
    assert.match(sql, /methodology_version in \('1', '2', '3', '4', '5'\)/);
    assert.match(sql, /drop constraint/);
    assert.doesNotMatch(sql, /\b(delete|truncate|update|insert|grant|revoke|policy)\b/i);
  });

  it("keeps stock-page and ranking calculations on the same scoring function", () => {
    const ranking = readFileSync(path.join(process.cwd(), "scripts", "publish-top-rated.ts"), "utf8");
    const preview = readFileSync(path.join(process.cwd(), "scripts", "preview-x535-ranking.ts"), "utf8");
    const page = readFileSync(path.join(process.cwd(), "src", "lib", "fmp.ts"), "utf8");
    assert.match(ranking, /scoreSnapshot/);
    assert.match(preview, /scoreSnapshot/);
    assert.match(page, /scoreSnapshot/);
    assert.match(ranking, /methodology_version: "5"/);
    assert.doesNotMatch(ranking, /methodology_version: "4"/);
    const input = completeInput();
    assert.equal(scoreSnapshot(input).score, scoreSnapshot({ ...input }).score);
  });
});
