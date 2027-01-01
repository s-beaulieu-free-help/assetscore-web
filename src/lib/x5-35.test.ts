import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { calculateMetrics } from "../../shadow/sec/metrics";
import type { SecFact } from "../../shadow/sec/facts";
import { fieldEligibility } from "./data-eligibility";
import { IsolatedMarketStore } from "./isolated-market-store";
import { metricRowsFromFacts } from "./on-demand-sec";
import { buildOnDemandSnapshot } from "./on-demand-snapshot";
import { assembleCanonicalPublication } from "./ranking-publication";
import { scoreSnapshot, type ScoreInput } from "./score";
import { financialScoringInputs } from "./scoring-inputs";
import { scoreCanonicalStoredData } from "./canonical-stored-data";
import { buildValidatedSnapshot, type SecFactRow, type ValidatedStore } from "./validated-snapshot";
import { activateFilesystemEvidenceStoreForTests } from "./m5-test-evidence";

activateFilesystemEvidenceStoreForTests();
import {
  X535_ON_DEMAND_TICKERS,
  X535_SCORE_TICKERS,
  X535_UNSUPPORTED_TICKERS,
  assertX535WritesClosed,
} from "./x5-35-release";

const REVENUE = 1_944_000_000;
const PRIOR_REVENUE = 3_236_000_000;
const NET_INCOME = -2_822_000_000;
const OPERATING_INCOME = -3_074_000_000;
const DD_REVENUE = 6_849_000_000;
const DD_PRIOR = 6_719_000_000;
const DD_STALE_TOTAL = 20_397_000_000;
const GROWTH = (REVENUE - PRIOR_REVENUE) / PRIOR_REVENUE;
const NET_MARGIN = NET_INCOME / REVENUE;
const PRICE = 245.66;
const EPS = -7.1;

function fact(overrides: Partial<SecFact>): SecFact {
  return {
    cik: "0001682852",
    ticker: "MRNA",
    companyName: "Moderna",
    taxonomy: "us-gaap",
    concept: "RevenueFromContractWithCustomerExcludingAssessedTax",
    value: 0,
    unit: "USD",
    currency: "USD",
    start: "2025-01-01",
    end: "2025-12-31",
    filed: "2026-02-20",
    accession: "0001682852-26-000033",
    form: "10-K",
    fiscalYear: 2025,
    fiscalPeriod: "FY",
    ...overrides,
  };
}

function mrnaFacts(): SecFact[] {
  return [
    fact({ concept: "Revenues", start: "2022-01-01", end: "2022-12-31", value: 19_263_000_000, filed: "2023-02-24", accession: "0001682852-23-000011", fiscalYear: 2022 }),
    fact({ start: "2025-01-01", end: "2025-12-31", value: REVENUE }),
    fact({ start: "2024-01-01", end: "2024-12-31", value: PRIOR_REVENUE, fiscalYear: 2024 }),
    fact({ concept: "NetIncomeLoss", start: "2025-01-01", end: "2025-12-31", value: NET_INCOME }),
    fact({ concept: "OperatingIncomeLoss", start: "2025-01-01", end: "2025-12-31", value: OPERATING_INCOME }),
    fact({ concept: "NetCashProvidedByUsedInOperatingActivities", start: "2025-01-01", end: "2025-12-31", value: -1_873_000_000 }),
  ];
}

function scoreInput(overrides: Partial<ScoreInput> = {}): ScoreInput {
  return {
    price: PRICE,
    pe: null,
    revenueGrowth: GROWTH,
    netMargin: NET_MARGIN,
    currentRatio: 3.2934071464519374,
    debtToEquity: null,
    yearLow: 22.28,
    yearHigh: 59.55,
    history: [],
    sector: "Healthcare",
    industry: "Biotechnology",
    statementDate: "2025-12-31",
    revenue: REVENUE,
    operatingIncome: OPERATING_INCOME,
    eps: EPS,
    shareholdersEquity: 8_650_000_000,
    operatingCashFlow: -1_873_000_000,
    cash: 2_595_000_000,
    ...overrides,
  };
}

