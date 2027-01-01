import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { reconciliationAllowsScoring } from "./canonical-reconciliation";
import { persistParsedFilingEvidence, reconcilePersistedEvidence } from "./filing-evidence-persistence";
import { parseInlineXbrlFiling } from "./inline-xbrl-parser";
import { IsolatedMarketStore } from "./isolated-market-store";
import { canonicalMetricBundle } from "./on-demand-sec";
import { financialScoringInputs, scoreInputsFromStoredData } from "./scoring-inputs";
import {
  classFactCompatibility,
  filingObservationMatchesIssuer,
  resolveSecurityIdentity,
  unverifiedIdentity,
} from "./security-identity";
import { loadPublishedUniverse } from "./universe-membership";
import { XBRL_PARSER_VERSION } from "./xbrl-observation";
import { decideFilingFallback } from "./filing-acquisition";

const PHASE1 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase1");
const PHASE2 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase2");
const PHASE3 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase3");
const AUDIT_CACHE = "C:\\Users\\Admin\\assetscore-x533-prod-integrate\\.audit-sec\\companyfacts";
const AUDIT_CSV = "C:\\Users\\Admin\\assetscore-m5-live-data-coverage-41\\docs\\m5-live-data-coverage-41\\sp500-missing-data-audit.csv";
const RETRIEVED = "2026-12-26T00:00:00.000Z";
const OUTSIDE = ["AES", "ALAB", "ALNY", "ARE", "ARM", "ASML", "CCEP", "CRWV", "FER", "MELI", "MOS", "MSTR", "NBIS", "PDD", "RKLB", "SHOP", "SPCX", "TECH", "TRI"];

function companyfacts(cik: string) {
  const local = [
    path.join(PHASE3, "companyfacts", `${cik}.json`),
    path.join(PHASE2, "companyfacts", `${cik}.json`),
    path.join(PHASE1, "companyfacts", `${cik}.json`),
    path.join(AUDIT_CACHE, `${cik}.json`),
  ].find((file) => existsSync(file));
  return local ? JSON.parse(readFileSync(local, "utf8")) : null;
}

function identity(ticker: string, cik: string, name = ticker) {
  return { ticker, cik, name, sector: null, industry: null, eligibleUs: true };
}

function parseXom(cik: string) {
  const html = readFileSync(path.join(PHASE1, "filings", "XOM-2025-12-31.htm"), "utf8");
  return {
    html,
    observations: parseInlineXbrlFiling({
      html,
      ticker: "XOM",
      cik,
      form: "10-K",
      reportDate: "2025-12-31",
      filingDate: "2026-02-18",
      accession: "0000034088-26-000045",
      sourceDocument: "xom-20251231.htm",
      extractedAt: RETRIEVED,
    }).observations,
  };
}

function consumers(ticker: string, rows: ReturnType<typeof canonicalMetricBundle>["rows"], reconciliation: ReturnType<typeof canonicalMetricBundle>["reconciliation"]) {
  return {
    stock: scoreInputsFromStoredData({ ticker, price: 10, facts: rows, bars: [], coverageGates: true, reconciliation }),
    ranking: scoreInputsFromStoredData({ ticker, price: 10, facts: rows, bars: [], coverageGates: true, reconciliation }),
    onDemand: scoreInputsFromStoredData({ ticker, price: 10, facts: rows, bars: [], coverageGates: false, reconciliation }),
    shared: financialScoringInputs(ticker, rows, { coverageGates: false, reconciliation }),
  };
}

