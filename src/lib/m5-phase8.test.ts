import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { substitutionApproved } from "./accounting-boundaries";
import { reconcileCanonicalMetric, reconciliationAllowsScoring } from "./canonical-reconciliation";
import { persistParsedFilingEvidence, reconcilePersistedEvidence } from "./filing-evidence-persistence";
import { decideFilingFallback } from "./filing-acquisition";
import { parseInlineXbrlFiling } from "./inline-xbrl-parser";
import { IsolatedMarketStore } from "./isolated-market-store";
import {
  CONTINUITY_CASES,
  continuityAllowsFactTransfer,
  observationContinuityDecision,
  successionForCik,
} from "./issuer-succession";
import { canonicalMetricBundle } from "./on-demand-sec";
import { financialScoringInputs, scoreInputsFromStoredData } from "./scoring-inputs";
import {
  DIAGNOSTIC_SECURITY_IDENTITIES,
  classFactCompatibility,
  diagnosticIdentity,
  registrantIdentity,
  resolveSecurityIdentity,
} from "./security-identity";
import { loadPublishedUniverse } from "./universe-membership";

const PHASE1 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase1");
const PHASE2 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase2");
const PHASE3 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase3");
const AUDIT_SEC = "C:\\Users\\Admin\\assetscore-x533-prod-integrate\\.audit-sec";
const AUDIT_CACHE = path.join(AUDIT_SEC, "companyfacts");
const AUDIT_CSV = "C:\\Users\\Admin\\assetscore-m5-live-data-coverage-41\\docs\\m5-live-data-coverage-41\\sp500-missing-data-audit.csv";
const OTHERLISTED = "C:\\Users\\Admin\\assetscore-m5-coverage-architecture-40\\docs\\m5-coverage-architecture-40\\inputs\\otherlisted.txt";
const NASDAQLISTED = "C:\\Users\\Admin\\assetscore-m5-coverage-architecture-40\\docs\\m5-coverage-architecture-40\\inputs\\nasdaqlisted.txt";
const DIAGNOSTIC_518 = "C:\\Users\\Admin\\assetscore-m5-coverage-architecture-40\\docs\\m5-coverage-architecture-40\\coverage-diagnostic-518-internal.csv";
const RETRIEVED = "2026-12-26T00:00:00.000Z";
const OUTSIDE = ["AES", "ALAB", "ALNY", "ARE", "ARM", "ASML", "CCEP", "CRWV", "FER", "MELI", "MOS", "MSTR", "NBIS", "PDD", "RKLB", "SHOP", "SPCX", "TECH", "TRI"] as const;
const AUDIT_ONLY = ["LNG", "RKT", "ROIV", "SN"];
const OUTSIDE_CIK: Record<(typeof OUTSIDE)[number], string> = {
  AES: "0000874761",
  ALAB: "0001736297",
  ALNY: "0001178670",
  ARE: "0001035443",
  ARM: "0001973239",
  ASML: "0000937966",
  CCEP: "0001650107",
  CRWV: "0001769628",
  FER: "0001468522",
  MELI: "0001099590",
  MOS: "0001285785",
  MSTR: "0001050446",
  NBIS: "0001513845",
  PDD: "0001737806",
  RKLB: "0001819994",
  SHOP: "0001594805",
  SPCX: "0001181412",
  TECH: "0000842023",
  TRI: "0001075124",
};

function companyfacts(cik: string) {
  const local = [
    path.join(PHASE3, "companyfacts", `${cik}.json`),
    path.join(PHASE2, "companyfacts", `${cik}.json`),
    path.join(PHASE1, "companyfacts", `${cik}.json`),
    path.join(AUDIT_CACHE, `${cik}.json`),
  ].find((file) => existsSync(file));
  return local ? JSON.parse(readFileSync(local, "utf8")) : null;
}