describe("X5.35 MRNA pillar correction", () => {
  it("keeps current contract revenue when a much larger revenues tag is stale", () => {
    const metrics = calculateMetrics(mrnaFacts(), "general");
    const revenue = metrics.find((metric) => metric.metric === "annual_revenue");
    const growth = metrics.find((metric) => metric.metric === "revenue_growth");
    const margin = metrics.find((metric) => metric.metric === "net_margin");
    const income = metrics.find((metric) => metric.metric === "net_income");
    const operating = metrics.find((metric) => metric.metric === "operating_income");
    assert.equal(revenue?.accepted, REVENUE);
    assert.equal(revenue?.end, "2025-12-31");
    assert.equal(revenue?.concept, "RevenueFromContractWithCustomerExcludingAssessedTax");
    assert.equal(growth?.accepted, GROWTH);
    assert.equal(income?.accepted, NET_INCOME);
    assert.equal(margin?.accepted, NET_MARGIN);
    assert.equal(operating?.accepted, OPERATING_INCOME);
    assert.ok((growth?.accepted ?? 0) < 0);
    assert.ok((margin?.accepted ?? 0) < 0);
  });

  it("scores negative revenue growth and a negative net margin, and leaves Value unavailable", () => {
    const scored = scoreSnapshot(scoreInput());
    const value = scored.pillars.find((pillar) => pillar.label === "Value");
    const growth = scored.pillars.find((pillar) => pillar.label === "Growth");
    const quality = scored.pillars.find((pillar) => pillar.label === "Quality");
    assert.equal(value?.score, null);
    assert.match(value?.note ?? "", /negative trailing earnings|price-to-earnings is not available/i);
    assert.equal(GROWTH, -0.3992583436341162);
    assert.equal(NET_MARGIN, -1.4516460905349795);
    assert.equal(growth?.score, 18);
    assert.equal(quality?.score, 0);
    assert.match(growth?.note ?? "", /Revenue growth is/);
    assert.match(quality?.note ?? "", /Annual net profit margin is/);
  });

  it("does not treat a negative margin as missing Quality evidence", () => {
    const scored = scoreSnapshot(scoreInput({ netMargin: -0.2, operatingIncome: -100, revenue: 1000 }));
    assert.equal(scored.pillars.find((pillar) => pillar.label === "Quality")?.score, 7);
  });

  it("still scores a profitable company and an unprofitable company with negative growth", () => {
    const apple = scoreSnapshot({
      price: 342.01,
      pe: 38.128205128205124,
      revenueGrowth: 0.1505979656911628,
      netMargin: 0.27603511864236874,
      currentRatio: 1.0231998352117235,
      debtToEquity: 0.6968677794331493,
      yearLow: 200,
      yearHigh: 350,
      history: [],
      sector: "Technology",
      industry: "Consumer Electronics",
      revenue: 400_000_000_000,
      operatingIncome: 120_000_000_000,
      eps: 8.97,
    });
    const beyond = scoreSnapshot({
      price: 6.86,
      pe: null,
      revenueGrowth: -0.156,
      netMargin: -0.4,
      currentRatio: 2,
      debtToEquity: 0.5,
      yearLow: 3,
      yearHigh: 8,
      history: [],
      sector: "Consumer Defensive",
      industry: "Packaged Foods",
      revenue: 275_500_000,
      operatingIncome: -333_600_000,
      eps: -1,
    });
    assert.equal(apple.pillars.find((pillar) => pillar.label === "Value")?.score != null, true);
    assert.equal(apple.pillars.find((pillar) => pillar.label === "Growth")?.score, 62);
    assert.equal(apple.pillars.find((pillar) => pillar.label === "Quality")?.score, 74);
    assert.equal(beyond.pillars.find((pillar) => pillar.label === "Value")?.score, null);
    assert.equal(beyond.pillars.find((pillar) => pillar.label === "Growth")?.score, Math.round(50 + -0.156 * 80));
    assert.equal(beyond.pillars.find((pillar) => pillar.label === "Quality")?.score, 0);
  });

  it("does not treat continuing-operations cash flow as total operating cash flow", () => {
    const metrics = calculateMetrics([
      fact({ ticker: "DD", cik: "0001666700", start: "2025-01-01", end: "2025-12-31", value: DD_REVENUE, filed: "2026-02-17", accession: "0001666700-26-000013" }),
      fact({ ticker: "DD", cik: "0001666700", concept: "NetCashProvidedByUsedInOperatingActivities", start: "2022-01-01", end: "2022-12-31", value: 588_000_000, filed: "2023-02-15", accession: "0001666700-23-000008", fiscalYear: 2022 }),
      fact({ ticker: "DD", cik: "0001666700", concept: "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations", start: "2025-01-01", end: "2025-12-31", value: 560_000_000, filed: "2026-02-17", accession: "0001666700-26-000013" }),
      fact({ ticker: "DD", cik: "0001666700", concept: "CashProvidedByUsedInOperatingActivitiesDiscontinuedOperations", start: "2025-01-01", end: "2025-12-31", value: 852_000_000, filed: "2026-02-17", accession: "0001666700-26-000013" }),
    ], "general");
    const cashFlow = metrics.find((metric) => metric.metric === "operating_cash_flow");
    assert.equal(cashFlow?.accepted, null);
    assert.equal(cashFlow?.end, null);
    assert.match(cashFlow?.reason ?? "", /no operating cash flow fact for the revenue period/);
  });

  it("keeps a current total operating cash-flow fact when the continuing-operations tag is also present", () => {
    const metrics = calculateMetrics([
      fact({ start: "2025-01-01", end: "2025-12-31", value: REVENUE }),
      fact({ concept: "NetCashProvidedByUsedInOperatingActivities", start: "2025-01-01", end: "2025-12-31", value: -1_873_000_000 }),
      fact({ concept: "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations", start: "2025-01-01", end: "2025-12-31", value: -1_800_000_000 }),
    ], "general");
    assert.equal(metrics.find((metric) => metric.metric === "operating_cash_flow")?.accepted, -1_873_000_000);
    assert.equal(metrics.find((metric) => metric.metric === "operating_cash_flow")?.concept, "NetCashProvidedByUsedInOperatingActivities");
  });

  it("recovers the same stale-total rejection for DuPont without treating the decline as missing", () => {
    const metrics = calculateMetrics([
      fact({ ticker: "DD", cik: "0001666700", concept: "Revenues", start: "2020-01-01", end: "2020-12-31", value: DD_STALE_TOTAL, filed: "2021-02-12", accession: "0001666700-21-000005", fiscalYear: 2020 }),
      fact({ ticker: "DD", cik: "0001666700", start: "2025-01-01", end: "2025-12-31", value: DD_REVENUE, filed: "2026-02-17", accession: "0001666700-26-000013" }),
      fact({ ticker: "DD", cik: "0001666700", start: "2024-01-01", end: "2024-12-31", value: DD_PRIOR, filed: "2026-02-17", accession: "0001666700-26-000013", fiscalYear: 2024 }),
      fact({ ticker: "DD", cik: "0001666700", concept: "NetIncomeLoss", start: "2025-01-01", end: "2025-12-31", value: -779_000_000, filed: "2026-02-17", accession: "0001666700-26-000013" }),
    ], "general");
    assert.equal(metrics.find((metric) => metric.metric === "annual_revenue")?.accepted, DD_REVENUE);
    assert.equal(metrics.find((metric) => metric.metric === "revenue_growth")?.accepted, (DD_REVENUE - DD_PRIOR) / DD_PRIOR);
    assert.equal(metrics.find((metric) => metric.metric === "net_margin")?.accepted, -779_000_000 / DD_REVENUE);
  });

  it("opens Growth and Quality eligibility for the recovered revenue mapping", () => {
    assert.equal(fieldEligibility("AAPL", "revenue_growth"), "SAFE");
    assert.equal(fieldEligibility("AAPL", "net_margin"), "SAFE");
    assert.equal(fieldEligibility("MRNA", "revenue_growth"), "SAFE");
    assert.equal(fieldEligibility("MRNA", "net_margin"), "SAFE");
    assert.equal(fieldEligibility("DD", "revenue_growth"), "SAFE");
    assert.equal(fieldEligibility("DD", "net_margin"), "SAFE");
    assert.equal(fieldEligibility("CPT", "revenue_growth"), "SAFE");
    assert.equal(fieldEligibility("CPT", "net_margin"), "SAFE");
    assert.equal(fieldEligibility("GS", "revenue_growth"), "SAFE");
    assert.equal(fieldEligibility("GS", "net_margin"), "SAFE");
    assert.equal(fieldEligibility("VMRK", "revenue_growth"), "SAFE");
    assert.equal(fieldEligibility("VMRK", "net_margin"), "SAFE");
    assert.equal(fieldEligibility("APA", "revenue_growth"), "UNAVAILABLE");
    assert.equal(fieldEligibility("SYF", "revenue_growth"), "UNAVAILABLE");
  });

  it("recovers Camden lease income when a small contract line and a stale property total are both present", () => {
    const metrics = calculateMetrics([
      fact({ ticker: "CPT", cik: "0000906345", concept: "RealEstateRevenueNet", start: "2017-01-01", end: "2017-12-31", value: 900_896_000, filed: "2018-02-16", accession: "0000906345-18-000007", fiscalYear: 2017 }),
      fact({ ticker: "CPT", cik: "0000906345", start: "2025-01-01", end: "2025-12-31", value: 12_967_000, filed: "2026-02-12", accession: "0001628280-26-007697" }),
      fact({ ticker: "CPT", cik: "0000906345", concept: "OperatingLeaseLeaseIncome", start: "2025-01-01", end: "2025-12-31", value: 1_573_544_000, filed: "2026-02-12", accession: "0001628280-26-007697" }),
      fact({ ticker: "CPT", cik: "0000906345", concept: "OperatingLeaseLeaseIncome", start: "2024-01-01", end: "2024-12-31", value: 1_543_842_000, filed: "2026-02-12", accession: "0001628280-26-007697", fiscalYear: 2024 }),
      fact({ ticker: "CPT", cik: "0000906345", concept: "NetIncomeLoss", start: "2025-01-01", end: "2025-12-31", value: 384_462_000, filed: "2026-02-12", accession: "0001628280-26-007697" }),
    ], "reit");
    assert.equal(metrics.find((metric) => metric.metric === "annual_revenue")?.concept, "OperatingLeaseLeaseIncome");
    assert.equal(metrics.find((metric) => metric.metric === "annual_revenue")?.accepted, 1_573_544_000);
    assert.equal(metrics.find((metric) => metric.metric === "revenue_growth")?.accepted, (1_573_544_000 - 1_543_842_000) / 1_543_842_000);
    assert.equal(metrics.find((metric) => metric.metric === "net_margin")?.accepted, 384_462_000 / 1_573_544_000);
    const scored = scoreSnapshot({
      price: 97.73,
      pe: 9.108108108108109,
      revenueGrowth: (1_573_544_000 - 1_543_842_000) / 1_543_842_000,
      netMargin: 384_462_000 / 1_573_544_000,
      currentRatio: null,
      debtToEquity: 0.8941614749079833,
      yearLow: 90,
      yearHigh: 110,
      history: [],
      sector: "Real Estate",
      industry: "REIT - Residential",
      revenue: 1_573_544_000,
      operatingIncome: null,
      eps: 10.73,
    });
    assert.equal(scored.pillars.find((pillar) => pillar.label === "Growth")?.score, 52);
    assert.equal(scored.pillars.find((pillar) => pillar.label === "Value")?.omitted, true);
    assert.equal(scored.pillars.find((pillar) => pillar.label === "Quality")?.omitted, true);
  });

  it("changes DuPont Health when stale operating cash flow is omitted rather than reused", () => {
    const shared = {
      price: 150.38,
      pe: null,
      revenueGrowth: (DD_REVENUE - DD_PRIOR) / DD_PRIOR,
      netMargin: -779_000_000 / DD_REVENUE,
      currentRatio: 2.418655097613883,
      debtToEquity: null,
      yearLow: 120,
      yearHigh: 160,
      history: [],
      sector: "Basic Materials",
      industry: "Chemicals",
      revenue: DD_REVENUE,
      cash: 715_000_000,
      currentLiabilities: 2_305_000_000,
      currentAssets: 5_575_000_000,
      inventory: 1_172_000_000,
    };
    const stale = scoreSnapshot({ ...shared, operatingCashFlow: 588_000_000 });
    const omitted = scoreSnapshot({ ...shared, operatingCashFlow: null });
    assert.equal(stale.pillars.find((pillar) => pillar.label === "Financial Health")?.score, null);
    assert.equal(omitted.pillars.find((pillar) => pillar.label === "Financial Health")?.score, null);
    assert.equal(stale.pillars.find((pillar) => pillar.label === "Value")?.score, null);
    assert.equal(omitted.methodologyVersion, "5");
    assert.equal(omitted.score, null);
  });

  it("keeps Goldman scoring inputs eligible once stored revenue metrics are marked safe", () => {
    const scored = scoreSnapshot({
      price: 820.7,
      pe: 11.803538041133324,
      revenueGrowth: 0.08915757213335326,
      netMargin: 0.2946999982842338,
      currentRatio: null,
      debtToEquity: null,
      yearLow: 600,
      yearHigh: 900,
      history: [],
      sector: "Financial Services",
      industry: "Financial - Capital Markets",
      revenue: 58_283_000_000,
      operatingIncome: null,
      eps: 820.7 / 11.803538041133324,
    });
    assert.equal(scored.pillars.find((pillar) => pillar.label === "Growth")?.score, 57);
    assert.equal(scored.pillars.find((pillar) => pillar.label === "Quality")?.score, 76);
    assert.equal(scored.pillars.find((pillar) => pillar.label === "Value")?.score, 94);
  });

  it("maps an on-demand company through the shared general revenue path", () => {
    const rows = metricRowsFromFacts(
      "ZZOD",
      {
        cik: 1,
        facts: {
          "us-gaap": {
            Revenues: { units: { USD: [{ start: "2018-01-01", end: "2018-12-31", val: 40, filed: "2019-02-01", form: "10-K", fp: "FY", accn: "0001-19-000001" }] } },
            RevenueFromContractWithCustomerExcludingAssessedTax: { units: { USD: [
              { start: "2025-01-01", end: "2025-12-31", val: 70, filed: "2026-02-20", form: "10-K", fp: "FY", accn: "0001-26-000001" },
              { start: "2024-01-01", end: "2024-12-31", val: 50, filed: "2026-02-20", form: "10-K", fp: "FY", accn: "0001-26-000001" },
            ] } },
            NetIncomeLoss: { units: { USD: [{ start: "2025-01-01", end: "2025-12-31", val: 7, filed: "2026-02-20", form: "10-K", fp: "FY", accn: "0001-26-000001" }] } },
          },
        },
      },
      { ticker: "ZZOD", cik: "0000000001", name: "Fixture", sector: null, industry: null, eligibleUs: true },
      "2026-12-22T00:00:00.000Z",
    );
    assert.equal(rows.find((row) => row.concept === "metric:annual_revenue")?.value, 70);
    assert.equal(rows.find((row) => row.concept === "metric:revenue_growth")?.value, 0.4);
    assert.equal(rows.find((row) => row.concept === "metric:net_margin")?.value, 0.1);
  });

  it("keeps the six unsupported curated stocks unsupported and bounds the release lists", () => {
    for (const ticker of X535_UNSUPPORTED_TICKERS) {
      assert.equal(fieldEligibility(ticker, "revenue_growth"), "UNAVAILABLE");
      if (ticker === "XOM" || ticker === "SYF") assert.equal(fieldEligibility(ticker, "net_margin"), "SAFE");
      else assert.equal(fieldEligibility(ticker, "net_margin"), "UNAVAILABLE");
    }
    assert.equal(fieldEligibility("AEE", "net_margin"), "SAFE");
    assert.equal(fieldEligibility("APA", "net_margin"), "UNAVAILABLE");
    assert.equal(fieldEligibility("APA", "revenue_growth"), "UNAVAILABLE");
    assert.deepEqual([...X535_SCORE_TICKERS], ["MRNA", "DD", "CPT", "GS", "VMRK"]);
    assert.equal(X535_ON_DEMAND_TICKERS.length, 104);
    assert.equal(new Set(X535_ON_DEMAND_TICKERS).size, 104);
  });

  it("keeps X5.35 production writes closed and uses restricted authorization paths", () => {
    assert.throws(() => assertX535WritesClosed(["--execute"], "X5.35 revenue backfill writes"), /not authorized/);
    const backfill = readFileSync(path.join(process.cwd(), "scripts", "backfill-x535-revenue-metrics.ts"), "utf8");
    const scores = readFileSync(path.join(process.cwd(), "scripts", "recalculate-x535-scores.ts"), "utf8");
    const invalidate = readFileSync(path.join(process.cwd(), "scripts", "invalidate-x535-ondemand.ts"), "utf8");
    const ranking = readFileSync(path.join(process.cwd(), "scripts", "preview-x535-ranking.ts"), "utf8");
    const metrics = readFileSync(path.join(process.cwd(), "supabase", "migrations", "20261222190000_x535_metric_write_authz.sql"), "utf8");
    const expiry = readFileSync(path.join(process.cwd(), "supabase", "migrations", "20261222191000_x535_expire_on_demand_fundamentals.sql"), "utf8");
    const snapshots = readFileSync(path.join(process.cwd(), "supabase", "migrations", "20261222192000_x535_score_snapshots_publication.sql"), "utf8");
    for (const source of [backfill, scores, invalidate, ranking]) {
      assert.match(source, /assertX535WritesClosed/);
      assert.match(source, /marketstack: false/);
      assert.doesNotMatch(source, /ingest-sec\.ts/);
    }
    assert.match(backfill, /companyfacts/);
    assert.match(invalidate, /read_on_demand_cache/);
    assert.doesNotMatch(invalidate, /from\("on_demand_cache_state"\)/);
    assert.match(metrics, /upsert_sec_ticker_metrics/);
    assert.match(metrics, /grant execute on function public.upsert_sec_ticker_metrics\(text, jsonb\) to sec_ticker_ingest/);
    assert.match(metrics, /revoke all on function public.upsert_sec_ticker_metrics\(text, jsonb\) from public, anon, authenticated, service_role/);
    assert.doesNotMatch(metrics, /grant .* on table public.sec_statement_facts to service_role/);
    assert.match(metrics, /candidate row differs from approved evidence/);
    assert.match(metrics, /approved repair is insert-only/);
    assert.doesNotMatch(metrics, /do update/);
    assert.match(expiry, /expire_on_demand_fundamentals/);
    assert.match(expiry, /grant execute on function public.expire_on_demand_fundamentals\(text\) to service_role/);
    assert.doesNotMatch(expiry, /price_expires_at = /);
    assert.match(expiry, /fundamentals_expires_at = v_now/);
    assert.match(snapshots, /methodology_version in \('1', '2', '3', '4'\)/);
    assert.match(snapshots, /grant select, insert, update on public.score_snapshots to service_role/);
    assert.match(snapshots, /grant select on public.score_snapshots to anon, authenticated/);
    assert.doesNotMatch(snapshots, /grant .*score_snapshots to sec_ticker_ingest/);
  });
});