describe("Phase 6 issuer identity", () => {
  it("accepts a matching ticker and CIK and rejects conflicting or incomplete identity", () => {
    assert.equal(resolveSecurityIdentity("V", "0001403161").validationStatus, "verified");
    assert.equal(resolveSecurityIdentity("V", "0000000001").validationStatus, "conflicting");
    assert.equal(resolveSecurityIdentity("XOM", "0002115436").validationStatus, "verified");
    assert.equal(resolveSecurityIdentity("XOM", "0000034088").validationStatus, "conflicting");
    assert.equal(unverifiedIdentity("ZZZZ", null).validationStatus, "unverified");
    assert.equal(resolveSecurityIdentity("ZZZZ", "0000000001").cik, "0000000001");
  });

  it("rejects a filing whose entity CIK belongs to another registrant", () => {
    const parsed = parseXom("0002115436");
    assert.equal(parsed.observations.some((row) => row.entityIdentifier === "0000034088"), true);
    assert.equal(parsed.observations.every((row) => filingObservationMatchesIssuer(row, "0002115436")), false);
    assert.equal(parsed.observations.some((row) => filingObservationMatchesIssuer(row, "0000034088")), true);
    const auditFacts = companyfacts("0002115436");
    assert.ok(auditFacts);
    const bundle = canonicalMetricBundle("XOM", auditFacts, identity("XOM", "0002115436", "ExxonMobil Holdings Corporation"), RETRIEVED, [], parsed.observations);
    assert.equal(bundle.identityStatus, "verified");
    assert.notEqual(bundle.reconciliation.find((row) => row.metric === "annual_revenue")?.status, "ACCEPTED");
    assert.match(bundle.reconciliation.find((row) => row.metric === "annual_revenue")?.selectionReason ?? "", /period|issuer|missing|suitable/i);
    const scored = consumers("XOM", bundle.rows, bundle.reconciliation);
    for (const surface of Object.values(scored)) assert.equal(surface.revenue, null);
  });

  it("keeps class mismatch and multi-class facts out of scoring", () => {
    const visa = resolveSecurityIdentity("V", "0001403161");
    assert.equal(visa.classScope, "multi_class");
    assert.equal(classFactCompatibility(visa, { concept: "EarningsPerShareDiluted", dimensions: ["us-gaap:CommonClassBMember"] }).status, "WRONG_CLASS");
    assert.equal(classFactCompatibility(visa, { concept: "shares_outstanding", undimensioned: true }).status, "WRONG_DIMENSION");
    const similarName = resolveSecurityIdentity("XOM", "0000034088");
    assert.equal(similarName.validationStatus, "conflicting");
    assert.equal(similarName.cik, "0000034088");
    assert.notEqual(similarName.cik, resolveSecurityIdentity("XOM").cik);
  });
});

