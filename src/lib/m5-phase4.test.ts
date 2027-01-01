import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { reconcileCanonicalMetric, reconcileIssuerMetrics, reconciliationAllowsScoring } from "./canonical-reconciliation";
import { parseInlineXbrlFiling } from "./inline-xbrl-parser";
import { canonicalMetricBundle, metricRowsFromFacts } from "./on-demand-sec";
import { canonicalPe, financialScoringInputs, scoreInputsFromStoredData } from "./scoring-inputs";
import { acceptedMetric } from "./m5-test-reconciliation";
import { diagnosticIdentity, resolveSecurityIdentity } from "./security-identity";
import { loadPublishedUniverse } from "./universe-membership";
import type { FilingObservation } from "./xbrl-observation";

const PHASE1 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase1");
const PHASE2 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase2");
const PHASE3 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase3");
const AUDIT_CACHE = "C:\\Users\\Admin\\assetscore-x533-prod-integrate\\.audit-sec\\companyfacts";
const AUDIT_CSV = "C:\\Users\\Admin\\assetscore-m5-live-data-coverage-41\\docs\\m5-live-data-coverage-41\\sp500-missing-data-audit.csv";
const RETRIEVED = "2026-12-26T00:00:00.000Z";

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

function companyfacts(cik: string) {
  const local = [
    path.join(PHASE3, "companyfacts", `${cik}.json`),
    path.join(PHASE2, "companyfacts", `${cik}.json`),
    path.join(PHASE1, "companyfacts", `${cik}.json`),
    path.join(AUDIT_CACHE, `${cik}.json`),
  ].find((file) => existsSync(file));
  return local ? readJson(local) : null;
}

function filing(rel: string, ticker: string, cik: string, form: string, reportDate: string, filingDate?: string): FilingObservation[] {
  return parseInlineXbrlFiling({
    html: readFileSync(path.join(PHASE1, rel), "utf8"),
    ticker,
    cik,
    form,
    reportDate,
    filingDate: filingDate ?? null,
    extractedAt: RETRIEVED,
  }).observations;
}

function identity(ticker: string, cik: string) {
  return { ticker, cik, name: ticker, sector: null, industry: null, eligibleUs: true };
}

function consumers(ticker: string, rows: ReturnType<typeof metricRowsFromFacts>, reconciliation: ReturnType<typeof reconcileIssuerMetrics>) {
  const stock = scoreInputsFromStoredData({ ticker, price: 10, facts: rows, bars: [], coverageGates: true, reconciliation });
  const ranking = scoreInputsFromStoredData({ ticker, price: 10, facts: rows, bars: [], coverageGates: true, reconciliation });
  const onDemand = scoreInputsFromStoredData({ ticker, price: 10, facts: rows, bars: [], coverageGates: false, reconciliation });
  const shared = financialScoringInputs(ticker, rows, { coverageGates: false, reconciliation });
  return { stock, ranking, onDemand, shared };
}