function metricFact(ticker: string, concept: string, value: number, period_end: string): SecFactRow {
  return {
    ticker,
    concept: `metric:${concept}`,
    value,
    validation_status: "valid",
    period_end,
    limitation: null,
  };
}

function scoringBars() {
  return [
    { trading_date: "2025-12-01", high: 160, low: 120, close: 140 },
    { trading_date: "2026-06-20", high: 155, low: 125, close: 145 },
    { trading_date: "2026-12-18", high: 158, low: 130, close: 150.38 },
  ];
}

function ddFacts(cashFlowPeriod: string | null, cashFlow: number | null, revenuePeriod = "2025-12-31"): SecFactRow[] {
  const rows = [
    metricFact("DD", "annual_revenue", DD_REVENUE, revenuePeriod),
    metricFact("DD", "revenue_growth", (DD_REVENUE - DD_PRIOR) / DD_PRIOR, revenuePeriod),
    metricFact("DD", "net_margin", -779_000_000 / DD_REVENUE, revenuePeriod),
    metricFact("DD", "current_ratio", 2.418655097613883, revenuePeriod),
    metricFact("DD", "cash", 715_000_000, revenuePeriod),
    metricFact("DD", "current_liabilities", 2_305_000_000, revenuePeriod),
    metricFact("DD", "current_assets", 5_575_000_000, revenuePeriod),
    metricFact("DD", "inventory", 1_172_000_000, revenuePeriod),
    metricFact("DD", "operating_income", -800_000_000, revenuePeriod),
    metricFact("DD", "shareholders_equity", 10_000_000_000, revenuePeriod),
    metricFact("DD", "total_debt", 8_000_000_000, revenuePeriod),
  ];
  if (cashFlowPeriod && cashFlow != null) rows.push(metricFact("DD", "operating_cash_flow", cashFlow, cashFlowPeriod));
  return rows;
}

