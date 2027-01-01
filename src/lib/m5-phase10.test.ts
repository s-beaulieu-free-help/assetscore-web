import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { IsolatedMarketStore } from "./isolated-market-store";
import { buildStoredOnDemandSnapshot } from "./on-demand-page";
import { buildOnDemandSnapshot } from "./on-demand-snapshot";
import { scoreSnapshot } from "./score";
import { financialScoringInputs, scoreInputsFromStoredData } from "./scoring-inputs";
import { loadPublishedUniverse } from "./universe-membership";
import { buildValidatedSnapshot, type SecFactRow, type ValidatedStore } from "./validated-snapshot";
import {
  clearCanonicalStoredDataCache,
  loadLocalCompanyfacts,
  reconcileCanonicalStoredEvidence,
  resolveAuthoritativeIssuerCik,
  scoreCanonicalStoredData,
  scoreSharedRefreshEvidence,
} from "./canonical-stored-data";
import { reconciliationAllowsScoring } from "./canonical-reconciliation";
import { diagnosticIdentity } from "./security-identity";
import { activateFilesystemEvidenceStoreForTests } from "./m5-test-evidence";

activateFilesystemEvidenceStoreForTests();

const PHASE1 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase1");
const RETRIEVED = "2026-12-26T00:00:00.000Z";
const CAT_CIK = "0000018230";
const XOM_CIK = "0002115436";
const PREDECESSOR_CIK = "0000034088";

function bars() {
  return [
    { trading_date: "2025-12-01", high: 160, low: 120, close: 140 },
    { trading_date: "2026-06-20", high: 155, low: 125, close: 145 },
    { trading_date: "2026-12-18", high: 158, low: 130, close: 150 },
  ];
}

function storedFacts(ticker: string, revenue: number): SecFactRow[] {
  return [
    { ticker, concept: "metric:annual_revenue", value: revenue, validation_status: "valid", period_end: "2025-12-31", limitation: null },
    { ticker, concept: "metric:net_margin", value: 0.5, validation_status: "valid", period_end: "2025-12-31", limitation: null },
    { ticker, concept: "metric:ttm_diluted_eps", value: 9, validation_status: "valid", period_end: "2025-12-31", limitation: null },
    { ticker, concept: "metric:shares_outstanding", value: 999, validation_status: "valid", period_end: "2025-12-31", limitation: null },
    { ticker, concept: "metric:debt_to_equity", value: 9.9, validation_status: "valid", period_end: "2025-12-31", limitation: null },
  ];
}

function store(ticker: string, facts: SecFactRow[] = storedFacts(ticker, 1)): ValidatedStore {
  return {
    async getLatestPrice() {
      return { ticker, trading_date: "2026-12-18", close: 150, currency: "USD", exchange: "NYSE", validation_status: "valid", retrieved_at: "2026-12-22T00:00:00.000Z" };
    },
    async getNormalizedBars() {
      return bars();
    },
    async getSecFacts() {
      return facts;
    },
    async getCorporateActions() {
      return [];
    },
    async getNormalizationDecisions() {
      return [];
    },
  };
}

function isolatedStore(ticker: string, facts: SecFactRow[] = storedFacts(ticker, 1)) {
  const store = new IsolatedMarketStore();
  store.upsertLatest({ ticker, trading_date: "2026-12-18", close: 150, currency: "USD", exchange: "NYSE", validation_status: "valid" });
  store.upsertBars(ticker, bars().map((bar) => ({ ...bar, ticker })));
  for (const row of facts) {
    store.upsertFact({
      ticker,
      concept: row.concept,
      period_end: row.period_end,
      value: row.value,
      unit: "USD",
      form: "10-K",
      accession: "stored",
      filed: "2026-02-01",
      method: "stored",
      retrieved_at: "2026-12-22T00:00:00.000Z",
      validation_status: row.validation_status,
      limitation: row.limitation,
    });
  }
  return store;
}

