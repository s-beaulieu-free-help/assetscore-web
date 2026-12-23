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

test("a smaller contract-revenue line does not replace a larger current property total", () => {
  const property = fact({ concept: "RealEstateRevenueNet", start: "2025-01-01", end: "2025-12-31", value: 900896000, filed: "2026-02-12" });
  const propertyPrior = fact({ concept: "RealEstateRevenueNet", start: "2024-01-01", end: "2024-12-31", value: 876000000, filed: "2026-02-12" });
  const contract = fact({ concept: "RevenueFromContractWithCustomerExcludingAssessedTax", start: "2025-01-01", end: "2025-12-31", value: 12967000, filed: "2026-02-12" });
  const contractPrior = fact({ concept: "RevenueFromContractWithCustomerExcludingAssessedTax", start: "2024-01-01", end: "2024-12-31", value: 7000000, filed: "2026-02-12" });
  const revenue = calculateMetrics([property, propertyPrior, contract, contractPrior], "reit").find((metric) => metric.metric === "annual_revenue");
  assert.equal(revenue?.concept, "RealEstateRevenueNet");
  assert.equal(revenue?.accepted, 900896000);
});

test("a large decline from a stale revenues tag does not reject current contract revenue", () => {
  const stale = fact({ concept: "Revenues", start: "2022-01-01", end: "2022-12-31", value: 19263000000, filed: "2023-02-24", accession: "0001682852-23-000011" });
  const current = fact({ concept: "RevenueFromContractWithCustomerExcludingAssessedTax", start: "2025-01-01", end: "2025-12-31", value: 1944000000, filed: "2026-02-20", accession: "0001682852-26-000033" });
  const prior = fact({ concept: "RevenueFromContractWithCustomerExcludingAssessedTax", start: "2024-01-01", end: "2024-12-31", value: 3236000000, filed: "2026-02-20", accession: "0001682852-26-000033" });
  const metrics = calculateMetrics([stale, current, prior], "general");
  assert.equal(metrics.find((metric) => metric.metric === "annual_revenue")?.accepted, 1944000000);
  assert.equal(metrics.find((metric) => metric.metric === "annual_revenue")?.end, "2025-12-31");
  assert.equal(metrics.find((metric) => metric.metric === "revenue_growth")?.accepted, (1944000000 - 3236000000) / 3236000000);
});

test("a REIT with current lease income is not blocked by a small contract line and a stale property total", () => {
  const stale = fact({ concept: "RealEstateRevenueNet", start: "2017-01-01", end: "2017-12-31", value: 900896000, filed: "2018-02-16" });
  const contract = fact({ concept: "RevenueFromContractWithCustomerExcludingAssessedTax", start: "2025-01-01", end: "2025-12-31", value: 12967000, filed: "2026-02-12" });
  const lease = fact({ concept: "OperatingLeaseLeaseIncome", start: "2025-01-01", end: "2025-12-31", value: 1573544000, filed: "2026-02-12" });
  const leasePrior = fact({ concept: "OperatingLeaseLeaseIncome", start: "2024-01-01", end: "2024-12-31", value: 1543842000, filed: "2026-02-12" });
  const revenue = calculateMetrics([stale, contract, lease, leasePrior], "reit").find((metric) => metric.metric === "annual_revenue");
  assert.equal(revenue?.concept, "OperatingLeaseLeaseIncome");
  assert.equal(revenue?.accepted, 1573544000);
  assert.equal(revenue?.reliable, true);
});

test("a small current contract line is not used when the only property total is stale", () => {
  const property = fact({ concept: "RealEstateRevenueNet", start: "2017-01-01", end: "2017-12-31", value: 900896000, filed: "2018-02-16" });
  const contract = fact({ concept: "RevenueFromContractWithCustomerExcludingAssessedTax", start: "2025-01-01", end: "2025-12-31", value: 12967000, filed: "2026-02-12" });
  const prior = fact({ concept: "RevenueFromContractWithCustomerExcludingAssessedTax", start: "2024-01-01", end: "2024-12-31", value: 7137000, filed: "2026-02-12" });
  const revenue = calculateMetrics([property, contract, prior], "reit").find((metric) => metric.metric === "annual_revenue");
  assert.equal(revenue?.accepted, null);
});

test("a small current contract line does not replace a larger current revenue total", () => {
  const stale = fact({ concept: "Revenues", start: "2018-01-01", end: "2018-12-31", value: 984629000, filed: "2019-02-01" });
  const contract = fact({ concept: "RevenueFromContractWithCustomerExcludingAssessedTax", start: "2025-01-01", end: "2025-12-31", value: 20108000, filed: "2026-02-20" });
  const contractPrior = fact({ concept: "RevenueFromContractWithCustomerExcludingAssessedTax", start: "2024-01-01", end: "2024-12-31", value: 26868000, filed: "2026-02-20" });
  const currentTotal = fact({ concept: "RevenuesNetOfInterestExpense", start: "2025-01-01", end: "2025-12-31", value: 2046536000, filed: "2026-02-20" });
  const currentPrior = fact({ concept: "RevenuesNetOfInterestExpense", start: "2024-01-01", end: "2024-12-31", value: 1593731000, filed: "2026-02-20" });
  const metrics = calculateMetrics([stale, contract, contractPrior, currentTotal, currentPrior], "general");
  assert.equal(metrics.find((metric) => metric.metric === "annual_revenue")?.concept, "RevenuesNetOfInterestExpense");
  assert.equal(metrics.find((metric) => metric.metric === "annual_revenue")?.accepted, 2046536000);
  assert.equal(metrics.find((metric) => metric.metric === "revenue_growth")?.accepted, (2046536000 - 1593731000) / 1593731000);
});

