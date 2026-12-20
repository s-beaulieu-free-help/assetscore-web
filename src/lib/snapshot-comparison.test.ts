import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FmpSnapshot } from "./fmp";
import {
  classifyNumeric,
  compareSnapshots,
  COMPARISON_SAMPLE,
  renderComparisonMarkdown,
  summarizeComparisons,
} from "./snapshot-comparison";

function snap(overrides: Partial<FmpSnapshot> = {}): FmpSnapshot {
  return {
    symbol: "AAPL",
    companyName: "Apple",
    exchange: "XNAS",
    price: 100,
    change: 1,
    marketCap: 1_000_000,
    pe: 20,
    annualPe: 22,
    revenue: 1000,
    revenueGrowth: 0.1,
    netMargin: 0.2,
    currentRatio: 1.5,
    debtToEquity: 0.5,
    operatingIncome: 200,
    eps: 5,
    shareholdersEquity: 400,
    volume: 1_000_000,
    yearLow: 80,
    yearHigh: 120,
    sector: "Technology",
    industry: "Consumer Electronics",
    isEtf: false,
    statementDate: "2024-09-28",
    fetchedAt: "2026-12-13T00:00:00.000Z",
    history: [
      { date: "2026-01-02", price: 90 },
      { date: "2026-12-02", price: 100 },
    ],
    ...overrides,
  };
}

describe("classifyNumeric", () => {
  it("separates matches, gaps, and missing sides", () => {
    assert.equal(classifyNumeric(1, 1.001, 0.01, 0.02).kind, "match");
    assert.equal(classifyNumeric(1, 2, 0.01, 0.02).kind, "differs");
    assert.equal(classifyNumeric(null, 2).kind, "missing-fmp");
    assert.equal(classifyNumeric(2, null).kind, "missing-validated");
    assert.equal(classifyNumeric(null, null).kind, "both-missing");
  });
});

describe("compareSnapshots", () => {
  it("keeps matching inputs as matches and preserves score formulas", () => {
    const fmp = snap();
    const validated = snap();
    const row = compareSnapshots("AAPL", "large-tech", fmp, validated);
    assert.equal(row.fields.find((field) => field.field === "price")?.kind, "match");
    assert.equal(row.finalScore.kind, "match");
    assert.equal(row.critical.length, 0);
  });

  it("reports missing validated debt separately from a numeric mismatch", () => {
    const row = compareSnapshots(
      "ABBV",
      "debt-definition-mismatch",
      snap({ symbol: "ABBV", debtToEquity: 1.2 }),
      snap({ symbol: "ABBV", debtToEquity: null }),
    );
    const debt = row.fields.find((field) => field.field === "debtToEquity");
    assert.equal(debt?.kind, "missing-validated");
    assert.equal(debt?.cause, "eligibility");
  });

  it("attributes blocked history gaps without inventing momentum bars", () => {
    const row = compareSnapshots(
      "FDX",
      "blocked-history",
      snap({
        symbol: "FDX",
        history: [
          { date: "2026-01-02", price: 40 },
          { date: "2026-12-02", price: 45 },
        ],
        yearLow: 30,
        yearHigh: 50,
      }),
      snap({
        symbol: "FDX",
        history: [],
        yearLow: null,
        yearHigh: null,
        price: 45,
      }),
    );
    assert.equal(row.fields.find((field) => field.field === "historyPoints")?.cause, "blocked-history");
    assert.equal(row.fields.find((field) => field.field === "yearLow")?.kind, "missing-validated");
    const momentum = row.pillars.find((pillar) => pillar.label === "Momentum");
    assert.ok(momentum);
    assert.notEqual(momentum?.cause, "none");
  });

  it("flags large final-score gaps as critical", () => {
    const row = compareSnapshots(
      "AAPL",
      "large-tech",
      snap({ pe: 8, revenueGrowth: 0.4, netMargin: 0.3, debtToEquity: 0.2, currentRatio: 2 }),
      snap({ pe: 80, revenueGrowth: -0.2, netMargin: -0.1, debtToEquity: 3, currentRatio: 0.4 }),
    );
    assert.equal(row.finalScore.kind, "differs");
    assert.ok(row.critical.some((item) => item.includes("Final AssetScore differs")));
  });

  it("includes the fixed sample size near thirty tickers", () => {
    assert.ok(COMPARISON_SAMPLE.length >= 28 && COMPARISON_SAMPLE.length <= 32);
    assert.ok(COMPARISON_SAMPLE.some((item) => item.category === "reit"));
    assert.ok(COMPARISON_SAMPLE.some((item) => item.category.includes("blocked")));
  });

  it("renders markdown with missing and differ sections", () => {
    const rows = [
      compareSnapshots("AAPL", "large-tech", snap(), snap({ price: 101 })),
      compareSnapshots("ABBV", "debt-definition-mismatch", snap({ debtToEquity: 1 }), snap({ debtToEquity: null })),
    ];
    const summary = summarizeComparisons(rows);
    assert.equal(summary.tickerCount, 2);
    const markdown = renderComparisonMarkdown(rows);
    assert.match(markdown, /# FMP vs validated snapshot comparison/);
    assert.match(markdown, /## AAPL/);
    assert.match(markdown, /debtToEquity/);
  });
});