function financialView(input: {
  revenue?: number | null;
  netMargin?: number | null;
  eps?: number | null;
  pe?: number | null;
  marketCap?: number | null;
  debtToEquity?: number | null;
  operatingCashFlow?: number | null;
}) {
  return {
    revenue: input.revenue ?? null,
    netMargin: input.netMargin ?? null,
    eps: input.eps ?? null,
    pe: input.pe ?? null,
    marketCap: input.marketCap ?? null,
    debtToEquity: input.debtToEquity ?? null,
    operatingCashFlow: input.operatingCashFlow ?? null,
  };
}

async function consumerSet(ticker: string) {
  const facts = storedFacts(ticker, 1);
  const stock = await buildValidatedSnapshot(ticker, store(ticker, facts));
  const ranking = scoreCanonicalStoredData({
    ticker,
    price: 150,
    bars: bars(),
    sector: stock.sector,
    industry: stock.industry,
    coverageGates: true,
  });
  const storedOnDemand = await buildStoredOnDemandSnapshot(ticker, store(ticker, facts));
  const isolated = buildOnDemandSnapshot(ticker, isolatedStore(ticker, facts), { sector: stock.sector, industry: stock.industry });
  const cik = resolveAuthoritativeIssuerCik(ticker);
  const refresh = cik
    ? scoreSharedRefreshEvidence({
        ticker,
        issuerCik: cik,
        companyfacts: loadLocalCompanyfacts(cik),
        sector: stock.sector,
        industry: stock.industry,
        retrievedAt: RETRIEVED,
      })
    : { revenue: null, netMargin: null, eps: null, shares: null, bundle: reconcileCanonicalStoredEvidence({ ticker }) };
  return { stock, ranking, storedOnDemand, isolated, refresh };
}

function sourceFiles(root: string, acc: string[] = []) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) sourceFiles(full, acc);
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts")) acc.push(full);
  }
  return acc;
}

