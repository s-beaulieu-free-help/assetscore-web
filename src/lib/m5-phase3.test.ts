import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { reconcileCanonicalMetric, reconcileIssuerMetrics } from "./canonical-reconciliation";
import { parseInlineXbrlFiling } from "./inline-xbrl-parser";
import { canonicalMetricBundle, metricRowsFromFacts } from "./on-demand-sec";
import { financialScoringInputs, scoreInputsFromStoredData } from "./scoring-inputs";
import { diagnosticIdentity, registrantIdentity } from "./security-identity";
import type { FilingObservation } from "./xbrl-observation";

const PHASE1 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase1");
const PHASE2 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase2");
const PHASE3 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase3");
const AUDIT_CACHE = "C:\\Users\\Admin\\assetscore-x533-prod-integrate\\.audit-sec\\companyfacts";
const AUDIT_CSV = "C:\\Users\\Admin\\assetscore-m5-live-data-coverage-41\\docs\\m5-live-data-coverage-41\\sp500-missing-data-audit.csv";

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

function filing(rel: string, ticker: string, form: string, reportDate: string, filingDate?: string): FilingObservation[] {
  return parseInlineXbrlFiling({
    html: readFileSync(path.join(PHASE1, rel), "utf8"),
    ticker,
    identity: diagnosticIdentity(ticker),
    form,
    reportDate,
    filingDate: filingDate ?? null,
    extractedAt: "2026-12-26T00:00:00.000Z",
  }).observations;
}

function syntheticFacts(rows: Record<string, unknown>) {
  return { cik: 1, entityName: "Synthetic", facts: { "us-gaap": rows, dei: {} } };
}

describe("Phase 3 freshness and form reconciliation", () => {
  it("keeps a valid annual fact current when a newer quarterly filing exists", () => {
    const result = reconcileCanonicalMetric({
      metric: "net_income",
      companyfacts: syntheticFacts({
        Revenues: { units: { USD: [{ start: "2025-01-01", end: "2025-12-31", val: 100, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "a" }] } },
        NetIncomeLoss: { units: { USD: [
          { start: "2025-01-01", end: "2025-12-31", val: 10, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "a" },
          { start: "2026-01-01", end: "2026-03-31", val: 3, filed: "2026-05-01", form: "10-Q", fp: "Q1", accn: "b" },
        ] } },
      }),
    });
    assert.equal(result.status, "ACCEPTED");
    assert.equal(result.selected?.value, 10);
    assert.equal(result.selected?.periodEnd, "2025-12-31");
    assert.match(result.selectionReason, /Companyfacts/);
  });

  it("does not substitute a quarterly value for an annual metric", () => {
    const result = reconcileCanonicalMetric({
      metric: "net_income",
      companyfacts: syntheticFacts({
        NetIncomeLoss: { units: { USD: [{ start: "2026-01-01", end: "2026-03-31", val: 3, filed: "2026-05-01", form: "10-Q", fp: "Q1", accn: "b" }] } },
      }),
    });
    assert.equal(result.status, "WRONG_PERIOD");
    assert.match(result.selectionReason, /period|quarter/i);
    assert.equal(result.scoringEligible, false);
    assert.ok(result.rejectedAlternatives.some((row) => row.status === "WRONG_PERIOD"));
  });

  it("rejects an instant observation for a duration metric and a duration observation for shares", () => {
    const duration = reconcileCanonicalMetric({
      metric: "net_income",
      requiredPeriodKind: "annual",
      companyfacts: syntheticFacts({
        NetIncomeLoss: { units: { USD: [{ end: "2025-12-31", val: 10, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "a" }] } },
      }),
    });
    assert.equal(duration.status, "WRONG_PERIOD");
    assert.match(duration.rejectedAlternatives[0]?.reason ?? "", /instant/);
    const shares = reconcileCanonicalMetric({
      metric: "shares_outstanding",
      requiredPeriodKind: "instant",
      companyfacts: {
        facts: {
          dei: {
            EntityCommonStockSharesOutstanding: { units: { shares: [{ start: "2025-01-01", end: "2025-12-31", val: 100, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "a" }] } },
          },
        },
      },
    });
    assert.equal(shares.status, "WRONG_PERIOD");
    assert.match(shares.selectionReason, /duration|instant|period/i);
  });

  it("does not let CAT or MA DEF 14A observations become the sole annual net-income source", () => {
    const cat = companyfacts("0000018230");
    const ma = companyfacts("0001141391");
    assert.ok(cat && ma);
    const catIncome = reconcileCanonicalMetric({ metric: "net_income", ticker: "CAT", companyfacts: cat });
    const maIncome = reconcileCanonicalMetric({ metric: "net_income", ticker: "MA", companyfacts: ma });
    assert.notEqual(catIncome.status, "ACCEPTED");
    assert.notEqual(maIncome.status, "ACCEPTED");
    assert.equal(catIncome.scoringEligible, false);
    assert.equal(maIncome.scoringEligible, false);
    assert.ok(catIncome.rejectedAlternatives.some((row) => row.observation.form === "DEF 14A" && /DEF 14A/.test(row.reason)));
    assert.ok(maIncome.rejectedAlternatives.some((row) => row.observation.form === "DEF 14A" && /DEF 14A/.test(row.reason)));
    assert.equal(reconcileCanonicalMetric({ metric: "annual_revenue", ticker: "CAT", companyfacts: cat }).status, "ACCEPTED");
    assert.equal(reconcileCanonicalMetric({ metric: "shares_outstanding", ticker: "MA", companyfacts: ma, requiredPeriodKind: "instant" }).status, "STALE");
  });

  it("preserves a current alternate income concept without accepting unapproved equivalence", () => {
    const cat = companyfacts("0000018230");
    assert.ok(cat);
    const result = reconcileCanonicalMetric({ metric: "net_income", ticker: "CAT", companyfacts: cat });
    assert.equal(result.status, "UNAPPROVED_EQUIVALENCE");
    assert.equal(result.selected, null);
    assert.match(result.selectionReason, /alternate concept/);
    assert.ok(result.rejectedAlternatives.some((row) => row.observation.concept === "NetIncomeLossAvailableToCommonStockholdersBasic" || row.status === "UNAPPROVED_EQUIVALENCE"));
  });
});

