import assert from "node:assert/strict";
import test from "node:test";
import { discreteQuarters, type SecFact } from "./facts";
import { calculateMetrics, growthPillar, healthPillar, qualityPillar, valuePillar } from "./metrics";

function fact(overrides: Partial<SecFact>): SecFact {
  return {
    cik: "0000000001",
    ticker: "TEST",
    companyName: "Test",
    taxonomy: "us-gaap",
    concept: "Revenues",
    value: 0,
    unit: "USD",
    currency: "USD",
    start: null,
    end: "2025-12-31",
    filed: "2026-02-01",
    accession: "0001-26-000001",
    form: "10-K",
    fiscalYear: 2025,
    fiscalPeriod: "FY",
    ...overrides,
  };
}

test("fourth quarter is annual minus the nine-month fact and is not double counted", () => {
  const facts = [
    fact({ start: "2025-01-01", end: "2025-12-31", value: 100, fiscalPeriod: "FY" }),
    fact({ start: "2025-01-01", end: "2025-09-30", value: 70, form: "10-Q", fiscalPeriod: "Q3", filed: "2025-11-01" }),
    fact({ start: "2025-07-01", end: "2025-09-30", value: 30, form: "10-Q", fiscalPeriod: "Q3", filed: "2025-11-01" }),
  ];
  const quarters = discreteQuarters(facts);
  const fourth = quarters.find((quarter) => quarter.fact.end === "2025-12-31");
  const third = quarters.find((quarter) => quarter.fact.end === "2025-09-30");
  assert.equal(fourth?.method, "annual_minus_year_to_date");
  assert.equal(fourth?.fact.value, 30);
  assert.equal(third?.method, "reported_quarter");
  assert.equal(third?.fact.value, 30);
  assert.equal(quarters.filter((quarter) => quarter.fact.end === "2025-09-30").length, 1);
});

test("a later filing replaces a restated value without deleting the ability to see the change", () => {
  const facts = [
    fact({ start: "2025-01-01", end: "2025-03-31", value: 10, form: "10-Q", fiscalPeriod: "Q1", filed: "2025-05-01" }),
    fact({ start: "2025-01-01", end: "2025-03-31", value: 12, form: "10-Q/A", fiscalPeriod: "Q1", filed: "2025-06-01" }),
  ];
  const quarters = discreteQuarters(facts);
  assert.equal(quarters[0].fact.value, 12);
  assert.equal(quarters[0].restated, true);
});

test("total revenue wins over a partial tag for the same period, and a stale total does not block the current tag", () => {
  const current = fact({ concept: "RevenueFromContractWithCustomerExcludingAssessedTax", start: "2025-01-01", end: "2025-12-31", value: 50 });
  const stale = fact({ concept: "Revenues", start: "2018-01-01", end: "2018-12-31", value: 10, filed: "2019-02-01" });
  const sameYearTotal = fact({ concept: "Revenues", start: "2025-01-01", end: "2025-12-31", value: 80 });
  const currentOnly = calculateMetrics([current, stale], "general").find((metric) => metric.metric === "annual_revenue");
  const both = calculateMetrics([current, sameYearTotal], "general").find((metric) => metric.metric === "annual_revenue");
  assert.equal(currentOnly?.concept, "RevenueFromContractWithCustomerExcludingAssessedTax");
  assert.equal(currentOnly?.accepted, 50);
  assert.equal(both?.concept, "Revenues");
  assert.equal(both?.accepted, 80);
});

test("missing debt stays null and does not become zero", () => {
  const equity = fact({ concept: "StockholdersEquity", start: null, end: "2025-12-31", value: 40, fiscalPeriod: "FY" });
  const metrics = calculateMetrics([equity], "general");
  const debt = metrics.find((metric) => metric.metric === "debt_to_equity");
  assert.equal(debt?.accepted, null);
  assert.notEqual(debt?.accepted, 0);
});

test("pillar arithmetic matches the live formula", () => {
  assert.equal(growthPillar(0.1), 58);
  assert.equal(qualityPillar(0.2, 100, 25), 63);
  assert.equal(qualityPillar(0.2, 100, -5), 28);
  assert.equal(healthPillar(1, 0.5, 10), Math.round((60 + 79) / 2));
  assert.equal(valuePillar(10, 1), 97);
  assert.equal(valuePillar(10, -1), null);
});

test("a non-December year uses the fiscal end, not the calendar year", () => {
  const latest = fact({ start: "2024-06-01", end: "2025-05-31", value: 110, fiscalPeriod: "FY" });
  const prior = fact({ start: "2023-06-01", end: "2024-05-31", value: 100, fiscalPeriod: "FY", filed: "2024-07-01" });
  const growth = calculateMetrics([latest, prior], "general").find((metric) => metric.metric === "revenue_growth");
  assert.equal(growth?.end, "2025-05-31");
  assert.equal(growth?.accepted, 0.1);
});