describe("Phase 10 canonical stored-data boundary", () => {
  it("fails closed when stored rows lack reconciliation and does not treat missing as zero", () => {
    const ungated = scoreInputsFromStoredData({
      ticker: "CAT",
      price: 150,
      facts: storedFacts("CAT", 1),
      bars: bars(),
      coverageGates: false,
    });
    assert.equal(ungated.revenue, null);
    assert.equal(ungated.eps, null);
    assert.equal(ungated.shares, null);
    assert.equal(financialScoringInputs("CAT", storedFacts("CAT", 1), { coverageGates: false }).revenue, null);
    assert.notEqual(ungated.revenue, 0);
  });

  it("scores accepted CAT evidence identically across stock, ranking, stored on-demand, and shared refresh", async () => {
    clearCanonicalStoredDataCache();
    const facts = loadLocalCompanyfacts(CAT_CIK);
    assert.ok(facts);
    const { stock, ranking, storedOnDemand, isolated, refresh } = await consumerSet("CAT");
    assert.equal(resolveAuthoritativeIssuerCik("CAT"), CAT_CIK);
    assert.equal(ranking.bundle.identityValid, true);
    assert.equal(ranking.revenue, 67589000000);
    assert.equal(ranking.netMargin, null);
    assert.deepEqual(financialView(stock), financialView(ranking));
    assert.equal(storedOnDemand?.revenue, ranking.revenue);
    assert.equal(storedOnDemand?.netMargin, ranking.netMargin);
    assert.equal(storedOnDemand?.eps, ranking.eps);
    assert.equal(storedOnDemand?.operatingCashFlow, ranking.operatingCashFlow);
    assert.equal(isolated?.revenue, ranking.revenue);
    assert.equal(isolated?.eps, ranking.eps);
    assert.equal(refresh.revenue, ranking.revenue);
    assert.equal(refresh.netMargin, ranking.netMargin);
    assert.equal(refresh.eps, ranking.eps);
    assert.equal(refresh.shares, ranking.shares);
    assert.equal(refresh.operatingCashFlow, ranking.operatingCashFlow);
    assert.deepEqual(
      ranking.bundle.reconciliation.map((row) => [row.metric, row.status, row.selectionReason]),
      refresh.bundle.reconciliation.map((row) => [row.metric, row.status, row.selectionReason]),
    );
    const stockScore = scoreSnapshot({ ...stock });
    const rankingScore = scoreSnapshot({
      price: ranking.price,
      pe: ranking.pe,
      revenueGrowth: ranking.revenueGrowth,
      netMargin: ranking.netMargin,
      currentRatio: ranking.currentRatio,
      debtToEquity: ranking.debtToEquity,
      revenue: ranking.revenue,
      operatingIncome: ranking.operatingIncome,
      shareholdersEquity: ranking.shareholdersEquity,
      operatingCashFlow: ranking.operatingCashFlow,
      cash: ranking.cash,
      currentLiabilities: ranking.currentLiabilities,
      currentAssets: ranking.currentAssets,
      inventory: ranking.inventory,
      totalDebt: ranking.totalDebt,
      interestExpense: ranking.interestExpense,
      exceptionalGainLoss: ranking.exceptionalGainLoss,
      yearLow: ranking.yearLow,
      yearHigh: ranking.yearHigh,
      history: ranking.history,
      sector: stock.sector,
      industry: stock.industry,
    });
    assert.equal(stockScore.score, rankingScore.score);
    assert.notEqual(stock.revenue, 1);
    assert.notEqual(stock.marketCap, 999 * 150);
  });

  it("rejects missing, mismatched, predecessor, and unverified class identity across consumers", async () => {
    const cat = loadLocalCompanyfacts(CAT_CIK) as { cik?: string | number };
    assert.ok(cat);
    const missingCik = reconcileCanonicalStoredEvidence({ ticker: "CAT", companyfacts: { ...cat, cik: undefined } });
    assert.equal(missingCik.identityValid, false);
    assert.match(missingCik.rejectionReason ?? "", /CIK/);

    const mismatchedStored = scoreCanonicalStoredData({
      ticker: "CAT",
      price: 150,
      bars: bars(),
      companyfacts: { ...cat, cik: "0000066740" },
      coverageGates: true,
    });
    const mismatchedRefresh = scoreSharedRefreshEvidence({
      ticker: "CAT",
      issuerCik: CAT_CIK,
      companyfacts: { ...cat, cik: "0000066740" },
      retrievedAt: RETRIEVED,
    });
    assert.equal(mismatchedStored.bundle.identityValid, false);
    assert.equal(mismatchedStored.revenue, null);
    assert.equal(mismatchedRefresh.revenue, null);
    const stock = await buildValidatedSnapshot("CAT", store("CAT", storedFacts("CAT", 1)));
    assert.equal(stock.revenue, 67589000000);

    const predecessorFacts = loadLocalCompanyfacts(PREDECESSOR_CIK) ?? { cik: PREDECESSOR_CIK, facts: {} };
    const predecessor = scoreCanonicalStoredData({
      ticker: "XOM",
      price: 100,
      bars: bars(),
      companyfacts: predecessorFacts,
      coverageGates: false,
    });
    assert.equal(resolveAuthoritativeIssuerCik("XOM"), XOM_CIK);
    assert.equal(predecessor.bundle.identityValid, false);
    assert.equal(predecessor.revenue, null);

    const filingMismatch = scoreSharedRefreshEvidence({
      ticker: "XOM",
      issuerCik: XOM_CIK,
      companyfacts: loadLocalCompanyfacts(XOM_CIK),
      filingObservations: [{
        entityIdentifier: PREDECESSOR_CIK,
        accession: "pred",
        localName: "Revenues",
        periodEnd: "2025-12-31",
        numericValue: 1,
      } as never],
      retrievedAt: RETRIEVED,
    });
    assert.notEqual(filingMismatch.revenue, 1);

    const visa = diagnosticIdentity("V");
    assert.equal(visa?.classScope, "multi_class");
    const visaFacts = loadLocalCompanyfacts("0001403161");
    assert.ok(visaFacts);
    const visaScore = scoreCanonicalStoredData({ ticker: "V", price: 300, bars: bars(), companyfacts: visaFacts, coverageGates: false });
    const shares = visaScore.bundle.reconciliation.find((row) => row.metric === "shares_outstanding");
    if (shares && !reconciliationAllowsScoring(shares)) {
      assert.equal(visaScore.shares, null);
      assert.equal(visaScore.marketCap, null);
    }
  });

  it("keeps unapproved, unsupported, stale, wrong-period, wrong-unit, and invalid EPS observations out of every consumer", async () => {
    const cat = loadLocalCompanyfacts(CAT_CIK);
    assert.ok(cat);
    const catScore = scoreCanonicalStoredData({ ticker: "CAT", price: 150, bars: bars(), companyfacts: cat, coverageGates: false });
    assert.equal(catScore.bundle.reconciliation.find((row) => row.metric === "net_income")?.status, "UNAPPROVED_EQUIVALENCE");
    assert.equal(catScore.netMargin, null);
    assert.equal((await buildValidatedSnapshot("CAT", store("CAT"))).netMargin, null);

    const quarterly = {
      cik: 18230,
      facts: { "us-gaap": { Revenues: { units: { USD: [
        { start: "2025-10-01", end: "2025-12-31", val: 10, filed: "2026-02-01", form: "10-Q", fp: "Q4", accn: "q4" },
      ] } } } },
    };
    const wrongPeriod = scoreSharedRefreshEvidence({ ticker: "CAT", issuerCik: CAT_CIK, companyfacts: quarterly, retrievedAt: RETRIEVED });
    assert.equal(wrongPeriod.revenue, null);
    assert.equal(wrongPeriod.bundle.reconciliation.find((row) => row.metric === "annual_revenue")?.status, "WRONG_PERIOD");

    const stale = {
      cik: 18230,
      facts: { "us-gaap": {
        Revenues: { units: { USD: [
          { start: "2020-01-01", end: "2020-12-31", val: 10, filed: "2021-02-01", form: "10-K", fp: "FY", accn: "old" },
          { start: "2025-01-01", end: "2025-12-31", val: 20, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "new" },
        ] } },
        NetIncomeLoss: { units: { USD: [
          { start: "2025-01-01", end: "2025-12-31", val: 4, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "new" },
        ] } },
      } },
    };
    const staleScore = scoreCanonicalStoredData({ ticker: "CAT", price: 150, bars: bars(), companyfacts: stale, coverageGates: false });
    assert.notEqual(staleScore.revenue, 10);
    assert.equal(staleScore.bundle.reconciliation.find((row) => row.metric === "annual_revenue")?.rejectedAlternatives.some((row) => row.status === "STALE"), true);

    const wrongUnit = {
      cik: 1403161,
      facts: { "us-gaap": { Revenues: { units: { EUR: [
        { start: "2025-10-01", end: "2026-09-30", val: 10, filed: "2026-11-05", form: "10-K", fp: "FY", accn: "eur" },
      ] } } } },
    };
    const unitScore = scoreCanonicalStoredData({ ticker: "V", price: 300, bars: bars(), companyfacts: wrongUnit, coverageGates: false });
    assert.equal(unitScore.revenue, null);
    assert.notEqual(unitScore.bundle.reconciliation.find((row) => row.metric === "annual_revenue")?.status, "ACCEPTED");

    const dimensional = {
      cik: 1403161,
      facts: { dei: { EntityCommonStockSharesOutstanding: { units: { shares: [
        { end: "2026-09-30", val: 99, filed: "2026-11-05", form: "10-K", fp: "FY", accn: "v", frame: "CY2026Q3I" },
      ] } } } },
    };
    const classScore = scoreCanonicalStoredData({ ticker: "V", price: 300, bars: bars(), companyfacts: dimensional, coverageGates: false });
    assert.equal(classScore.shares, null);

    const shortEps = {
      cik: 18230,
      facts: { "us-gaap": { EarningsPerShareDiluted: { units: { "USD/shares": [
        { start: "2025-01-01", end: "2025-03-31", val: 1, filed: "2025-05-01", form: "10-Q", fp: "Q1", accn: "q1" },
        { start: "2025-04-01", end: "2025-06-30", val: 1, filed: "2025-08-01", form: "10-Q", fp: "Q2", accn: "q2" },
        { start: "2025-07-01", end: "2025-09-30", val: 1, filed: "2025-11-01", form: "10-Q", fp: "Q3", accn: "q3" },
      ] } } } },
    };
    const shortScore = scoreCanonicalStoredData({ ticker: "CAT", price: 150, bars: bars(), companyfacts: shortEps, coverageGates: false });
    assert.equal(shortScore.eps, null);
    assert.equal(shortScore.pe, null);

    const negative = scoreCanonicalStoredData({
      ticker: "CAT",
      price: 150,
      bars: bars(),
      coverageGates: false,
      companyfacts: {
        cik: 18230,
        facts: { "us-gaap": { EarningsPerShareDiluted: { units: { "USD/shares": [
          { start: "2025-01-01", end: "2025-03-31", val: -1, filed: "2025-05-01", form: "10-Q", fp: "Q1", accn: "q1" },
          { start: "2025-04-01", end: "2025-06-30", val: -1, filed: "2025-08-01", form: "10-Q", fp: "Q2", accn: "q2" },
          { start: "2025-07-01", end: "2025-09-30", val: -1, filed: "2025-11-01", form: "10-Q", fp: "Q3", accn: "q3" },
          { start: "2025-10-01", end: "2025-12-31", val: -1, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "fy" },
        ] } } } },
      },
    });
    if (negative.eps != null) {
      assert.ok(negative.eps < 0);
      assert.equal(negative.pe, null);
    }
  });

  it("does not let published, stale stored, or rejected filing values rescue a missing canonical metric", async () => {
    const publishedFallback = scoreInputsFromStoredData({
      ticker: "CAT",
      price: 150,
      facts: storedFacts("CAT", 42),
      bars: bars(),
      coverageGates: false,
    });
    assert.equal(publishedFallback.revenue, null);
    const stock = await buildValidatedSnapshot("CAT", store("CAT", storedFacts("CAT", 42)));
    assert.notEqual(stock.revenue, 42);
    const rejected = scoreCanonicalStoredData({
      ticker: "CAT",
      price: 150,
      bars: bars(),
      coverageGates: false,
      companyfacts: { cik: 18230, facts: {} },
    });
    assert.equal(rejected.revenue, null);
    assert.equal(rejected.netMargin, null);
    const legacy = readFileSync(path.join(process.cwd(), "src", "lib", "score.ts"), "utf8");
    assert.equal(legacy.includes("legacyScore"), false);
  });

  it("detects any production scoring consumer that bypasses the canonical stored-data boundary", () => {
    const production = [
      ...sourceFiles(path.join(process.cwd(), "src")),
      ...sourceFiles(path.join(process.cwd(), "scripts")),
    ];
    const bypasses = production.filter((file) => {
      const text = readFileSync(file, "utf8");
      if (file.endsWith(`${path.sep}canonical-stored-data.ts`) || file.endsWith(`${path.sep}scoring-inputs.ts`)) return false;
      return text.includes("scoreInputsFromStoredData(") || (text.includes("financialScoringInputs(") && !text.includes("scoreSharedRefreshEvidence") && !text.includes("reconcileCanonicalStoredEvidence"));
    });
    assert.deepEqual(bypasses.map((file) => path.relative(process.cwd(), file)), []);
    for (const rel of [
      "src/lib/validated-snapshot.ts",
      "src/lib/on-demand-page.ts",
      "src/lib/on-demand-snapshot.ts",
      "scripts/publish-top-rated.ts",
      "scripts/preview-x535-ranking.ts",
      "scripts/simulate-m5-universe.ts",
      "scripts/recalculate-x535-scores.ts",
    ]) {
      assert.match(readFileSync(path.join(process.cwd(), rel), "utf8"), /scoreCanonicalStoredData/);
    }
    assert.match(readFileSync(path.join(process.cwd(), "src/lib/shared-production-providers.ts"), "utf8"), /scoreSharedRefreshEvidence/);
    assert.match(readFileSync(path.join(process.cwd(), "src/lib/canonical-stored-data.ts"), "utf8"), /canonicalMetricBundle/);
    assert.equal(readFileSync(path.join(process.cwd(), "src/lib/canonical-stored-data.ts"), "utf8").includes("fetch("), false);
  });

  it("does not cache a rejection across later valid evidence and does not reuse an accepted result for another issuer", () => {
    clearCanonicalStoredDataCache();
    const missing = reconcileCanonicalStoredEvidence({ ticker: "CAT", companyfacts: null });
    assert.equal(missing.identityValid, false);
    const facts = loadLocalCompanyfacts(CAT_CIK);
    assert.ok(facts);
    const accepted = reconcileCanonicalStoredEvidence({ ticker: "CAT", companyfacts: facts, retrievedAt: RETRIEVED });
    assert.equal(accepted.identityValid, true);
    assert.equal(accepted.cacheHit, false);
    const again = reconcileCanonicalStoredEvidence({ ticker: "CAT", companyfacts: facts, retrievedAt: RETRIEVED });
    assert.equal(again.cacheHit, true);
    const other = reconcileCanonicalStoredEvidence({ ticker: "MMM", companyfacts: facts, retrievedAt: RETRIEVED });
    assert.equal(other.identityValid, false);
    assert.notEqual(other.issuerCik, accepted.issuerCik);
  });
});