describe("Phase 3 filing integration and diagnostic issuers", () => {
  it("uses filing evidence for Visa shares and Class A EPS without making them scoring-eligible", () => {
    const facts = companyfacts("0001403161");
    assert.ok(facts);
    const observations = filing("visa-10k-2026-09-30.htm", "V", "10-K", "2026-09-30", "2026-11-05");
    const shares = reconcileCanonicalMetric({
      metric: "shares_outstanding",
      ticker: "V",
      identity: diagnosticIdentity("V"),
      companyfacts: facts,
      filingObservations: observations,
      requiredPeriodKind: "instant",
    });
    const eps = reconcileCanonicalMetric({
      metric: "annual_diluted_eps",
      ticker: "V",
      identity: diagnosticIdentity("V"),
      companyfacts: facts,
      filingObservations: observations,
    });
    assert.equal(shares.status, "REVIEW_REQUIRED");
    assert.equal(shares.selected?.value, 1724473215);
    assert.equal(shares.scoringEligible, false);
    assert.equal(eps.status, "REVIEW_REQUIRED");
    assert.equal(eps.selected?.value, 12.32);
    assert.equal(eps.scoringEligible, false);
    assert.ok(eps.rejectedAlternatives.some((row) => row.status === "WRONG_CLASS" || row.status === "WRONG_DIMENSION"));
  });

  it("reconciles XOM, BKR, ERIE, STZ, KKR, ABNB, ARES, and BRK-B without approving unapproved concepts", () => {
    const xomFacts = companyfacts("0000034088");
    assert.ok(xomFacts);
    const predecessor = registrantIdentity("0000034088");
    assert.equal(reconcileCanonicalMetric({ metric: "annual_revenue", ticker: "XOM", identity: predecessor, companyfacts: xomFacts }).status, "ACCEPTED");
    assert.equal(reconcileCanonicalMetric({ metric: "net_income", ticker: "XOM", identity: predecessor, companyfacts: xomFacts }).selected?.value, 28844000000);
    assert.equal(reconcileCanonicalMetric({ metric: "annual_revenue", ticker: "XOM", identity: diagnosticIdentity("XOM"), companyfacts: xomFacts }).status, "CONFLICTING");

    const bkr = reconcileCanonicalMetric({
      metric: "annual_diluted_eps",
      ticker: "BKR",
      identity: diagnosticIdentity("BKR"),
      companyfacts: companyfacts("0001701605"),
      filingObservations: filing("filings/BKR-2025-12-31.htm", "BKR", "10-K", "2025-12-31"),
    });
    assert.equal(bkr.status, "REVIEW_REQUIRED");
    assert.equal(bkr.selected?.value, 2.6);
    assert.equal(bkr.scoringEligible, false);

    const erie = reconcileCanonicalMetric({
      metric: "annual_diluted_eps",
      ticker: "ERIE",
      identity: diagnosticIdentity("ERIE"),
      companyfacts: companyfacts("0000922621"),
      filingObservations: filing("filings/ERIE-2025-12-31.htm", "ERIE", "10-K", "2025-12-31"),
    });
    assert.equal(erie.selected?.value, 10.69);
    assert.equal(erie.scoringEligible, false);

    const stzObservations = filing("filings/STZ-2026-02-28.htm", "STZ", "10-K", "2026-02-28");
    const stz = reconcileCanonicalMetric({
      metric: "annual_diluted_eps",
      ticker: "STZ",
      identity: diagnosticIdentity("STZ"),
      companyfacts: companyfacts("0000016918"),
      filingObservations: stzObservations,
    });
    assert.equal(stz.selected?.value, 9.61);
    assert.ok(stz.rejectedAlternatives.some((row) => row.status === "WRONG_PERIOD" && row.observation.value === 1.16));

    const kkr = reconcileCanonicalMetric({
      metric: "annual_diluted_eps",
      ticker: "KKR",
      identity: diagnosticIdentity("KKR"),
      companyfacts: companyfacts("0001404912"),
      filingObservations: filing("filings/KKR-2025-12-31.htm", "KKR", "10-K", "2025-12-31"),
    });
    assert.equal(kkr.selected?.value, 2.34);

    const abnb = reconcileCanonicalMetric({
      metric: "annual_diluted_eps",
      ticker: "ABNB",
      identity: diagnosticIdentity("ABNB"),
      companyfacts: companyfacts("0001559720"),
      filingObservations: filing("filings/ABNB-2025-12-31.htm", "ABNB", "10-K", "2025-12-31"),
    });
    assert.notEqual(abnb.status, "ACCEPTED");
    assert.equal(abnb.scoringEligible, false);
    assert.ok(abnb.rejectedAlternatives.some((row) => row.observation.concept === "IncomeLossFromContinuingOperationsPerDilutedShare"));

    const aresObservations = filing("filings/ARES-2025-12-31.htm", "ARES", "10-K", "2025-12-31");
    const ares = reconcileCanonicalMetric({
      metric: "annual_diluted_eps",
      ticker: "ARES",
      identity: diagnosticIdentity("ARES"),
      companyfacts: companyfacts("0001176948"),
      filingObservations: aresObservations,
    });
    assert.notEqual(ares.status, "ACCEPTED");
    assert.ok(ares.rejectedAlternatives.some((row) => row.observation.value === 2.42 && row.observation.periodEnd === "2023-12-31"));
    assert.ok(aresObservations.some((row) => row.localName === "NetIncomeLossNetOfTaxPerOutstandingLimitedPartnershipUnitDiluted" && row.periodEnd === "2025-12-31" && row.numericValue === 1.71));

    const brkObservations = filing("filings/BRK-B-2025-12-31.htm", "BRK-B", "10-K", "2025-12-31");
    const brk = reconcileCanonicalMetric({
      metric: "annual_diluted_eps",
      ticker: "BRK-B",
      identity: diagnosticIdentity("BRK-B"),
      companyfacts: companyfacts("0001067983"),
      filingObservations: brkObservations,
    });
    assert.ok(brk.status === "MISSING" || brk.status === "UNAPPROVED_EQUIVALENCE");
    assert.equal(brk.selected, null);
    assert.equal(brk.scoringEligible, false);
    assert.equal(brkObservations.some((row) => row.localName === "EarningsPerShareDiluted"), false);
    assert.ok(brkObservations.some((row) => row.localName === "EarningsPerShareBasic" && row.numericValue === 31.04));
  });

  it("accepts a missing Companyfacts annual fact from an approved filing observation", () => {
    const observations = filing("filings/XOM-2025-12-31.htm", "XOM", "10-K", "2025-12-31", "2026-02-18");
    const result = reconcileCanonicalMetric({
      metric: "annual_revenue",
      ticker: "XOM",
      identity: registrantIdentity("0000034088"),
      companyfacts: { cik: 34088, facts: { "us-gaap": {} } },
      filingObservations: observations,
      latestAnnualPeriodEnd: "2025-12-31",
    });
    assert.equal(result.status, "ACCEPTED");
    assert.equal(result.source, "filing");
    assert.equal(result.selected?.value, 332238000000);
    assert.equal(result.scoringEligible, true);
  });
});

