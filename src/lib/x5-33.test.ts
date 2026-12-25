import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { calculateMetrics } from "../../shadow/sec/metrics";
import type { SecFact } from "../../shadow/sec/facts";
import { normalizeBars, planAdjustments, type RawBar } from "./corporate-actions";
import { scoreSnapshot, type ScoreInput } from "./score";
import { latestPeriodMetric, metricAlignedToStatement } from "./current-metric";

const REVENUE = 275_500_000;
const NET_INCOME = 219_000_000;
const OPERATING_INCOME = -333_600_000;
const CURRENT_ASSETS = 341_484_000;
const CURRENT_LIABILITIES = 74_917_000;
const LONG_TERM_DEBT = 415_700_000;
const OPERATING_CASH_FLOW = -144_900_000;
const EXTINGUISHMENT_GAIN = 548_700_000;
const CURRENT_RATIO = CURRENT_ASSETS / CURRENT_LIABILITIES;
const NET_MARGIN = NET_INCOME / REVENUE;
const PRICE = 6.86;
const DISPLAYED_EPS = 68.26;

function fact(overrides: Partial<SecFact>): SecFact {
  return {
    cik: "0001655210",
    ticker: "BYND",
    companyName: "Beyond Meat",
    taxonomy: "us-gaap",
    concept: "Revenues",
    value: 0,
    unit: "USD",
    currency: "USD",
    start: "2025-01-01",
    end: "2025-12-31",
    filed: "2026-03-01",
    accession: "0001655210-26-000010",
    form: "10-K",
    fiscalYear: 2025,
    fiscalPeriod: "FY",
    ...overrides,
  };
}

function byndFacts(): SecFact[] {
  return [
    fact({ concept: "Revenues", value: REVENUE }),
    fact({ concept: "Revenues", value: 326_500_000, start: "2024-01-01", end: "2024-12-31", filed: "2025-03-01", accession: "0001655210-25-000010", fiscalYear: 2024 }),
    fact({ concept: "NetIncomeLoss", value: NET_INCOME }),
    fact({ concept: "OperatingIncomeLoss", value: OPERATING_INCOME }),
    fact({ concept: "AssetsCurrent", value: CURRENT_ASSETS, start: null }),
    fact({ concept: "LiabilitiesCurrent", value: CURRENT_LIABILITIES, start: null }),
    fact({ concept: "LongTermDebt", value: LONG_TERM_DEBT, start: null }),
    fact({ concept: "StockholdersEquity", value: -120_000_000, start: null }),
    fact({ concept: "CashAndCashEquivalentsAtCarryingValue", value: 80_000_000, start: null }),
    fact({ concept: "InventoryNet", value: 90_000_000, start: null }),
    fact({ concept: "NetCashProvidedByUsedInOperatingActivities", value: OPERATING_CASH_FLOW }),
    fact({ concept: "GainsLossesOnRestructuringOfDebt", value: EXTINGUISHMENT_GAIN }),
    fact({ concept: "InterestExpense", value: 40_000_000 }),
  ];
}

function scoreInput(overrides: Partial<ScoreInput> = {}): ScoreInput {
  return {
    price: 20,
    pe: 18,
    revenueGrowth: 0.08,
    netMargin: 0.18,
    currentRatio: 1.6,
    debtToEquity: 0.4,
    yearLow: 10,
    yearHigh: 30,
    history: [],
    revenue: 1_000,
    operatingIncome: 180,
    eps: 1.2,
    shareholdersEquity: 500,
    operatingCashFlow: 160,
    ...overrides,
  };
}

