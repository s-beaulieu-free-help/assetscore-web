import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  C2_FORBIDDEN_MARKET_ROLES,
  C2_REQUIRED_MARKET_TABLES,
  assertAuthorizedC2MarketDatabaseUrl,
  assertAuthorizedC2MarketReadRole,
  buildLocalMarketCoverage,
  diagnoseC2PriceSessionCoverage,
  diagnoseC2SectorMetrics,
  momentumInputsRunnable,
  publicationNeverCarriesLegacyScore,
  scoreWithValidatedMarketInputs,
  validateLatestPriceInput,
  validateNormalizedBars,
} from "./c2-market-data";
import { assembleCanonicalPublication } from "./ranking-publication";

const ROOT = process.cwd();

function yearBars() {
  const bars = [];
  for (let day = 0; day < 260; day += 1) {
    const date = new Date(Date.UTC(2026, 0, 2 + day));
    bars.push({
      trading_date: date.toISOString().slice(0, 10),
      high: 20 + (day % 5),
      low: 10 + (day % 3),
      close: 15 + (day % 4),
    });
  }
  return bars;
}

describe("C2 local market-data access", { concurrency: false }, () => {
  it("keeps ranking and stock-page scoring on the shared Methodology 5 path", () => {
    const ranking = readFileSync(path.join(ROOT, "scripts", "publish-top-rated.ts"), "utf8");
    const stock = readFileSync(path.join(ROOT, "src", "lib", "validated-snapshot.ts"), "utf8");
    const market = readFileSync(path.join(ROOT, "src", "lib", "c2-market-data.ts"), "utf8");
    assert.match(ranking, /scoreCanonicalStoredData/);
    assert.match(stock, /scoreCanonicalStoredData/);
    assert.match(ranking, /coverageGates: true/);
    assert.match(stock, /coverageGates: true/);
    assert.match(ranking, /latest_prices/);
    assert.match(stock, /normalized_price_bars/);
    assert.doesNotMatch(market, /SUPABASE_SERVICE_ROLE_KEY|createSupabaseAdmin/);
    assert.doesNotMatch(market, /from\("latest_prices"\)|from\("normalized_price_bars"\)/);
    assert.match(market, /canonical_scoring_read/);
  });

  it("refuses elevated and evidence-only roles for market-data reads", () => {
    for (const role of C2_FORBIDDEN_MARKET_ROLES) {
      assert.throws(() => assertAuthorizedC2MarketReadRole(role), /cannot use/);
    }
    assert.throws(
      () => assertAuthorizedC2MarketDatabaseUrl("postgresql://canonical_scoring_read.example@localhost:5432/postgres"),
      /canonical_scoring_read/,
    );
    assert.throws(
      () => assertAuthorizedC2MarketDatabaseUrl("postgresql://service_role@localhost:5432/postgres"),
      /service_role/,
    );
    assert.equal(assertAuthorizedC2MarketReadRole("market_data_scoring_read"), "market_data_scoring_read");
    assert.throws(() => assertAuthorizedC2MarketReadRole("market_scoring_read"), /market_data_scoring_read/);
    assert.deepEqual([...C2_REQUIRED_MARKET_TABLES], [
      "latest_prices",
      "normalized_price_bars",
      "corporate_actions",
      "normalization_decisions",
    ]);
  });

  it("fails closed when price or bars are missing and does not invent Momentum", () => {
    assert.equal(validateLatestPriceInput({
      ticker: "ORCL",
      close: null,
      tradingDate: null,
      retrievedAt: null,
      validationStatus: "valid",
      source: "missing",
    }).accepted, false);
    assert.equal(validateNormalizedBars([]).length, 0);
    assert.equal(momentumInputsRunnable("ORCL", 100, []), false);
    const missing = scoreWithValidatedMarketInputs({ ticker: "ORCL", price: 100, bars: [] });
    assert.equal(missing.scored.score, null);
    assert.equal(missing.scored.missingPillars.includes("Momentum"), true);
    const blocked = scoreWithValidatedMarketInputs({ ticker: "ORCL", price: null, bars: yearBars() });
    assert.equal(blocked.failClosedReason, "latest-price-invalid");
    assert.equal(blocked.scored.score, null);
  });

  it("runs Momentum only from validated bars and never carries a legacy score forward", () => {
    const bars = yearBars();
    assert.equal(momentumInputsRunnable("ORCL", 16, bars), true);
    assert.equal(momentumInputsRunnable("ORCL", 16, bars, {
      decisions: [{ published_date: "2026-06-01", action: "ambiguous" }],
    }), false);
    const scored = scoreWithValidatedMarketInputs({
      ticker: "ORCL",
      price: 16,
      bars,
      financials: {
        pe: 16,
        revenueGrowth: 0.1,
        netMargin: 0.2,
        currentRatio: 1.5,
        debtToEquity: 0.4,
        revenue: 100,
        operatingIncome: 20,
        shareholdersEquity: 50,
        operatingCashFlow: 18,
        cash: 10,
        currentLiabilities: 20,
        currentAssets: 40,
        inventory: 5,
        totalDebt: 15,
        interestExpense: 1,
        statementDate: "2025-12-31",
      },
    });
    assert.equal(scored.scored.methodologyVersion, "5");
    assert.equal(scored.scored.missingPillars.includes("Momentum"), false);
    const published = publicationNeverCarriesLegacyScore(88, {
      symbol: "TEST",
      name: "Test",
      score: null,
      band: null,
      indexes: ["sp500"],
      price: 16,
      marketCap: null,
      pe: null,
      annualPe: null,
      revenueGrowth: null,
      netMargin: null,
      currentRatio: null,
      debtToEquity: null,
      value: 50,
      growth: 50,
      quality: 50,
      health: 50,
      momentum: null,
      sector: null,
      industry: null,
      industryGroup: "general",
      methodologyVersion: "5",
      scoreStatus: "unavailable",
    });
    assert.equal(published?.score, null);
    assert.equal(published?.scoreStatus, "unavailable");
    const ranking = assembleCanonicalPublication({
      members: [{ symbol: "TEST", name: "Test", indexes: ["sp500"] }],
      previous: new Map(),
      current: new Map(),
    });
    assert.equal(ranking[0]?.score, null);
  });

  it("reports sector-metric limitations without treating optional general-company ratios as sector failures", () => {
    const bank = diagnoseC2SectorMetrics({
      industryGroup: "bank",
      scoringReason: "sector-metrics-unavailable",
      currentRatio: 1.2,
      debtToEquity: 0.4,
    });
    assert.equal(bank.nonGeneralIndustryGroup, true);
    assert.equal(bank.methodology5SectorMetricsUnavailable, true);
    assert.equal(bank.reportingClass, "sector-metrics-unavailable");

    const rejectedBank = diagnoseC2SectorMetrics({
      industryGroup: "bank",
      scoringReason: "required metrics were not reconciled",
      currentRatio: null,
      debtToEquity: null,
    });
    assert.equal(rejectedBank.nonGeneralIndustryGroup, true);
    assert.equal(rejectedBank.methodology5SectorMetricsUnavailable, false);
    assert.equal(rejectedBank.reportingClass, "none");

    const generalComplete = diagnoseC2SectorMetrics({
      industryGroup: "general",
      scoringReason: null,
      currentRatio: null,
      debtToEquity: null,
    });
    assert.equal(generalComplete.nonGeneralIndustryGroup, false);
    assert.equal(generalComplete.methodology5SectorMetricsUnavailable, false);
    assert.equal(generalComplete.optionalGeneralHealthMetricMissing, true);
    assert.equal(generalComplete.reportingClass, "optional-general-health-metric-missing");

    const generalSafe = diagnoseC2SectorMetrics({
      sector: "Technology",
      industry: "Software",
      scoringReason: null,
      currentRatio: 1.5,
      debtToEquity: 0.3,
    });
    assert.equal(generalSafe.reportingClass, "none");
    assert.equal(diagnoseC2PriceSessionCoverage("2026-12-31", "2026-12-31"), "covers-last-session");
    assert.equal(diagnoseC2PriceSessionCoverage("2026-12-30", "2026-12-31"), "before-last-session");
    assert.equal(diagnoseC2PriceSessionCoverage(null, "2026-12-31"), "missing");
  });

  it("measures local 518-ticker market coverage without production or Marketstack queries", () => {
    const report = buildLocalMarketCoverage({ now: new Date("2027-01-01T12:00:00.000Z") });
    assert.equal(report.universeCount, 518);
    assert.equal(report.publishedPricesAvailable, 518);
    assert.equal(report.productionQueriesExecuted, false);
    assert.equal(report.marketstackQueriesExecuted, false);
    assert.equal(report.coverageReportIsMetadataOnly, true);
    assert.equal(report.localNormalizedBarsAvailable, 0);
    assert.equal(report.momentumRunnable, 0);
    assert.equal(report.tickers.every((row) => row.localNormalizedBarCount === 0), true);
    assert.equal(report.tickers.every((row) => row.failClosedReason === "normalized-price-bars-missing"), true);
  });
});