function ddStore(facts: SecFactRow[]): ValidatedStore {
  return {
    async getLatestPrice() {
      return {
        ticker: "DD",
        trading_date: "2026-12-18",
        close: 150.38,
        currency: "USD",
        exchange: "XNYS",
        validation_status: "valid",
      };
    },
    async getNormalizedBars() {
      return scoringBars();
    },
    async getSecFacts() {
      return facts;
    },
  };
}

function scoreFromShared(ticker: string, price: number, facts: SecFactRow[], coverageGates: boolean, sector: string | null, industry: string | null) {
  const inputs = scoreCanonicalStoredData({
    ticker,
    price,
    bars: scoringBars(),
    sector,
    industry,
    coverageGates,
  });
  return {
    inputs,
    scored: scoreSnapshot({
      price: inputs.price,
      pe: inputs.pe,
      revenueGrowth: inputs.revenueGrowth,
      netMargin: inputs.netMargin,
      currentRatio: inputs.currentRatio,
      debtToEquity: inputs.debtToEquity,
      revenue: inputs.revenue,
      operatingIncome: inputs.operatingIncome,
      shareholdersEquity: inputs.shareholdersEquity,
      operatingCashFlow: inputs.operatingCashFlow,
      cash: inputs.cash,
      currentLiabilities: inputs.currentLiabilities,
      currentAssets: inputs.currentAssets,
      inventory: inputs.inventory,
      totalDebt: inputs.totalDebt,
      interestExpense: inputs.interestExpense,
      exceptionalGainLoss: inputs.exceptionalGainLoss,
      yearLow: inputs.yearLow,
      yearHigh: inputs.yearHigh,
      history: inputs.history,
      sector,
      industry,
      statementDate: inputs.statementDate,
    }),
  };
}