function submissions(cik: string) {
  const file = path.join(AUDIT_SEC, `submissions-${cik}.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as {
    cik: string;
    name: string;
    tickers: string[];
    exchanges: string[];
    ein?: string;
    filings: { recent: { accessionNumber: string[]; form: string[]; filingDate: string[]; primaryDocument: string[] } };
  } : null;
}

function identity(ticker: string, cik: string, name = ticker) {
  return { ticker, cik, name, sector: null, industry: null, eligibleUs: true };
}

function consumers(ticker: string, rows: ReturnType<typeof canonicalMetricBundle>["rows"], reconciliation: ReturnType<typeof canonicalMetricBundle>["reconciliation"]) {
  return {
    stock: scoreInputsFromStoredData({ ticker, price: 10, facts: rows, bars: [], coverageGates: true, reconciliation }),
    ranking: scoreInputsFromStoredData({ ticker, price: 10, facts: rows, bars: [], coverageGates: true, reconciliation }),
    onDemand: scoreInputsFromStoredData({ ticker, price: 10, facts: rows, bars: [], coverageGates: false, reconciliation }),
    shared: financialScoringInputs(ticker, rows, { coverageGates: false, reconciliation }),
  };
}

function parseXom() {
  const html = readFileSync(path.join(PHASE1, "filings", "XOM-2025-12-31.htm"), "utf8");
  return parseInlineXbrlFiling({
    html,
    ticker: "XOM",
    cik: "0002115436",
    identity: resolveSecurityIdentity("XOM", "0002115436"),
    form: "10-K",
    reportDate: "2025-12-31",
    filingDate: "2026-02-18",
    accession: "0000034088-26-000045",
    sourceDocument: "xom-20251231.htm",
    extractedAt: RETRIEVED,
  }).observations;
}

function listingIndex() {
  const rows = new Map<string, { name: string; source: string }>();
  for (const line of readFileSync(OTHERLISTED, "utf8").split(/\r?\n/).slice(1)) {
    const [symbol, name] = line.split("|");
    if (symbol && name) rows.set(symbol.trim(), { name: name.trim(), source: "otherlisted.txt" });
  }
  for (const line of readFileSync(NASDAQLISTED, "utf8").split(/\r?\n/).slice(1)) {
    const [symbol, name] = line.split("|");
    if (symbol && name) rows.set(symbol.trim(), { name: name.trim(), source: "nasdaqlisted.txt" });
  }
  return rows;
}

function listingFlags(securityName: string | null) {
  const name = securityName ?? "";
  return {
    fundOrPreferred: /\bETF\b|\bFund\b|Closed[- ]End|\bPreferred\b|\bWarrants?\b|\bRights?\b|\bUnits?\b/i.test(name),
    depositaryOrRegistry: /Depositary|Registry/i.test(name),
    foreignOrdinaryOrSubordinate: /Ordinary Shares|Subordinate Voting|Common Shares/i.test(name),
  };
}

function recentDelisting(forms: string[], dates: string[]) {
  return forms.some((form, index) => ["25-NSE", "25", "15-12G", "15-15D"].includes(form) && String(dates[index] ?? "") >= "2026-12-01");
}

describe("Phase 8 current XOM listed-security identity", () => {
  it("identifies current XOM, the predecessor, and the unresolved listed class separately", () => {
    const holdings = submissions("0002115436");
    const predecessor = submissions("0000034088");
    assert.ok(holdings);
    assert.ok(predecessor);
    assert.equal(holdings.cik, "0002115436");
    assert.equal(holdings.name, "ExxonMobil Holdings Corp");
    assert.deepEqual(holdings.tickers, ["XOM"]);
    assert.deepEqual(holdings.exchanges, ["NYSE"]);
    assert.equal(holdings.ein, "414104094");
    assert.equal(holdings.filings.recent.form.includes("10-K"), false);
    assert.equal(holdings.filings.recent.accessionNumber.includes("0001193125-26-291990"), true);
    assert.equal(holdings.filings.recent.accessionNumber.includes("0002115436-26-000020"), true);
    assert.equal(predecessor.cik, "0000034088");
    assert.equal(predecessor.name, "EXXON MOBIL CORP");
    assert.deepEqual(predecessor.tickers, []);
    assert.equal(predecessor.ein, "135409005");
    assert.equal(predecessor.filings.recent.accessionNumber.includes("0000034088-26-000045"), true);
    assert.equal(predecessor.filings.recent.form.includes("25-NSE"), true);

    const listing = readFileSync(OTHERLISTED, "utf8").split(/\r?\n/).find((line) => line.startsWith("XOM|"));
    assert.equal(listing?.includes("ExxonMobil Holdings Corporation Common Stock"), true);
    assert.equal(listing?.includes("|N|"), true);

    const current = resolveSecurityIdentity("XOM");
    assert.equal(current.cik, "0002115436");
    assert.equal(current.exchange, "NYSE");
    assert.equal(current.listedSecurityClass, "Common Stock");
    assert.equal(current.securityType, "common_stock");
    assert.equal(current.classScope, "unknown");
    assert.equal(current.shareClassIdentifier, null);
    assert.equal(classFactCompatibility(current, { concept: "shares_outstanding" }).status, "UNVERIFIED");
    assert.equal(registrantIdentity("0000034088")?.registrantName, "Exxon Mobil Corporation");
    assert.equal(registrantIdentity("0000034088")?.currentListedTicker, null);
    assert.equal(registrantIdentity("0002115436")?.currentListedTicker, "XOM");
    assert.equal(successionForCik("0002115436")?.predecessorCik, "0000034088");
    assert.equal(successionForCik("0000034088")?.successorCik, "0002115436");
    assert.equal(successionForCik("0002115436")?.legalEffectiveDate, null);
    assert.equal(successionForCik("0002115436")?.factTransferApproved, false);
  });

  it("rejects the predecessor filing and predecessor accession facts for current XOM", () => {
    const observations = parseXom();
    assert.equal(observations.some((row) => row.entityIdentifier === "0000034088"), true);
    const holdingsFacts = companyfacts("0002115436") as { cik?: string | number; facts?: { "us-gaap"?: Record<string, { units?: Record<string, Array<Record<string, unknown>>> }> } };
    assert.ok(holdingsFacts);
    const injected = structuredClone(holdingsFacts);
    injected.facts ??= {};
    injected.facts["us-gaap"] ??= {};
    injected.facts["us-gaap"].Revenues = {
      units: {
        USD: [{
          start: "2025-01-01",
          end: "2025-12-31",
          val: 1,
          accn: "0000034088-26-000045",
          fy: 2025,
          fp: "FY",
          form: "10-K",
          filed: "2026-02-18",
        }],
      },
    };
    const leaked = reconcileCanonicalMetric({
      metric: "annual_revenue",
      ticker: "XOM",
      identity: resolveSecurityIdentity("XOM", "0002115436"),
      companyfacts: injected,
    });
    assert.notEqual(leaked.status, "ACCEPTED");
    assert.equal(leaked.scoringEligible, false);
    assert.equal(leaked.rejectedAlternatives.some((row) => /predecessor or successor|accession belongs/.test(row.reason)), true);

    const bundle = canonicalMetricBundle("XOM", holdingsFacts, identity("XOM", "0002115436", "ExxonMobil Holdings Corp"), RETRIEVED, [], observations);
    const revenue = bundle.reconciliation.find((row) => row.metric === "annual_revenue");
    assert.equal(reconciliationAllowsScoring(revenue!), false);
    const scored = consumers("XOM", bundle.rows, bundle.reconciliation);
    for (const surface of Object.values(scored)) {
      assert.equal(surface.revenue, null);
      assert.equal(surface.shares, null);
    }

    const predecessorFacts = companyfacts("0000034088");
    assert.ok(predecessorFacts);
    const predecessorAccepted = reconcileCanonicalMetric({
      metric: "annual_revenue",
      ticker: "PRED",
      identity: registrantIdentity("0000034088"),
      companyfacts: predecessorFacts,
    });
    assert.equal(predecessorAccepted.status, "ACCEPTED");
  });

  it("does not treat similar names or wrong CIKs as current XOM and leaves unrelated mappings unchanged", () => {
    assert.equal(resolveSecurityIdentity("XOM", "0000034088").validationStatus, "conflicting");
    const predecessorFacts = companyfacts("0000034088");
    const mismatched = canonicalMetricBundle("XOM", predecessorFacts, identity("XOM", "0002115436", "Exxon Mobil Corporation"), RETRIEVED);
    assert.equal(mismatched.reconciliation.find((row) => row.metric === "annual_revenue")?.status, "CONFLICTING");
    const expected = {
      V: "0001403161",
      STZ: "0000016918",
      KKR: "0001404912",
      ABNB: "0001559720",
      ARES: "0001176948",
      "BRK-B": "0001067983",
      BKR: "0001701605",
      ERIE: "0000922621",
    } as const;
    for (const [ticker, cik] of Object.entries(expected)) {
      assert.equal(resolveSecurityIdentity(ticker).cik, cik);
    }
    assert.equal(DIAGNOSTIC_SECURITY_IDENTITIES.length, 9);
    assert.equal(diagnosticIdentity("V")?.shareClassIdentifier, "us-gaap:CommonClassAMember");
  });
});

describe("Phase 8 predecessor and successor continuity", () => {
  it("classifies every continuity case and refuses fact transfer without an approved basis", () => {
    assert.equal(CONTINUITY_CASES.length, 12);
    for (const row of CONTINUITY_CASES) {
      assert.ok(["CONTINUITY_SUPPORTED", "CONTINUITY_NOT_SUPPORTED", "ACCOUNTING_REVIEW_REQUIRED", "INSUFFICIENT_EVIDENCE"].includes(row.classification));
      assert.notEqual(row.classification, "CONTINUITY_SUPPORTED");
    }
    assert.equal(continuityAllowsFactTransfer("0000034088", "0002115436"), false);
    assert.equal(substitutionApproved("predecessor_fact_transfer_without_approved_continuity"), false);
    const blocked = observationContinuityDecision({
      issuerCik: "0002115436",
      accession: "0000034088-26-000045",
      entityCik: "0000034088",
    });
    assert.equal(blocked.allowed, false);
    const own = observationContinuityDecision({
      issuerCik: "0002115436",
      accession: "0002115436-26-000020",
      entityCik: "0002115436",
    });
    assert.equal(own.allowed, true);
    const agent = observationContinuityDecision({
      issuerCik: "0001403161",
      accession: "0001193125-26-000001",
      entityCik: "0001403161",
    });
    assert.equal(agent.allowed, true);
  });

  it("enforces continuity at persisted-evidence reconciliation time", () => {
    const store = new IsolatedMarketStore();
    const html = readFileSync(path.join(PHASE1, "filings", "XOM-2025-12-31.htm"), "utf8");
    const observations = parseXom();
    const rejected = persistParsedFilingEvidence({
      store,
      ticker: "XOM",
      issuerCik: "0002115436",
      accession: "0000034088-26-000045",
      document: "xom-20251231.htm",
      form: "10-K",
      filingDate: "2026-02-18",
      reportDate: "2025-12-31",
      html,
      observations,
      storedAt: RETRIEVED,
    });
    assert.equal(rejected.outcome, "rejected_identity");
    assert.equal(store.rawFilingDocuments.size, 0);

    const predecessorStore = new IsolatedMarketStore();
    const persisted = persistParsedFilingEvidence({
      store: predecessorStore,
      ticker: "PRED",
      issuerCik: "0000034088",
      accession: "0000034088-26-000045",
      document: "xom-20251231.htm",
      form: "10-K",
      filingDate: "2026-02-18",
      reportDate: "2025-12-31",
      html,
      observations,
      storedAt: RETRIEVED,
    });
    assert.equal(persisted.outcome, "inserted");
    assert.equal(predecessorStore.rawFilingDocuments.size, 1);
    assert.equal(predecessorStore.filingEvidence.size, 1);
    const raw = [...predecessorStore.rawFilingDocuments.values()][0];
    assert.equal(raw?.html, html);
    assert.equal("observations" in (raw ?? {}), false);

    const holdingsFacts = companyfacts("0002115436");
    const current = reconcilePersistedEvidence({
      store: predecessorStore,
      ticker: "XOM",
      identity: identity("XOM", "0002115436", "ExxonMobil Holdings Corp"),
      companyfacts: holdingsFacts,
      retrievedAt: RETRIEVED,
    });
    assert.equal(reconciliationAllowsScoring(current.reconciliation.find((row) => row.metric === "annual_revenue")!), false);
  });
});

describe("Phase 8 outside-audit and universe reconciliation", () => {
  it("validates the 19 outside members and keeps the 503-row audit classification unchanged", () => {
    const lines = readFileSync(AUDIT_CSV, "utf8").trim().split(/\r?\n/).slice(1);
    assert.equal(lines.length, 503);
    const auditTickers = lines.map((line) => line.split(",")[0] ?? "");
    const auditCiks = lines.map((line) => line.split(",")[2] ?? "");
    const cikCounts = new Map<string, string[]>();
    for (const line of lines) {
      const [ticker, , cik] = line.split(",");
      cikCounts.set(cik, [...(cikCounts.get(cik) ?? []), ticker]);
    }
    assert.equal(new Set(auditCiks).size, 500);
    assert.deepEqual([...cikCounts.entries()].filter(([, tickers]) => tickers.length > 1), [
      ["0001652044", ["GOOGL", "GOOG"]],
      ["0001754301", ["FOXA", "FOX"]],
      ["0001564708", ["NWSA", "NWS"]],
    ]);

    const issuer = { acceptedCompanyfacts: 0, filingFallback: 0, reviewRequired: 0, conflictingIdentity: 0, missingFixture: 0 };
    const metrics: Record<string, Record<string, number>> = {};
    for (const line of lines) {
      const [ticker, , cik] = line.split(",");
      const facts = companyfacts(cik);
      if (!facts) {
        issuer.missingFixture += 1;
        continue;
      }
      const bundle = canonicalMetricBundle(ticker, facts, identity(ticker, cik), RETRIEVED);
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
      if (bundle.identityStatus === "conflicting") {
        issuer.conflictingIdentity += 1;
        continue;
      }
      const decision = decideFilingFallback(bundle.reconciliation);
      if (decision.needed) issuer.filingFallback += 1;
      else if (/review required/.test(decision.reason)) issuer.reviewRequired += 1;
      else issuer.acceptedCompanyfacts += 1;
    }
    assert.equal(issuer.acceptedCompanyfacts + issuer.filingFallback + issuer.reviewRequired + issuer.conflictingIdentity + issuer.missingFixture, 503);
    assert.equal(issuer.acceptedCompanyfacts, 417);
    assert.equal(issuer.filingFallback, 49);
    assert.equal(issuer.reviewRequired, 37);
    assert.equal(metrics.annual_revenue.accepted_companyfacts, 497);

    const universe = loadPublishedUniverse();
    assert.equal(universe.length, 518);
    const published = JSON.parse(readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8")) as {
      universe: Array<{ symbol: string; name: string }>;
    };
    const listings = listingIndex();
    const diagnostic = new Map(readFileSync(DIAGNOSTIC_518, "utf8").trim().split(/\r?\n/).slice(1).map((line) => {
      const [ticker, cik, name] = line.split(",");
      return [ticker, { cik, name }];
    }));
    const tickers = JSON.parse(readFileSync(path.join(AUDIT_SEC, "company_tickers.json"), "utf8")) as Record<string, { cik_str: number; ticker: string; title: string }>;
    const tickerMap = new Map(Object.values(tickers).map((row) => [row.ticker, row]));
    const auditSet = new Set(auditTickers);
    const outside = universe.filter((row) => !auditSet.has(row.symbol)).map((row) => row.symbol).sort();
    assert.deepEqual(outside, [...OUTSIDE].sort());

    const outsideReport = OUTSIDE.map((ticker) => {
      const cik = OUTSIDE_CIK[ticker];
      const member = published.universe.find((row) => row.symbol === ticker);
      const facts = companyfacts(cik);
      const filing = submissions(cik);
      const listing = listings.get(ticker) ?? null;
      const mapped = tickerMap.get(ticker) ?? null;
      const diagnosticRow = diagnostic.get(ticker);
      assert.equal(diagnosticRow?.cik, cik);
      assert.ok(member?.name);
      const forms = filing?.filings.recent.form ?? [];
      const dates = filing?.filings.recent.filingDate ?? [];
      const delisted = recentDelisting(forms, dates);
      const flags = listingFlags(listing?.name ?? null);
      const identityVerified = Boolean(filing && filing.cik === cik && filing.tickers.includes(ticker) && facts);
      const bundle = facts ? canonicalMetricBundle(ticker, facts, identity(ticker, cik, member?.name ?? ticker), RETRIEVED) : null;
      const acceptedMetrics = bundle?.reconciliation.filter((row) => row.status === "ACCEPTED" && row.scoringEligible).map((row) => row.metric) ?? [];
      const eligibilityUnresolved = delisted || !listing || flags.fundOrPreferred || flags.depositaryOrRegistry || flags.foreignOrdinaryOrSubordinate;
      const classifications = [
        identityVerified ? "identity_verified" : "identity_incomplete",
        listing ? "listed_security_named" : "listed_security_unverified",
        eligibilityUnresolved ? "security_eligibility_unresolved" : "security_eligibility_review",
        facts ? "companyfacts_available" : "no_usable_evidence",
        "filing_html_unavailable",
        acceptedMetrics.length ? "some_metrics_accepted" : "no_metric_accepted",
        mapped ? "ticker_map_present" : "ticker_map_absent",
      ];
      if (eligibilityUnresolved || (filing?.tickers.length ?? 0) > 1) classifications.push("review_required");
      return {
        ticker,
        publishedName: member?.name ?? null,
        cik,
        registrant: filing?.name ?? null,
        submissionsTickers: filing?.tickers ?? [],
        exchange: filing?.exchanges[0] ?? null,
        listingName: listing?.name ?? null,
        listingSource: listing?.source ?? null,
        companyfacts: Boolean(facts),
        filingEvidenceHtml: false,
        acceptedMetrics,
        metricStatuses: Object.fromEntries((bundle?.reconciliation ?? []).map((row) => [row.metric, row.status])),
        classifications,
      };
    });

    assert.equal(outsideReport.length, 19);
    assert.equal(outsideReport.every((row) => row.companyfacts), true);
    assert.equal(outsideReport.find((row) => row.ticker === "AES")?.classifications.includes("security_eligibility_unresolved"), true);
    assert.equal(outsideReport.find((row) => row.ticker === "TECH")?.classifications.includes("security_eligibility_unresolved"), true);
    assert.equal(outsideReport.find((row) => row.ticker === "ARM")?.listingName?.includes("American Depositary Shares"), true);
    assert.equal(outsideReport.find((row) => row.ticker === "ALNY")?.classifications.includes("security_eligibility_review"), true);
    assert.equal(outsideReport.find((row) => row.ticker === "SPCX")?.metricStatuses.annual_revenue !== "ACCEPTED", true);

    const universeRows = universe.map((member) => {
      const listing = listings.get(member.symbol) ?? listings.get(member.symbol.replace("-", ".")) ?? null;
      const flags = listingFlags(listing?.name ?? null);
      const duplicate = ["GOOGL", "GOOG", "FOXA", "FOX", "NWSA", "NWS"].includes(member.symbol);
      const outsideMember = OUTSIDE.includes(member.symbol as (typeof OUTSIDE)[number]);
      const bucket = duplicate
        ? "duplicate_cik"
        : outsideMember
          ? "outside_audit_unresolved"
          : !listing
            ? "listing_unverified"
            : flags.fundOrPreferred
              ? "potentially_ineligible"
              : flags.depositaryOrRegistry || flags.foreignOrdinaryOrSubordinate
                ? "instrument_review"
                : "audit_overlap_listed";
      return { symbol: member.symbol, bucket, listing: listing?.name ?? null, dropped: false };
    });
    assert.equal(universeRows.length, 518);
    assert.equal(universeRows.every((row) => row.dropped === false), true);
    const bucketCounts = universeRows.reduce<Record<string, number>>((counts, row) => {
      counts[row.bucket] = (counts[row.bucket] ?? 0) + 1;
      return counts;
    }, {});
    assert.equal(Object.values(bucketCounts).reduce((sum, value) => sum + value, 0), 518);
    assert.equal((bucketCounts.duplicate_cik ?? 0), 6);
    assert.equal((bucketCounts.outside_audit_unresolved ?? 0), 19);
    assert.equal((bucketCounts.audit_overlap_listed ?? 0), 472);
    assert.equal((bucketCounts.instrument_review ?? 0), 21);
    assert.equal((bucketCounts.listing_unverified ?? 0), 0);
    assert.equal((bucketCounts.potentially_ineligible ?? 0), 0);
    assert.equal(universeRows.filter((row) => row.symbol === "BRK-B")[0]?.listing?.includes("Berkshire Hathaway"), true);
    assert.equal(universeRows.filter((row) => row.symbol === "BF-B")[0]?.listing?.includes("Brown Forman"), true);
    const auditOnly = auditTickers.filter((ticker) => !universe.some((row) => row.symbol === ticker)).sort();
    assert.deepEqual(auditOnly, [...AUDIT_ONLY].sort());
    assert.equal(499 + 19, 518);
    assert.equal(499 + 4, 503);

    console.log(JSON.stringify({
      auditRows: 503,
      uniqueAuditCiks: 500,
      universePopulation: 518,
      auditOverlap: 499,
      outsideAudit: 19,
      auditOnly,
      issuer,
      metrics,
      outsideReport,
      bucketCounts,
    }));
  });
});