describe("X5.33 BYND split, earnings quality, and financial health", () => {
  it("keeps the displayed P/E as price divided by stored trailing EPS", () => {
    assert.equal(PRICE / DISPLAYED_EPS, 0.10049809551714034);
    assert.equal((PRICE / DISPLAYED_EPS).toFixed(1), "0.1");
  });

  it("normalizes a volatile reverse-split history once and leaves statement totals unchanged", () => {
    const raw: RawBar[] = [
      { date: "2026-08-10", open: 0.52, high: 0.53, low: 0.5, close: 0.52, volume: 1 },
      { date: "2026-08-11", open: 12.5, high: 12.7, low: 12.2, close: 12.528, volume: 1 },
      { date: "2026-08-14", open: 13.2, high: 13.6, low: 13.1, close: 13.47, volume: 1 },
    ];
    const decisions = planAdjustments(raw, [{ symbol: "BYND", date: "2026-08-14", factor: 1 / 30 }]);
    assert.equal(decisions[0]?.action, "apply");
    const normalized = normalizeBars(raw, decisions);
    assert.equal(normalized[0]?.rawClose, 0.52);
    assert.ok(Math.abs((normalized[0]?.close ?? 0) - 15.6) < 1e-9);
    assert.equal(normalized[2]?.close, 13.47);
    const metrics = calculateMetrics(byndFacts(), "general");
    assert.equal(metrics.find((row) => row.metric === "annual_revenue")?.accepted, REVENUE);
    assert.equal(metrics.find((row) => row.metric === "net_income")?.accepted, NET_INCOME);
    assert.equal(metrics.find((row) => row.metric === "operating_income")?.accepted, OPERATING_INCOME);
    assert.equal(metrics.find((row) => row.metric === "total_debt")?.accepted, LONG_TERM_DEBT);
  });

  it("identifies the restructuring gain and keeps reported profitability from producing excellent Quality", () => {
    const metrics = calculateMetrics(byndFacts(), "general");
    const netMargin = metrics.find((row) => row.metric === "net_margin");
    const operatingMargin = metrics.find((row) => row.metric === "operating_margin");
    const exceptional = metrics.find((row) => row.metric === "exceptional_gain_loss");
    const cashFlow = metrics.find((row) => row.metric === "operating_cash_flow");
    assert.equal(netMargin?.accepted, NET_MARGIN);
    assert.ok((operatingMargin?.accepted ?? 0) < 0);
    assert.equal(exceptional?.accepted, EXTINGUISHMENT_GAIN);
    assert.equal(exceptional?.accession, "0001655210-26-000010");
    assert.equal(cashFlow?.accepted, OPERATING_CASH_FLOW);
    assert.equal(metrics.find((row) => row.metric === "current_ratio")?.accepted, CURRENT_RATIO);
    assert.equal(metrics.find((row) => row.metric === "cash")?.accepted, 80_000_000);
    assert.equal(metrics.find((row) => row.metric === "inventory")?.accepted, 90_000_000);

    const scored = scoreSnapshot(
      scoreInput({
        price: PRICE,
        pe: PRICE / DISPLAYED_EPS,
        revenueGrowth: -0.156,
        netMargin: NET_MARGIN,
        currentRatio: CURRENT_RATIO,
        debtToEquity: null,
        revenue: REVENUE,
        operatingIncome: OPERATING_INCOME,
        eps: DISPLAYED_EPS,
        shareholdersEquity: -120_000_000,
        operatingCashFlow: OPERATING_CASH_FLOW,
        cash: 80_000_000,
        currentLiabilities: CURRENT_LIABILITIES,
        currentAssets: CURRENT_ASSETS,
        inventory: 90_000_000,
        totalDebt: LONG_TERM_DEBT,
        interestExpense: 40_000_000,
        exceptionalGainLoss: EXTINGUISHMENT_GAIN,
        yearLow: 0.5,
        yearHigh: 15.471,
      }),
    );
    const quality = scored.pillars.find((pillar) => pillar.label === "Quality");
    const health = scored.pillars.find((pillar) => pillar.label === "Financial Health");
    const value = scored.pillars.find((pillar) => pillar.label === "Value");
    assert.equal(quality?.score, 0);
    assert.match(quality?.note ?? "", /operating margin/i);
    assert.match(quality?.note ?? "", /Reported net margin/);
    assert.equal(value?.score, null);
    assert.ok(health?.score != null && health.score < 100);
    assert.ok((health?.score ?? 100) <= 40);
    assert.match(health?.note ?? "", /negative operating cash flow/);
    assert.match(health?.note ?? "", /negative shareholders' equity/);
  });

  it("does not let a high current ratio alone produce a perfect Financial Health score", () => {
    const beforeStyle = scoreSnapshot(
      scoreInput({
        currentRatio: CURRENT_RATIO,
        debtToEquity: null,
        shareholdersEquity: null,
        operatingCashFlow: null,
        cash: null,
        totalDebt: null,
      }),
    );
    const health = beforeStyle.pillars.find((pillar) => pillar.label === "Financial Health");
    assert.equal(health?.score, null);
    assert.match(health?.note ?? "", /liquidity measure and a leverage measure/);
  });

  it("does not unfairly penalize an ordinary profitable company", () => {
    const scored = scoreSnapshot(scoreInput());
    assert.equal(scored.pillars.find((pillar) => pillar.label === "Quality")?.score, 60);
    assert.equal(scored.pillars.find((pillar) => pillar.label === "Financial Health")?.score, 80);
    assert.equal(scored.pillars.find((pillar) => pillar.label === "Value")?.score, 84);
  });

  it("omits bank, insurer, and REIT financial-health scoring", () => {
    for (const industry of ["Banks", "Insurance", "REIT"]) {
      const scored = scoreSnapshot(scoreInput({ industry, currentRatio: 4.56, debtToEquity: null }));
      assert.equal(scored.pillars.find((pillar) => pillar.label === "Financial Health")?.omitted, true);
      assert.equal(scored.pillars.find((pillar) => pillar.label === "Financial Health")?.score, null);
    }
  });

  it("rejects mixed-basis trailing EPS after a reverse split and accepts restated post-split quarters", () => {
    const quarters = [
      ["2025-01-01", "2025-03-31", "10-Q", "Q1"],
      ["2025-04-01", "2025-06-30", "10-Q", "Q2"],
      ["2025-07-01", "2025-09-30", "10-Q", "Q3"],
      ["2025-10-01", "2025-12-31", "10-K", "FY"],
    ].map(([start, end, form, fiscalPeriod], index) =>
      fact({
        concept: "EarningsPerShareDiluted",
        unit: "USD/shares",
        currency: "USD",
        value: 1 + index,
        start,
        end,
        form,
        fiscalPeriod,
        filed: "2026-02-01",
      }),
    );
    const mixed = calculateMetrics(
      [
        ...byndFacts(),
        ...quarters,
        fact({ concept: "CommonStockSharesOutstanding", value: 90_000_000, start: null, end: "2025-12-31", filed: "2026-03-01" }),
        fact({ concept: "CommonStockSharesOutstanding", value: 3_000_000, start: null, end: "2026-09-30", filed: "2026-11-01", form: "10-K", fiscalPeriod: "FY" }),
      ],
      "general",
    ).find((row) => row.metric === "ttm_diluted_eps");
    assert.equal(mixed?.accepted, null);
    assert.match(mixed?.reason ?? "", /not rescaled/);

    const restated = calculateMetrics(
      [
        ...byndFacts(),
        ...quarters.map((quarter) => ({ ...quarter, filed: "2026-11-05", value: quarter.value * 30 })),
        fact({ concept: "CommonStockSharesOutstanding", value: 90_000_000, start: null, end: "2025-12-31", filed: "2026-03-01" }),
        fact({ concept: "CommonStockSharesOutstanding", value: 3_000_000, start: null, end: "2026-09-30", filed: "2026-11-01", form: "10-K", fiscalPeriod: "FY" }),
      ],
      "general",
    ).find((row) => row.metric === "ttm_diluted_eps");
    assert.equal(restated?.accepted, 300);
  });

  it("rejects a quarterly share restatement when trailing EPS filings predate that restatement", () => {
    const quarters = [
      ["2025-01-01", "2025-03-31", "10-Q", "Q1", -0.06],
      ["2025-04-01", "2025-06-30", "10-Q", "Q2", -0.06],
      ["2025-07-01", "2025-09-30", "10-Q", "Q3", -4.32],
      ["2025-10-01", "2025-12-31", "10-K", "FY", 72.7],
    ].map(([start, end, form, fiscalPeriod, value]) =>
      fact({
        concept: "EarningsPerShareDiluted",
        unit: "USD/shares",
        currency: "USD",
        value: Number(value),
        start: String(start),
        end: String(end),
        form: String(form),
        fiscalPeriod: String(fiscalPeriod),
        filed: form === "10-Q" && end === "2025-09-30" ? "2026-11-10" : "2026-08-06",
      }),
    );
    const mixed = calculateMetrics(
      [
        ...byndFacts(),
        ...quarters,
        fact({ concept: "CommonStockSharesOutstanding", value: 453_688_312, start: null, end: "2025-12-31", filed: "2026-04-09" }),
        fact({
          concept: "CommonStockSharesOutstanding",
          value: 15_122_944,
          start: null,
          end: "2025-12-31",
          filed: "2026-11-10",
          form: "10-Q",
          fiscalPeriod: "Q3",
        }),
        fact({
          concept: "CommonStockSharesOutstanding",
          value: 18_299_685,
          start: null,
          end: "2026-09-26",
          filed: "2026-11-10",
          form: "10-Q",
          fiscalPeriod: "Q3",
        }),
      ],
      "general",
    );
    const eps = mixed.find((row) => row.metric === "ttm_diluted_eps");
    const shares = mixed.find((row) => row.metric === "shares_outstanding");
    assert.equal(eps?.accepted, null);
    assert.ok(Math.abs((eps?.reported ?? 0) - 68.26) < 1e-9);
    assert.match(eps?.reason ?? "", /not rescaled/);
    assert.equal(shares?.accepted, 18_299_685);
  });

  it("does not treat a non-material restructuring gain as a reason to replace ordinary earnings", () => {
    const scored = scoreSnapshot(
      scoreInput({
        netMargin: 0.18,
        operatingIncome: 180,
        revenue: 1_000,
        exceptionalGainLoss: 40,
      }),
    );
    assert.equal(scored.pillars.find((pillar) => pillar.label === "Quality")?.score, 60);
    assert.match(scored.pillars.find((pillar) => pillar.label === "Quality")?.note ?? "", /net profit margin/i);
  });

  it("uses operating profitability when a material restructuring gain is present", () => {
    const scored = scoreSnapshot(
      scoreInput({
        netMargin: 0.4,
        operatingIncome: 120,
        revenue: 1_000,
        exceptionalGainLoss: 250,
      }),
    );
    const quality = scored.pillars.find((pillar) => pillar.label === "Quality");
    assert.equal(quality?.score, 52);
    assert.match(quality?.note ?? "", /Reported net margin/);
    assert.match(quality?.note ?? "", /operating margin/i);
  });

  it("does not use a stale current ratio or an older cash balance as current", () => {
    const metrics = calculateMetrics(
      [
        fact({ concept: "Revenues", value: REVENUE }),
        fact({ concept: "AssetsCurrent", value: 10, start: null, end: "2011-09-30", filed: "2011-11-15" }),
        fact({ concept: "LiabilitiesCurrent", value: 5, start: null, end: "2011-09-30", filed: "2011-11-15" }),
        fact({ concept: "StockholdersEquity", value: 50, start: null, end: "2025-12-31" }),
        fact({ concept: "CashAndCashEquivalentsAtCarryingValue", value: 8, start: null, end: "2021-09-30", filed: "2021-11-19" }),
      ],
      "general",
    );
    assert.equal(metrics.find((row) => row.metric === "annual_revenue")?.end, "2025-12-31");
    assert.equal(metrics.find((row) => row.metric === "current_ratio")?.accepted, null);
    assert.equal(metrics.find((row) => row.metric === "cash")?.accepted, null);
  });

  it("selects a current utility or broker revenue tag instead of a stale Revenues fact", () => {
    const utility = calculateMetrics(
      [
        fact({ concept: "Revenues", value: 12, start: "2017-01-01", end: "2017-12-31", filed: "2018-02-16" }),
        fact({ concept: "RegulatedAndUnregulatedOperatingRevenue", value: 15, start: "2025-01-01", end: "2025-12-31" }),
        fact({ concept: "StockholdersEquity", value: 9, start: null, end: "2025-12-31" }),
      ],
      "general",
    ).find((row) => row.metric === "annual_revenue");
    const broker = calculateMetrics(
      [
        fact({ concept: "Revenues", value: 30, start: "2014-01-01", end: "2014-12-31", filed: "2015-03-02" }),
        fact({ concept: "RevenuesNetOfInterestExpense", value: 70, start: "2025-01-01", end: "2025-12-31" }),
      ],
      "general",
    ).find((row) => row.metric === "annual_revenue");
    assert.equal(utility?.accepted, 15);
    assert.equal(utility?.end, "2025-12-31");
    assert.equal(broker?.accepted, 70);
    assert.equal(broker?.end, "2025-12-31");
  });

  it("ignores a one-period share-count outlier when judging trailing EPS", () => {
    const quarters = [
      ["2025-10-01", "2025-12-31", 0.56],
      ["2026-01-01", "2026-03-31", 1.23],
      ["2026-04-01", "2026-06-30", 0.8],
      ["2026-07-01", "2026-09-30", 0.87],
    ].map(([start, end, value]) =>
      fact({
        concept: "EarningsPerShareDiluted",
        unit: "USD/shares",
        currency: "USD",
        value: Number(value),
        start: String(start),
        end: String(end),
        form: "10-Q",
        fiscalPeriod: "Q1",
        filed: "2026-10-21",
      }),
    );
    const eps = calculateMetrics(
      [
        fact({ concept: "Revenues", value: 100 }),
        ...quarters,
        fact({ concept: "CommonStockSharesOutstanding", value: 4_200_000_000, start: null, end: "2026-09-30", filed: "2026-10-21", form: "10-Q", fiscalPeriod: "Q3" }),
        fact({ concept: "CommonStockSharesOutstanding", value: 4_220_000_000, start: null, end: "2025-12-31", filed: "2026-10-21", form: "10-Q", fiscalPeriod: "Q3" }),
        fact({ concept: "CommonStockSharesOutstanding", value: 423_000_000, start: null, end: "2025-09-30", filed: "2025-10-22", form: "10-Q", fiscalPeriod: "Q3" }),
        fact({ concept: "CommonStockSharesOutstanding", value: 4_240_000_000, start: null, end: "2025-06-30", filed: "2025-07-18", form: "10-Q", fiscalPeriod: "Q2" }),
      ],
      "general",
    ).find((row) => row.metric === "ttm_diluted_eps");
    assert.equal(eps?.accepted, 3.46);
  });

  it("does not fall back to an older valid metric when the latest period is unavailable", () => {
    const row = latestPeriodMetric(
      [
        { concept: "metric:cash", period_end: "2025-12-31", value: null, validation_status: "unsupported" },
        { concept: "metric:cash", period_end: "2021-09-30", value: 8, validation_status: "valid" },
      ],
      "cash",
    );
    assert.equal(row, null);
    assert.equal(metricAlignedToStatement("2011-09-30", "2026-09-30", "not-stale"), false);
    assert.equal(metricAlignedToStatement("2025-12-31", "2024-12-31", "not-stale"), true);
  });
});