describe("X5.35 shared score-consistency correction", () => {
  it("omits DD stale cash flow from both stock-page and ranking scoring inputs", async () => {
    const facts = ddFacts("2022-12-31", 588_000_000);
    const financials = financialScoringInputs("DD", facts, { coverageGates: true });
    assert.equal(financials.statementEnd, null);
    assert.equal(financials.operatingCashFlow, null);
    const snapshot = await buildValidatedSnapshot("DD", ddStore(facts));
    const ranking = scoreFromShared("DD", 150.38, facts, true, "Basic Materials", "Chemicals");
    const live = scoreSnapshot({ ...snapshot });
    assert.equal(snapshot.operatingCashFlow, ranking.inputs.operatingCashFlow);
    assert.notEqual(snapshot.operatingCashFlow, 588_000_000);
    assert.equal(live.pillars.find((pillar) => pillar.label === "Financial Health")?.score, ranking.scored.pillars.find((pillar) => pillar.label === "Financial Health")?.score);
    assert.equal(live.score, ranking.scored.score);
  });

  it("keeps a valid current-period cash-flow metric eligible", async () => {
    const facts = ddFacts("2025-12-31", 560_000_000);
    const financials = financialScoringInputs("DD", facts, { coverageGates: true });
    assert.equal(financials.operatingCashFlow, null);
    const snapshot = await buildValidatedSnapshot("DD", ddStore(facts));
    const ranking = scoreFromShared("DD", 150.38, facts, true, "Basic Materials", "Chemicals");
    assert.equal(snapshot.operatingCashFlow, ranking.inputs.operatingCashFlow);
    assert.notEqual(snapshot.operatingCashFlow, 560_000_000);
    assert.equal(scoreSnapshot({ ...snapshot }).score, ranking.scored.score);
  });

  it("keeps a stock with missing cash flow scored from the remaining health inputs", async () => {
    const facts = ddFacts(null, null);
    const snapshot = await buildValidatedSnapshot("DD", ddStore(facts));
    const ranking = scoreFromShared("DD", 150.38, facts, true, "Basic Materials", "Chemicals");
    assert.equal(snapshot.operatingCashFlow, ranking.inputs.operatingCashFlow);
    assert.equal(scoreSnapshot({ ...snapshot }).pillars.find((pillar) => pillar.label === "Financial Health")?.score, ranking.scored.pillars.find((pillar) => pillar.label === "Financial Health")?.score);
    assert.equal(scoreSnapshot({ ...snapshot }).score, ranking.scored.score);
  });

  it("does not let different financial statement periods produce divergent scores", async () => {
    const older = ddFacts("2022-12-31", 588_000_000, "2024-12-31");
    const current = ddFacts("2022-12-31", 588_000_000, "2025-12-31");
    const olderLive = await buildValidatedSnapshot("DD", ddStore(older));
    const currentLive = await buildValidatedSnapshot("DD", ddStore(current));
    const olderRanking = scoreFromShared("DD", 150.38, older, true, "Basic Materials", "Chemicals");
    const currentRanking = scoreFromShared("DD", 150.38, current, true, "Basic Materials", "Chemicals");
    assert.equal(olderLive.operatingCashFlow, olderRanking.inputs.operatingCashFlow);
    assert.equal(currentLive.operatingCashFlow, currentRanking.inputs.operatingCashFlow);
    assert.equal(olderLive.operatingCashFlow, currentLive.operatingCashFlow);
    assert.equal(scoreSnapshot({ ...olderLive }).score, olderRanking.scored.score);
    assert.equal(scoreSnapshot({ ...currentLive }).score, currentRanking.scored.score);
  });

  it("preserves bank, insurer and REIT safeguards on both scoring consumers", () => {
    const facts = [
      metricFact("GS", "annual_revenue", 58_283_000_000, "2025-12-31"),
      metricFact("GS", "revenue_growth", 0.08915757213335326, "2025-12-31"),
      metricFact("GS", "net_margin", 0.2946999982842338, "2025-12-31"),
      metricFact("GS", "operating_cash_flow", 1_000_000_000, "2025-12-31"),
      metricFact("GS", "current_ratio", 1.2, "2025-12-31"),
      metricFact("GS", "debt_to_equity", 2.4, "2025-12-31"),
    ];
    for (const industry of ["Banks", "Insurance", "REIT - Residential"]) {
      const ranking = scoreFromShared("GS", 811.48, facts, true, "Financial Services", industry);
      assert.equal(ranking.scored.pillars.find((pillar) => pillar.label === "Financial Health")?.omitted, true);
      assert.equal(ranking.scored.pillars.find((pillar) => pillar.label === "Financial Health")?.score, null);
    }
  });

  it("uses the same shared eligibility rules for on-demand scoring", () => {
    const store = new IsolatedMarketStore();
    store.upsertLatest({
      ticker: "IONQ",
      trading_date: "2026-12-18",
      close: 40,
      currency: "USD",
      exchange: "XNYS",
      validation_status: "valid",
    });
    store.upsertBars("IONQ", scoringBars().map((bar) => ({ ...bar, ticker: "IONQ" })));
    for (const row of [
      metricFact("IONQ", "annual_revenue", 100, "2025-12-31"),
      metricFact("IONQ", "revenue_growth", 0.1, "2025-12-31"),
      metricFact("IONQ", "net_margin", 0.2, "2025-12-31"),
      metricFact("IONQ", "operating_cash_flow", 588_000_000, "2022-12-31"),
      metricFact("IONQ", "cash", 50, "2025-12-31"),
      metricFact("IONQ", "current_ratio", 2, "2025-12-31"),
    ]) {
      store.upsertFact({
        ticker: "IONQ",
        concept: row.concept,
        period_end: row.period_end,
        value: row.value,
        unit: "USD",
        form: "10-K",
        accession: "0001-26-000001",
        filed: "2026-02-20",
        method: "annual",
        retrieved_at: "2026-12-22T00:00:00.000Z",
        validation_status: "valid",
        limitation: null,
      });
    }
    const snapshot = buildOnDemandSnapshot("IONQ", store, { name: "IonQ", sector: "Technology", industry: "Software" });
    assert.ok(snapshot);
    assert.equal(snapshot?.operatingCashFlow, null);
    const shared = financialScoringInputs("IONQ", store.getFacts("IONQ"), { coverageGates: false });
    assert.equal(shared.operatingCashFlow, null);
    const current = financialScoringInputs(
      "IONQ",
      [...store.getFacts("IONQ").filter((row) => row.concept !== "metric:operating_cash_flow"), {
        ticker: "IONQ",
        concept: "metric:operating_cash_flow",
        period_end: "2025-12-31",
        value: 12,
        unit: "USD",
        form: "10-K",
        accession: "0001-26-000001",
        filed: "2026-02-20",
        method: "annual",
        retrieved_at: "2026-12-22T00:00:00.000Z",
        validation_status: "valid",
        limitation: null,
      }],
      { coverageGates: false },
    );
    assert.equal(current.operatingCashFlow, null);
  });

  it("keeps ECHO in the canonical ranking universe when no current score is available", () => {
    const published = assembleCanonicalPublication({
      members: [{ symbol: "ECHO", name: "EchoStar", indexes: ["sp500"] }],
      previous: new Map([["ECHO", {
        symbol: "ECHO",
        name: "EchoStar",
        score: 39,
        band: "Weak",
        indexes: ["sp500"],
        price: 102.04,
        marketCap: 16169768600,
        pe: 3.72,
        annualPe: -2.15,
        revenueGrowth: -0.0518,
        netMargin: -0.966,
        currentRatio: 0.415,
        debtToEquity: 5.38,
        value: 100,
        growth: 46,
        quality: 0,
        health: 19,
        momentum: 33,
        sector: "Communication Services",
        industry: "Telecommunications Services",
        industryGroup: "general",
        methodologyVersion: "3",
        scoreStatus: "current",
      }]]),
      current: new Map(),
    });
    assert.equal(published.length, 1);
    assert.equal(published[0]?.symbol, "ECHO");
    assert.equal(published[0]?.score, null);
    assert.equal(published[0]?.scoreStatus, "unavailable");
    assert.equal(published[0]?.methodologyVersion, null);
  });

  it("uses the shared scoring-input module in ranking and on-demand consumers", () => {
    const ranking = readFileSync(path.join(process.cwd(), "scripts", "publish-top-rated.ts"), "utf8");
    const preview = readFileSync(path.join(process.cwd(), "scripts", "preview-x535-ranking.ts"), "utf8");
    const onDemand = readFileSync(path.join(process.cwd(), "src", "lib", "on-demand-snapshot.ts"), "utf8");
    const stored = readFileSync(path.join(process.cwd(), "src", "lib", "on-demand-page.ts"), "utf8");
    const providers = readFileSync(path.join(process.cwd(), "src", "lib", "shared-production-providers.ts"), "utf8");
    const curated = readFileSync(path.join(process.cwd(), "src", "lib", "validated-snapshot.ts"), "utf8");
    assert.match(ranking, /scoreCanonicalStoredData/);
    assert.match(preview, /scoreCanonicalStoredData/);
    assert.match(onDemand, /scoreCanonicalStoredData/);
    assert.match(stored, /scoreCanonicalStoredData/);
    assert.match(providers, /scoreSharedRefreshEvidence/);
    assert.match(curated, /scoreCanonicalStoredData/);
  });
});