describe("Phase 6 persisted filing evidence", () => {
  it("persists matching evidence idempotently and reconciles it without reparsing", () => {
    const store = new IsolatedMarketStore();
    const parsed = parseXom("0000034088");
    const first = persistParsedFilingEvidence({
      store,
      ticker: "XOM",
      issuerCik: "0000034088",
      accession: "0000034088-26-000045",
      document: "xom-20251231.htm",
      form: "10-K",
      filingDate: "2026-02-18",
      reportDate: "2025-12-31",
      html: parsed.html,
      observations: parsed.observations,
      storedAt: RETRIEVED,
    });
    const second = persistParsedFilingEvidence({
      store,
      ticker: "XOM",
      issuerCik: "0000034088",
      accession: "0000034088-26-000045",
      document: "xom-20251231.htm",
      form: "10-K",
      filingDate: "2026-02-18",
      reportDate: "2025-12-31",
      html: parsed.html,
      observations: parsed.observations,
      storedAt: RETRIEVED,
    });
    assert.equal(first.outcome, "inserted");
    assert.equal(second.outcome, "unchanged_identical");
    assert.equal(store.getFilingEvidence("0000034088").length, 1);
    const facts = companyfacts("0000034088");
    assert.ok(facts);
    const current = reconcilePersistedEvidence({
      store,
      ticker: "XOM",
      identity: identity("XOM", "0002115436", "ExxonMobil Holdings Corp"),
      companyfacts: companyfacts("0002115436"),
      retrievedAt: RETRIEVED,
    });
    assert.notEqual(current.reconciliation.find((row) => row.metric === "annual_revenue")?.status, "ACCEPTED");
    const predecessor = reconcilePersistedEvidence({
      store,
      ticker: "PRED",
      identity: identity("PRED", "0000034088", "Exxon Mobil Corporation"),
      companyfacts: facts,
      retrievedAt: RETRIEVED,
    });
    assert.equal(predecessor.reconciliation.find((row) => row.metric === "annual_revenue")?.status, "ACCEPTED");
    const scored = consumers("PRED", predecessor.rows, predecessor.reconciliation);
    assert.equal(scored.stock.revenue, scored.shared.revenue);
    assert.equal(scored.ranking.netMargin, scored.onDemand.netMargin);
  });

  it("refuses to persist mismatched issuer evidence and does not revive rejected metrics", () => {
    const store = new IsolatedMarketStore();
    const parsed = parseXom("0002115436");
    const rejected = persistParsedFilingEvidence({
      store,
      ticker: "XOM",
      issuerCik: "0002115436",
      accession: "0000034088-26-000045",
      document: "xom-20251231.htm",
      form: "10-K",
      filingDate: "2026-02-18",
      reportDate: "2025-12-31",
      html: parsed.html,
      observations: parsed.observations,
      storedAt: RETRIEVED,
    });
    assert.equal(rejected.outcome, "rejected_identity");
    assert.equal(store.getFilingEvidence("0002115436").length, 0);
    const facts = companyfacts("0002115436");
    assert.ok(facts);
    const bundle = reconcilePersistedEvidence({
      store,
      ticker: "XOM",
      identity: identity("XOM", "0002115436"),
      companyfacts: facts,
      retrievedAt: RETRIEVED,
    });
    const stale = [{ concept: "metric:annual_revenue", value: 1, validation_status: "valid", period_end: "2025-12-31" }];
    assert.equal(financialScoringInputs("XOM", stale, { coverageGates: false, reconciliation: bundle.reconciliation }).revenue, null);
  });

  it("preserves an amendment as separate evidence and ignores a different parser version", () => {
    const store = new IsolatedMarketStore();
    const parsed = parseXom("0000034088");
    persistParsedFilingEvidence({
      store,
      ticker: "XOM",
      issuerCik: "0000034088",
      accession: "0000034088-26-000045",
      document: "xom-20251231.htm",
      form: "10-K",
      filingDate: "2026-02-18",
      reportDate: "2025-12-31",
      html: parsed.html,
      observations: parsed.observations,
      storedAt: RETRIEVED,
    });
    persistParsedFilingEvidence({
      store,
      ticker: "XOM",
      issuerCik: "0000034088",
      accession: "0000034088-26-000099",
      document: "xom-20251231a.htm",
      form: "10-K/A",
      filingDate: "2026-03-01",
      reportDate: "2025-12-31",
      html: `${parsed.html}\n`,
      observations: parsed.observations,
      storedAt: RETRIEVED,
    });
    persistParsedFilingEvidence({
      store,
      ticker: "XOM",
      issuerCik: "0000034088",
      accession: "0000034088-26-000045",
      document: "xom-20251231.htm",
      form: "10-K",
      filingDate: "2026-02-18",
      reportDate: "2025-12-31",
      html: parsed.html,
      observations: parsed.observations,
      parserVersion: "m5-phase6-other-parser",
      storedAt: RETRIEVED,
    });
    assert.equal(store.getFilingEvidence("0000034088").length, 3);
    assert.equal(store.getFilingEvidence("0000034088", XBRL_PARSER_VERSION).length, 2);
    assert.equal(store.getFilingEvidence("0000034088", "m5-phase6-other-parser").length, 1);
  });

  it("keeps Visa review-required class facts non-scoring after persistence", () => {
    const store = new IsolatedMarketStore();
    const html = readFileSync(path.join(PHASE1, "visa-10k-2026-09-30.htm"), "utf8");
    const observations = parseInlineXbrlFiling({
      html,
      ticker: "V",
      cik: "0001403161",
      identity: resolveSecurityIdentity("V", "0001403161"),
      form: "10-K",
      reportDate: "2026-09-30",
      filingDate: "2026-11-05",
      accession: "0001403161-26-000134",
      sourceDocument: "v-20260930.htm",
      extractedAt: RETRIEVED,
    }).observations;
    const persisted = persistParsedFilingEvidence({
      store,
      ticker: "V",
      issuerCik: "0001403161",
      accession: "0001403161-26-000134",
      document: "v-20260930.htm",
      form: "10-K",
      filingDate: "2026-11-05",
      reportDate: "2026-09-30",
      html,
      observations,
      storedAt: RETRIEVED,
    });
    assert.equal(persisted.outcome, "inserted");
    const facts = companyfacts("0001403161");
    assert.ok(facts);
    const bundle = reconcilePersistedEvidence({
      store,
      ticker: "V",
      identity: identity("V", "0001403161", "Visa Inc."),
      companyfacts: facts,
      retrievedAt: RETRIEVED,
    });
    const shares = bundle.reconciliation.find((row) => row.metric === "shares_outstanding");
    assert.equal(shares?.status, "REVIEW_REQUIRED");
    assert.equal(shares?.selected?.value, 1724473215);
    assert.equal(reconciliationAllowsScoring(shares!), false);
    assert.equal(consumers("V", bundle.rows, bundle.reconciliation).stock.shares, null);
  });
});