describe("Phase 4 canonical scoring integration", () => {
  it("blocks current XOM scoring from a predecessor filing whose entity CIK differs", () => {
    const auditCik = "0002115436";
    const facts = companyfacts(auditCik);
    assert.ok(facts);
    assert.equal(resolveSecurityIdentity("XOM", auditCik).validationStatus, "verified");
    assert.equal(diagnosticIdentity("XOM")?.cik, auditCik);
    assert.equal(resolveSecurityIdentity("XOM", "0000034088").validationStatus, "conflicting");
    const observations = filing("filings/XOM-2025-12-31.htm", "XOM", auditCik, "10-K", "2025-12-31", "2026-02-18");
    assert.equal(observations.some((row) => row.entityIdentifier === "0000034088"), true);
    const withoutFiling = canonicalMetricBundle("XOM", facts, identity("XOM", auditCik), RETRIEVED);
    const revenueOnly = withoutFiling.reconciliation.find((row) => row.metric === "annual_revenue");
    assert.equal(revenueOnly?.status, "WRONG_PERIOD");
    assert.equal(revenueOnly?.scoringEligible, false);
    const bundle = canonicalMetricBundle("XOM", facts, identity("XOM", auditCik), RETRIEVED, [], observations);
    const revenue = bundle.reconciliation.find((row) => row.metric === "annual_revenue");
    const income = bundle.reconciliation.find((row) => row.metric === "net_income");
    assert.notEqual(revenue?.status, "ACCEPTED");
    assert.equal(revenue?.scoringEligible, false);
    assert.notEqual(income?.status, "ACCEPTED");
    const scored = consumers("XOM", bundle.rows, bundle.reconciliation);
    for (const surface of Object.values(scored)) {
      assert.equal(surface.revenue, null);
      assert.equal(surface.netMargin, null);
    }
    assert.equal(scored.stock.revenue, scored.ranking.revenue);
    assert.equal(scored.onDemand.netMargin, scored.shared.netMargin);
  });

  it("keeps CAT revenue accepted and excludes CAT and MA DEF 14A net income from scoring", () => {
    const cat = companyfacts("0000018230");
    const ma = companyfacts("0001141391");
    assert.ok(cat && ma);
    const catBundle = canonicalMetricBundle("CAT", cat, identity("CAT", "0000018230"), RETRIEVED);
    const maBundle = canonicalMetricBundle("MA", ma, identity("MA", "0001141391"), RETRIEVED);
    const catIncome = catBundle.reconciliation.find((row) => row.metric === "net_income");
    const maIncome = maBundle.reconciliation.find((row) => row.metric === "net_income");
    assert.equal(catBundle.reconciliation.find((row) => row.metric === "annual_revenue")?.selected?.value, 67589000000);
    assert.equal(catIncome?.status, "UNAPPROVED_EQUIVALENCE");
    assert.equal(catIncome?.scoringEligible, false);
    assert.equal(maIncome?.status, "UNAPPROVED_EQUIVALENCE");
    assert.equal(maIncome?.scoringEligible, false);
    assert.ok(catIncome?.rejectedAlternatives.some((row) => row.observation.form === "DEF 14A" && row.observation.periodEnd === "2025-12-31"));
    const catScored = consumers("CAT", catBundle.rows, catBundle.reconciliation);
    const maScored = consumers("MA", maBundle.rows, maBundle.reconciliation);
    assert.equal(catScored.stock.revenue, 67589000000);
    assert.equal(catScored.ranking.revenue, 67589000000);
    assert.equal(catScored.stock.netMargin, null);
    assert.equal(maScored.onDemand.netMargin, null);
    assert.equal(maScored.shared.netMargin, null);
  });

  it("keeps Visa Class A shares and diluted EPS review-required and out of scoring", () => {
    const facts = companyfacts("0001403161");
    assert.ok(facts);
    const observations = filing("visa-10k-2026-09-30.htm", "V", "0001403161", "10-K", "2026-09-30", "2026-11-05");
    const bundle = canonicalMetricBundle("V", facts, identity("V", "0001403161"), RETRIEVED, [], observations);
    const shares = bundle.reconciliation.find((row) => row.metric === "shares_outstanding");
    const eps = bundle.reconciliation.find((row) => row.metric === "annual_diluted_eps");
    assert.equal(shares?.status, "REVIEW_REQUIRED");
    assert.equal(shares?.selected?.value, 1724473215);
    assert.equal(shares?.scoringEligible, false);
    assert.equal(eps?.status, "REVIEW_REQUIRED");
    assert.equal(eps?.selected?.value, 12.32);
    assert.equal(eps?.scoringEligible, false);
    const scored = consumers("V", bundle.rows, bundle.reconciliation);
    assert.equal(scored.stock.shares, null);
    assert.equal(scored.ranking.marketCap, null);
    assert.notEqual(scored.onDemand.shares, 1724473215);
    assert.notEqual(scored.shared.eps, 12.32);
  });

  it("does not let a stale stored value override an accepted filing observation", () => {
    const facts = companyfacts("0002115436");
    assert.ok(facts);
    const observations = filing("filings/XOM-2025-12-31.htm", "XOM", "0002115436", "10-K", "2025-12-31", "2026-02-18");
    const bundle = canonicalMetricBundle("XOM", facts, identity("XOM", "0002115436"), RETRIEVED, [], observations);
    const stale = [
      { concept: "metric:annual_revenue", value: 1, validation_status: "valid", period_end: "2025-12-31" },
      { concept: "metric:net_margin", value: 0.9, validation_status: "valid", period_end: "2025-12-31" },
    ];
    const scored = financialScoringInputs("XOM", stale, { coverageGates: false, reconciliation: bundle.reconciliation });
    assert.equal(scored.revenue, null);
    assert.equal(scored.netMargin, null);
    const rejected = reconcileIssuerMetrics({ ticker: "XOM", companyfacts: facts });
    const fallback = financialScoringInputs("XOM", stale, { coverageGates: false, reconciliation: rejected });
    assert.equal(fallback.revenue, null);
    assert.equal(fallback.netMargin, null);
  });

  it("keeps wrong-period, wrong-class, negative EPS, insufficient history, and missing values distinct", () => {
    const quarterly = reconcileCanonicalMetric({
      metric: "annual_revenue",
      companyfacts: { facts: { "us-gaap": { Revenues: { units: { USD: [{ start: "2026-01-01", end: "2026-03-31", val: 3, filed: "2026-05-01", form: "10-Q", fp: "Q1", accn: "b" }] } } } } },
    });
    assert.equal(quarterly.status, "WRONG_PERIOD");
    assert.equal(quarterly.scoringEligible, false);
    assert.equal(financialScoringInputs("ZZ", [{ concept: "metric:annual_revenue", value: 3, validation_status: "valid", period_end: "2026-03-31" }], { coverageGates: false, reconciliation: [quarterly] }).revenue, null);

    const visa = diagnosticIdentity("V");
    assert.ok(visa);
    const wrongClass = reconcileCanonicalMetric({
      metric: "annual_diluted_eps",
      ticker: "V",
      identity: visa,
      filingObservations: filing("visa-10k-2026-09-30.htm", "V", "0001403161", "10-K", "2026-09-30").filter((row) => row.memberValues.includes("v:CommonClassB1Member")),
      latestAnnualPeriodEnd: "2026-09-30",
    });
    assert.equal(wrongClass.status, "WRONG_CLASS");
    assert.equal(reconciliationAllowsScoring(wrongClass), false);

    const negative = scoreInputsFromStoredData({
      ticker: "TEST",
      price: 20,
      facts: [{ concept: "metric:ttm_diluted_eps", value: -1.83, validation_status: "valid", period_end: "2026-09-30" }],
      bars: [],
      coverageGates: false,
      reconciliation: [acceptedMetric("ttm_diluted_eps", -1.83, "2026-09-30")],
    });
    assert.equal(negative.eps, -1.83);
    assert.equal(negative.pe, null);
    assert.equal(canonicalPe(20, -1.83), null);

    const shortHistory = metricRowsFromFacts(
      "TEST",
      { cik: 1, entityName: "Synthetic", facts: { "us-gaap": { EarningsPerShareDiluted: { units: { "USD/shares": [
        { start: "2025-01-01", end: "2025-03-31", val: 1, filed: "2025-05-01", form: "10-Q", fp: "Q1", accn: "q1" },
        { start: "2025-04-01", end: "2025-06-30", val: 1, filed: "2025-08-01", form: "10-Q", fp: "Q2", accn: "q2" },
        { start: "2025-07-01", end: "2025-09-30", val: 1, filed: "2025-11-01", form: "10-Q", fp: "Q3", accn: "q3" },
      ] } } } } },
      identity("TEST", "0000000001"),
      RETRIEVED,
    );
    assert.equal(shortHistory.find((row) => row.concept === "metric:ttm_diluted_eps" && row.validation_status === "valid")?.value ?? null, null);
    assert.equal(scoreInputsFromStoredData({ ticker: "TEST", price: 20, facts: shortHistory, bars: [], coverageGates: false }).eps, null);

    const missing = financialScoringInputs("ZZ", [], { coverageGates: false });
    assert.equal(missing.revenue, null);
    assert.notEqual(missing.revenue, 0);
  });

  it("uses one canonical builder on stock, ranking, on-demand, and shared refresh consumers", () => {
    const curated = readFileSync(path.join(process.cwd(), "src", "lib", "validated-snapshot.ts"), "utf8");
    const onDemand = readFileSync(path.join(process.cwd(), "src", "lib", "on-demand-page.ts"), "utf8");
    const isolated = readFileSync(path.join(process.cwd(), "src", "lib", "on-demand-snapshot.ts"), "utf8");
    const ranking = readFileSync(path.join(process.cwd(), "scripts", "publish-top-rated.ts"), "utf8");
    const providers = readFileSync(path.join(process.cwd(), "src", "lib", "shared-production-providers.ts"), "utf8");
    assert.match(curated, /scoreCanonicalStoredData/);
    assert.match(onDemand, /scoreCanonicalStoredData/);
    assert.match(isolated, /scoreCanonicalStoredData/);
    assert.match(ranking, /scoreCanonicalStoredData/);
    assert.match(providers, /refreshCanonicalFundamentals/);
    assert.match(readFileSync(path.join(process.cwd(), "src", "lib", "filing-acquisition.ts"), "utf8"), /canonicalMetricBundle/);
    assert.match(providers, /scoreSharedRefreshEvidence/);
    assert.equal(providers.includes("reconcileIssuerMetrics"), false);
    const score = readFileSync(path.join(process.cwd(), "src", "lib", "score.ts"), "utf8");
    assert.equal(score.includes("canonical-reconciliation"), false);
  });
});