describe("Phase 10 full-universe stored-data simulation", () => {
  it("preserves all 518 members and reports identity, acceptance, and consumer parity", () => {
    const universe = loadPublishedUniverse();
    assert.equal(universe.length, 518);
    const counts = {
      identityValid: 0,
      identityRejected: 0,
      unresolved: 0,
      scoringEligible: 0,
      unscored: 0,
      parityDifferences: 0,
      accepted: {} as Record<string, number>,
      rejected: {} as Record<string, number>,
    };
    const started = Date.now();
    clearCanonicalStoredDataCache();
    for (const member of universe) {
      const ticker = member.symbol;
      const cik = resolveAuthoritativeIssuerCik(ticker);
      const facts = cik ? loadLocalCompanyfacts(cik) : null;
      const bundle = reconcileCanonicalStoredEvidence({ ticker, companyfacts: facts, retrievedAt: RETRIEVED });
      if (!cik || !facts) counts.unresolved += 1;
      if (bundle.identityValid) counts.identityValid += 1;
      else counts.identityRejected += 1;
      for (const row of bundle.reconciliation) {
        if (reconciliationAllowsScoring(row)) counts.accepted[row.metric] = (counts.accepted[row.metric] ?? 0) + 1;
        else counts.rejected[row.status] = (counts.rejected[row.status] ?? 0) + 1;
      }
      const ranking = scoreCanonicalStoredData({ ticker, price: 10, bars: bars(), coverageGates: true, companyfacts: facts, retrievedAt: RETRIEVED });
      const onDemand = scoreCanonicalStoredData({ ticker, price: 10, bars: bars(), coverageGates: false, companyfacts: facts, retrievedAt: RETRIEVED });
      const refresh = cik && facts
        ? scoreSharedRefreshEvidence({ ticker, issuerCik: cik, companyfacts: facts, retrievedAt: RETRIEVED })
        : { revenue: null, netMargin: null, eps: null, shares: null };
      if (ranking.revenue !== onDemand.revenue || ranking.shares !== refresh.shares || ranking.netMargin !== refresh.netMargin) {
        counts.parityDifferences += 1;
      }
      const scored = scoreSnapshot({
        price: ranking.price,
        pe: ranking.pe,
        revenueGrowth: ranking.revenueGrowth,
        netMargin: ranking.netMargin,
        currentRatio: ranking.currentRatio,
        debtToEquity: ranking.debtToEquity,
        revenue: ranking.revenue,
        operatingIncome: ranking.operatingIncome,
        shareholdersEquity: ranking.shareholdersEquity,
        operatingCashFlow: ranking.operatingCashFlow,
        cash: ranking.cash,
        currentLiabilities: ranking.currentLiabilities,
        currentAssets: ranking.currentAssets,
        inventory: ranking.inventory,
        totalDebt: ranking.totalDebt,
        interestExpense: ranking.interestExpense,
        exceptionalGainLoss: ranking.exceptionalGainLoss,
        yearLow: ranking.yearLow,
        yearHigh: ranking.yearHigh,
        history: ranking.history,
      });
      if (scored.score == null) counts.unscored += 1;
      else counts.scoringEligible += 1;
    }
    const elapsedMs = Date.now() - started;
    assert.equal(counts.identityValid + counts.identityRejected, 518);
    assert.equal(counts.scoringEligible + counts.unscored, 518);
    assert.equal(counts.parityDifferences, 0);
    assert.ok(elapsedMs >= 0);
    assert.ok(existsSync(PHASE1));
    console.log(JSON.stringify({ phase10Universe: { ...counts, elapsedMs, members: universe.length } }));
  });
});