describe("Phase 6 coverage decision matrix", () => {
  it("classifies the 503 audit population and keeps the 19 outside issuers separate", () => {
    const lines = readFileSync(AUDIT_CSV, "utf8").trim().split(/\r?\n/).slice(1);
    assert.equal(lines.length, 503);
    const matrix = {
      acceptedCompanyfacts: 0,
      filingFallbackUnverified: 0,
      reviewRequired: 0,
      conflictingIdentity: 0,
      missingFixture: 0,
    };
    const metrics: Record<string, Record<string, number>> = {};
    for (const line of lines) {
      const [ticker, , cik] = line.split(",");
      const facts = companyfacts(cik);
      if (!facts) {
        matrix.missingFixture += 1;
        continue;
      }
      const bundle = canonicalMetricBundle(ticker, facts, identity(ticker, cik), RETRIEVED);
      if (bundle.identityStatus === "conflicting") matrix.conflictingIdentity += 1;
      for (const row of bundle.reconciliation) {
        metrics[row.metric] ??= {};
        const bucket = bundle.identityStatus === "conflicting"
          ? "conflicting_identity"
          : row.status === "ACCEPTED" && row.scoringEligible
            ? "accepted_companyfacts"
            : row.status === "UNAPPROVED_EQUIVALENCE" || row.status === "REVIEW_REQUIRED"
              ? "review_required"
              : row.status === "MISSING"
                ? "no_suitable_source"
                : "other_rejection";
        metrics[row.metric][bucket] = (metrics[row.metric][bucket] ?? 0) + 1;
      }
      const decision = decideFilingFallback(bundle.reconciliation);
      if (bundle.identityStatus === "conflicting") {
        // Counted only in conflictingIdentity so issuer categories stay exclusive.
      } else if (decision.needed) matrix.filingFallbackUnverified += 1;
      else if (/review required/.test(decision.reason)) matrix.reviewRequired += 1;
      else matrix.acceptedCompanyfacts += 1;
    }
    const universe = loadPublishedUniverse();
    assert.equal(universe.length, 518);
    const auditTickers = new Set(lines.map((line) => line.split(",")[0]));
    const outside = universe.map((row) => row.symbol).filter((ticker) => !auditTickers.has(ticker)).sort();
    assert.deepEqual(outside, [...OUTSIDE].sort());
    assert.equal(matrix.missingFixture, 0);
    assert.equal(matrix.acceptedCompanyfacts + matrix.filingFallbackUnverified + matrix.reviewRequired + matrix.conflictingIdentity + matrix.missingFixture, 503);
    console.log(JSON.stringify({ auditPopulation: 503, universePopulation: 518, outsideAudit: outside.length, matrix, metrics, outside }));
  });
});