describe("Phase 4 local universe validation", () => {
  it("scores the local 503 audit population and reports the 518-member universe separately", () => {
    const lines = readFileSync(AUDIT_CSV, "utf8").trim().split(/\r?\n/).slice(1);
    assert.equal(lines.length, 503);
    const counts = { revenueAccepted: 0, revenueUnavailable: 0, marginAccepted: 0, marginUnavailable: 0, missingFixture: 0 };
    for (const line of lines) {
      const [ticker, , cik] = line.split(",");
      const facts = companyfacts(cik);
      if (!facts) {
        counts.missingFixture += 1;
        continue;
      }
      const bundle = canonicalMetricBundle(ticker, facts, identity(ticker, cik), RETRIEVED);
      const scored = scoreInputsFromStoredData({ ticker, price: 10, facts: bundle.rows, bars: [], coverageGates: false, reconciliation: bundle.reconciliation });
      if (scored.revenue == null) counts.revenueUnavailable += 1;
      else counts.revenueAccepted += 1;
      if (scored.netMargin == null) counts.marginUnavailable += 1;
      else counts.marginAccepted += 1;
      const revenue = bundle.reconciliation.find((row) => row.metric === "annual_revenue");
      const shares = bundle.reconciliation.find((row) => row.metric === "shares_outstanding");
      if (revenue && !reconciliationAllowsScoring(revenue)) assert.equal(scored.revenue, null);
      if (shares && !reconciliationAllowsScoring(shares)) assert.equal(scored.shares, null);
      if (shares && reconciliationAllowsScoring(shares)) assert.notEqual(scored.shares, null);
    }
    const universe = loadPublishedUniverse();
    const universeWithFacts = universe.filter((row) => {
      const audit = lines.find((line) => line.split(",")[0] === row.symbol);
      return audit ? Boolean(companyfacts(audit.split(",")[2])) : false;
    }).length;
    assert.equal(universe.length, 518);
    assert.equal(counts.missingFixture, 0);
    assert.equal(counts.revenueAccepted + counts.revenueUnavailable, 503);
    console.log(JSON.stringify({ auditPopulation: 503, universePopulation: 518, universeMembersWithAuditCompanyfacts: universeWithFacts, counts }));
  });
});