test("a bank revenue total is unchanged when a smaller contract line and a stale revenues tag are also present", () => {
  const facts = [
    fact({ concept: "InterestIncomeExpenseNet", start: "2025-01-01", end: "2025-12-31", value: 7000000000 }),
    fact({ concept: "NoninterestIncome", start: "2025-01-01", end: "2025-12-31", value: 2690000000 }),
    fact({ concept: "InterestIncomeExpenseNet", start: "2024-01-01", end: "2024-12-31", value: 6800000000 }),
    fact({ concept: "NoninterestIncome", start: "2024-01-01", end: "2024-12-31", value: 2479000000 }),
    fact({ concept: "Revenues", start: "2023-01-01", end: "2023-12-31", value: 9643000000, filed: "2024-02-01" }),
    fact({ concept: "RevenueFromContractWithCustomerExcludingAssessedTax", start: "2025-01-01", end: "2025-12-31", value: 1657000000 }),
  ];
  const revenue = calculateMetrics(facts, "bank").find((metric) => metric.metric === "annual_revenue");
  assert.equal(revenue?.concept, "InterestIncomeExpenseNet+NoninterestIncome");
  assert.equal(revenue?.accepted, 9690000000);
});

test("a current contract-revenue total replaces a stale revenues tag", () => {
  const stale = fact({ concept: "Revenues", start: "2018-01-01", end: "2018-12-31", value: 10, filed: "2019-02-28" });
  const current = fact({ concept: "RevenueFromContractWithCustomerIncludingAssessedTax", start: "2025-01-01", end: "2025-12-31", value: 70, filed: "2026-03-02" });
  const prior = fact({ concept: "RevenueFromContractWithCustomerIncludingAssessedTax", start: "2024-01-01", end: "2024-12-31", value: 50, filed: "2026-03-02" });
  const metrics = calculateMetrics([stale, current, prior], "general");
  assert.equal(metrics.find((metric) => metric.metric === "annual_revenue")?.accepted, 70);
  assert.equal(metrics.find((metric) => metric.metric === "revenue_growth")?.accepted, 0.4);
});

test("annual growth stays in one currency and uses the comparative column in the latest filing", () => {
  const concept = "RevenueFromContractWithCustomerExcludingAssessedTax";
  const facts = [
    fact({ concept, unit: "CNY", currency: null, start: "2025-01-01", end: "2025-12-31", value: 431845713000, form: "20-F", filed: "2026-04-29" }),
    fact({ concept, unit: "CNY", currency: null, start: "2024-01-01", end: "2024-12-31", value: 393836097000, form: "20-F", filed: "2026-04-29" }),
    fact({ concept, unit: "USD", currency: "USD", start: "2025-01-01", end: "2025-12-31", value: 61753116000, form: "20-F", filed: "2026-04-29" }),
    fact({ concept, unit: "USD", currency: "USD", start: "2024-01-01", end: "2024-12-31", value: 53955324000, form: "20-F", filed: "2025-04-28" }),
  ];
  const growth = calculateMetrics(facts, "general").find((metric) => metric.metric === "revenue_growth");
  assert.equal(growth?.accepted, (431845713000 - 393836097000) / 393836097000);
  assert.equal(growth?.currency, null);
});

test("a debt carrying amount is used only when the long-term debt tag is absent", () => {
  const equity = fact({ concept: "StockholdersEquity", start: null, end: "2025-12-31", value: 13413100000 });
  const carrying = fact({ concept: "LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities", start: null, end: "2025-12-31", value: 15502000000 });
  const stale = fact({ concept: "LongTermDebt", start: null, end: "2017-12-31", value: 100, filed: "2018-02-21" });
  const ratio = calculateMetrics([equity, carrying, stale], "general").find((metric) => metric.metric === "debt_to_equity");
  assert.equal(ratio?.concept, "LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities");
  assert.equal(ratio?.accepted, 15502000000 / 13413100000);
});

test("a stale stockholders equity tag does not replace the current equity carrying amount", () => {
  const stale = fact({ concept: "StockholdersEquity", start: null, end: "2011-09-30", value: 26437000000, filed: "2011-11-18" });
  const current = fact({ concept: "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest", start: null, end: "2026-09-30", value: 36111000000, filed: "2026-11-05" });
  const staleCurrent = fact({ concept: "DebtCurrent", start: null, end: "2011-09-30", value: 1, filed: "2011-11-18" });
  const noncurrent = fact({ concept: "LongTermDebtNoncurrent", start: null, end: "2026-09-30", value: 19355000000, filed: "2026-11-05" });
  const currentDebt = fact({ concept: "LongTermDebtCurrent", start: null, end: "2026-09-30", value: 2716000000, filed: "2026-11-05" });
  const ratio = calculateMetrics([stale, current, staleCurrent, noncurrent, currentDebt], "general").find((metric) => metric.metric === "debt_to_equity");
  assert.equal(ratio?.end, "2026-09-30");
  assert.equal(ratio?.accepted, 22071000000 / 36111000000);
});

test("IFRS borrowings are divided by the current equity fact", () => {
  const equity = fact({ taxonomy: "ifrs-full", concept: "Equity", start: null, end: "2025-12-31", value: 11914000000, form: "40-F" });
  const borrowings = fact({ taxonomy: "ifrs-full", concept: "Borrowings", start: null, end: "2025-12-31", value: 2123000000, form: "40-F" });
  const ratio = calculateMetrics([equity, borrowings], "general").find((metric) => metric.metric === "debt_to_equity");
  assert.equal(ratio?.concept, "Borrowings");
  assert.equal(ratio?.accepted, 2123000000 / 11914000000);
});