describe("Phase 3 negative guards and scoring consumers", () => {
  it("rejects wrong class, wrong unit, amendment conflicts, custom tags, and comparative misuse", () => {
    const wrongClass = reconcileCanonicalMetric({
      metric: "annual_diluted_eps",
      ticker: "V",
      identity: diagnosticIdentity("V"),
      filingObservations: filing("visa-10k-2026-09-30.htm", "V", "10-K", "2026-09-30").filter((row) => row.memberValues.includes("v:CommonClassB1Member")),
      latestAnnualPeriodEnd: "2026-09-30",
    });
    assert.equal(wrongClass.status, "WRONG_CLASS");
    assert.match(wrongClass.selectionReason, /class/i);

    const wrongUnit = reconcileCanonicalMetric({
      metric: "net_income",
      companyfacts: syntheticFacts({
        Revenues: { units: { USD: [{ start: "2025-01-01", end: "2025-12-31", val: 100, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "a" }] } },
        NetIncomeLoss: { units: { EUR: [{ start: "2025-01-01", end: "2025-12-31", val: 10, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "a" }] } },
      }),
    });
    const sharesUnit = reconcileCanonicalMetric({
      metric: "net_income",
      companyfacts: syntheticFacts({
        Revenues: { units: { USD: [{ start: "2025-01-01", end: "2025-12-31", val: 100, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "a" }] } },
        NetIncomeLoss: { units: { shares: [{ start: "2025-01-01", end: "2025-12-31", val: 10, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "a" }] } },
      }),
    });
    assert.equal(wrongUnit.status, "UNSUPPORTED_CONCEPT");
    assert.equal(wrongUnit.scoringEligible, false);
    assert.equal(wrongUnit.selected, null);
    assert.ok(wrongUnit.rejectedAlternatives.some((row) => row.observation.unit === "EUR" && /incompatible/.test(row.reason)));
    assert.equal(sharesUnit.status, "UNSUPPORTED_CONCEPT");
    assert.equal(sharesUnit.scoringEligible, false);
    assert.notEqual(sharesUnit.status, "ACCEPTED");
    assert.ok(sharesUnit.rejectedAlternatives.some((row) => /incompatible/.test(row.reason)));

    const amendment = reconcileCanonicalMetric({
      metric: "net_income",
      companyfacts: syntheticFacts({
        Revenues: { units: { USD: [{ start: "2025-01-01", end: "2025-12-31", val: 100, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "a" }] } },
        NetIncomeLoss: { units: { USD: [
          { start: "2025-01-01", end: "2025-12-31", val: 10, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "a" },
          { start: "2025-01-01", end: "2025-12-31", val: 12, filed: "2026-04-01", form: "10-K/A", fp: "FY", accn: "b" },
        ] } },
      }),
    });
    assert.equal(amendment.status, "CONFLICTING");
    assert.match(amendment.selectionReason, /amend/);

    const custom = reconcileCanonicalMetric({
      metric: "net_income",
      filingObservations: [{
        cik: "0000000001",
        ticker: "ZZ",
        listedSecurityClass: null,
        shareClassIdentifier: null,
        accession: "a",
        namespace: "acme",
        localName: "CustomIncome",
        qualifiedConcept: "acme:CustomIncome",
        standardConcept: false,
        issuerExtension: true,
        rawValue: "9",
        numericValue: 9,
        normalizationError: null,
        originalUnit: "USD",
        normalizedUnit: "USD",
        scale: 0,
        sign: null,
        decimals: "0",
        contextId: "c1",
        periodStart: "2025-01-01",
        periodEnd: "2025-12-31",
        instant: null,
        periodKind: "annual",
        entityIdentifier: "0000000001",
        explicitDimensions: [],
        typedDimensions: [],
        memberValues: [],
        rawContext: "<context/>",
        form: "10-K",
        filingDate: "2026-02-01",
        reportDate: "2025-12-31",
        filingUrl: null,
        sourceDocument: "custom.htm",
        extractedAt: "2026-12-26T00:00:00.000Z",
        parserVersion: "test",
        hidden: false,
        duplicate: false,
        conflict: false,
        scoringEligible: false,
        accountingStatus: "PENDING_ACCOUNTING_APPROVAL",
      }],
      latestAnnualPeriodEnd: "2025-12-31",
    });
    assert.equal(custom.status, "MISSING");
    assert.ok(custom.rejectedAlternatives.some((row) => row.status === "UNSUPPORTED_CONCEPT"));

    const comparative = reconcileCanonicalMetric({
      metric: "net_income",
      latestAnnualPeriodEnd: "2025-12-31",
      companyfacts: syntheticFacts({
        NetIncomeLoss: { units: { USD: [{ start: "2024-01-01", end: "2024-12-31", val: 8, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "a" }] } },
      }),
    });
    assert.equal(comparative.status, "STALE");
    assert.match(comparative.selectionReason, /older|comparative|stale/i);
  });

  it("keeps missing, stale, conflicting, and negative values distinct and blocks stale fallback", () => {
    const missing = reconcileCanonicalMetric({ metric: "net_income", companyfacts: { facts: {} } });
    const stale = reconcileCanonicalMetric({
      metric: "net_income",
      latestAnnualPeriodEnd: "2025-12-31",
      companyfacts: syntheticFacts({
        NetIncomeLoss: { units: { USD: [{ start: "2020-01-01", end: "2020-12-31", val: 4, filed: "2021-02-01", form: "10-K", fp: "FY", accn: "a" }] } },
      }),
    });
    const negative = reconcileCanonicalMetric({
      metric: "net_income",
      companyfacts: syntheticFacts({
        Revenues: { units: { USD: [{ start: "2025-01-01", end: "2025-12-31", val: 100, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "a" }] } },
        NetIncomeLoss: { units: { USD: [{ start: "2025-01-01", end: "2025-12-31", val: -5, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "a" }] } },
      }),
    });
    assert.equal(missing.status, "MISSING");
    assert.equal(stale.status, "STALE");
    assert.equal(negative.status, "ACCEPTED");
    assert.equal(negative.selected?.value, -5);
    assert.notEqual(missing.status, stale.status);

    const cat = companyfacts("0000018230");
    assert.ok(cat);
    const reconciliation = reconcileIssuerMetrics({ ticker: "CAT", companyfacts: cat });
    const staleFacts = [{ concept: "metric:net_margin", value: 0.2, validation_status: "valid", period_end: "2025-12-31" }, { concept: "metric:annual_revenue", value: 67589000000, validation_status: "valid", period_end: "2025-12-31" }];
    const gated = financialScoringInputs("CAT", staleFacts, { coverageGates: false, reconciliation });
    const ungated = financialScoringInputs("CAT", staleFacts, { coverageGates: false });
    assert.equal(ungated.netMargin, null);
    assert.equal(ungated.revenue, null);
    assert.equal(gated.netMargin, null);
    assert.equal(gated.revenue, 67589000000);
    const stock = scoreInputsFromStoredData({ ticker: "CAT", price: 10, facts: staleFacts, bars: [], coverageGates: false, reconciliation });
    const ranking = scoreInputsFromStoredData({ ticker: "CAT", price: 10, facts: staleFacts, bars: [], coverageGates: true, reconciliation });
    assert.equal(stock.netMargin, ranking.netMargin);
    assert.equal(stock.revenue, ranking.revenue);
    assert.equal(stock.netMargin, null);
  });

  it("feeds reconciliation into the existing metric builder without a second scoring pipeline", () => {
    const rows = metricRowsFromFacts(
      "CAT",
      companyfacts("0000018230"),
      { ticker: "CAT", cik: "0000018230", name: "Caterpillar", sector: null, industry: null, eligibleUs: true },
      "2026-12-26T00:00:00.000Z",
    );
    assert.equal(rows.find((row) => row.concept === "metric:annual_revenue")?.value, 67589000000);
    const incomeRow = rows.find((row) => row.concept === "metric:net_income");
    assert.equal(incomeRow?.value ?? null, null);
    assert.notEqual(incomeRow?.validation_status, "valid");
    const scoring = readFileSync(path.join(process.cwd(), "src", "lib", "scoring-inputs.ts"), "utf8");
    assert.equal(scoring.includes("inline-xbrl-parser"), false);
    const bundle = canonicalMetricBundle("CAT", companyfacts("0000018230"), { ticker: "CAT", cik: "0000018230", name: "Caterpillar", sector: null, industry: null, eligibleUs: true }, "2026-12-26T00:00:00.000Z");
    const stock = scoreInputsFromStoredData({ ticker: "CAT", price: 10, facts: rows, bars: [], coverageGates: false, reconciliation: bundle.reconciliation });
    const ranking = scoreInputsFromStoredData({ ticker: "CAT", price: 10, facts: rows, bars: [], coverageGates: true, reconciliation: bundle.reconciliation });
    assert.equal(stock.netMargin, null);
    assert.equal(ranking.netMargin, stock.netMargin);
    assert.equal(stock.revenue, 67589000000);
    assert.equal(ranking.revenue, stock.revenue);
  });

  it("does not recover current XOM annual facts from a predecessor filing", () => {
    const auditFacts = companyfacts("0002115436");
    assert.ok(auditFacts);
    const companyfactsOnly = reconcileCanonicalMetric({ metric: "annual_revenue", ticker: "XOM", companyfacts: auditFacts });
    const incomeOnly = reconcileCanonicalMetric({ metric: "net_income", ticker: "XOM", companyfacts: auditFacts });
    assert.equal(companyfactsOnly.status, "WRONG_PERIOD");
    assert.equal(incomeOnly.status, "WRONG_PERIOD");
    const observations = filing("filings/XOM-2025-12-31.htm", "XOM", "10-K", "2025-12-31", "2026-02-18");
    const rows = metricRowsFromFacts(
      "XOM",
      auditFacts,
      { ticker: "XOM", cik: "0002115436", name: "Exxon", sector: null, industry: null, eligibleUs: true },
      "2026-12-26T00:00:00.000Z",
      [],
      observations,
    );
    assert.equal(rows.find((row) => row.concept === "metric:annual_revenue" && row.validation_status === "valid")?.value ?? null, null);
    assert.equal(rows.find((row) => row.concept === "metric:net_income" && row.validation_status === "valid")?.value ?? null, null);
    const mixed = metricRowsFromFacts(
      "XOM",
      auditFacts,
      { ticker: "XOM", cik: "0000034088", name: "Exxon", sector: null, industry: null, eligibleUs: true },
      "2026-12-26T00:00:00.000Z",
      [],
      observations,
    );
    assert.equal(mixed.find((row) => row.concept === "metric:annual_revenue" && row.validation_status === "valid")?.value ?? null, null);
  });
});

describe("Phase 3 local S&P Companyfacts population", () => {
  it("reconciles available local Companyfacts fixtures without inventing missing issuers", () => {
    assert.equal(existsSync(AUDIT_CSV), true);
    const lines = readFileSync(AUDIT_CSV, "utf8").trim().split(/\r?\n/).slice(1);
    assert.equal(lines.length, 503);
    let available = 0;
    let missingFixture = 0;
    const statuses: Record<string, number> = {};
    const started = Date.now();
    for (const line of lines) {
      const cik = line.split(",")[2];
      const facts = companyfacts(cik);
      if (!facts) {
        missingFixture += 1;
        continue;
      }
      available += 1;
      const income = reconcileCanonicalMetric({ metric: "net_income", ticker: line.split(",")[0], companyfacts: facts });
      statuses[income.status] = (statuses[income.status] ?? 0) + 1;
      assert.notEqual(income.status, undefined);
      if (income.status !== "ACCEPTED") assert.equal(income.scoringEligible, false);
    }
    const elapsed = Date.now() - started;
    assert.equal(available + missingFixture, 503);
    assert.ok(available > 0);
    console.log(JSON.stringify({ population: 503, available, missingFixture, statuses, elapsedMs: elapsed }));
  });
});
