import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { reconciliationAllowsScoring } from "./canonical-reconciliation";
import { persistParsedFilingEvidence, reconcilePersistedEvidence, reloadOrParseFilingEvidence } from "./filing-evidence-persistence";
import { decideFilingFallback } from "./filing-acquisition";
import { parseInlineXbrlFiling } from "./inline-xbrl-parser";
import { IsolatedMarketStore } from "./isolated-market-store";
import { canonicalMetricBundle } from "./on-demand-sec";
import { financialScoringInputs, scoreInputsFromStoredData } from "./scoring-inputs";
import {
  DIAGNOSTIC_SECURITY_IDENTITIES,
  filingObservationMatchesIssuer,
  registrantIdentity,
  resolveSecurityIdentity,
} from "./security-identity";
import { loadPublishedUniverse } from "./universe-membership";
import { XBRL_PARSER_VERSION } from "./xbrl-observation";

const PHASE1 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase1");
const PHASE2 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase2");
const PHASE3 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase3");
const AUDIT_SEC = "C:\\Users\\Admin\\assetscore-x533-prod-integrate\\.audit-sec";
const AUDIT_CACHE = path.join(AUDIT_SEC, "companyfacts");
const AUDIT_CSV = "C:\\Users\\Admin\\assetscore-m5-live-data-coverage-41\\docs\\m5-live-data-coverage-41\\sp500-missing-data-audit.csv";
const OTHERLISTED = "C:\\Users\\Admin\\assetscore-m5-coverage-architecture-40\\docs\\m5-coverage-architecture-40\\inputs\\otherlisted.txt";
const RETRIEVED = "2026-12-26T00:00:00.000Z";
const OUTSIDE = ["AES", "ALAB", "ALNY", "ARE", "ARM", "ASML", "CCEP", "CRWV", "FER", "MELI", "MOS", "MSTR", "NBIS", "PDD", "RKLB", "SHOP", "SPCX", "TECH", "TRI"];
const AUDIT_ONLY = ["LNG", "RKT", "ROIV", "SN"];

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

function consumers(ticker: string, rows: ReturnType<typeof canonicalMetricBundle>["rows"], reconciliation: ReturnType<typeof canonicalMetricBundle>["reconciliation"]) {
  return {
    stock: scoreInputsFromStoredData({ ticker, price: 10, facts: rows, bars: [], coverageGates: true, reconciliation }),
    ranking: scoreInputsFromStoredData({ ticker, price: 10, facts: rows, bars: [], coverageGates: true, reconciliation }),
    onDemand: scoreInputsFromStoredData({ ticker, price: 10, facts: rows, bars: [], coverageGates: false, reconciliation }),
    shared: financialScoringInputs(ticker, rows, { coverageGates: false, reconciliation }),
  };
}

function parseVisa() {
  const html = readFileSync(path.join(PHASE1, "visa-10k-2026-09-30.htm"), "utf8");
  return {
    html,
    observations: parseInlineXbrlFiling({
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
    }).observations,
  };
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

describe("Phase 7 XOM identity resolution", () => {
  it("maps current XOM only to ExxonMobil Holdings Corp and keeps the predecessor separate", () => {
    const tickers = JSON.parse(readFileSync(path.join(AUDIT_SEC, "company_tickers.json"), "utf8")) as Record<string, { cik_str: number; ticker: string; title: string }>;
    const mapped = Object.values(tickers).filter((row) => row.ticker === "XOM");
    assert.equal(mapped.length, 1);
    assert.equal(mapped[0]?.cik_str, 2115436);
    assert.equal(mapped[0]?.title, "ExxonMobil Holdings Corp");

    const holdings = JSON.parse(readFileSync(path.join(AUDIT_SEC, "submissions-0002115436.json"), "utf8")) as {
      cik: string;
      name: string;
      tickers: string[];
      exchanges: string[];
      ein: string;
      filings: { recent: { accessionNumber: string[]; form: string[]; primaryDocument: string[] } };
    };
    assert.equal(holdings.cik, "0002115436");
    assert.equal(holdings.name, "ExxonMobil Holdings Corp");
    assert.deepEqual(holdings.tickers, ["XOM"]);
    assert.deepEqual(holdings.exchanges, ["NYSE"]);
    assert.equal(holdings.ein, "414104094");
    assert.equal(holdings.filings.recent.form.includes("10-K"), false);
    assert.equal(holdings.filings.recent.accessionNumber.includes("0002115436-26-000020"), true);

    const predecessor = JSON.parse(readFileSync(path.join(PHASE1, "filings", "XOM-submissions.json"), "utf8")) as {
      cik: string;
      name: string;
      tickers: string[];
      ein: string;
    };
    assert.equal(predecessor.cik, "0000034088");
    assert.equal(predecessor.name, "EXXON MOBIL CORP");
    assert.deepEqual(predecessor.tickers, []);
    assert.equal(predecessor.ein, "135409005");

    const listing = readFileSync(OTHERLISTED, "utf8").split(/\r?\n/).find((line) => line.startsWith("XOM|"));
    assert.equal(listing?.trim(), "XOM|ExxonMobil Holdings Corporation Common Stock|N|XOM|N|100|N|XOM");

    const html = readFileSync(path.join(PHASE1, "filings", "XOM-2025-12-31.htm"), "utf8");
    assert.match(html, /0000034088/);
    assert.match(html, /Exxon Mobil Corporation|EXXON MOBIL CORP/);
    assert.equal(html.includes("0002115436"), false);

    const current = resolveSecurityIdentity("XOM");
    assert.equal(current.cik, "0002115436");
    assert.equal(current.validationStatus, "verified");
    assert.equal(current.classScope, "unknown");
    assert.equal(resolveSecurityIdentity("XOM", "0002115436").validationStatus, "verified");
    assert.equal(resolveSecurityIdentity("XOM", "0000034088").validationStatus, "conflicting");
    assert.equal(registrantIdentity("0000034088")?.registrantName, "Exxon Mobil Corporation");
    assert.equal(registrantIdentity("0000034088")?.currentListedTicker, null);
    assert.equal(registrantIdentity("0002115436")?.currentListedTicker, "XOM");
  });

  it("keeps the predecessor filing on the predecessor registrant and blocks current XOM scoring", () => {
    const parsed = parseXom("0002115436");
    assert.equal(parsed.observations.some((row) => row.entityIdentifier === "0000034088"), true);
    assert.equal(parsed.observations.some((row) => row.accession === "0000034088-26-000045"), true);
    assert.equal(parsed.observations.every((row) => filingObservationMatchesIssuer(row, "0002115436")), false);
    assert.equal(parsed.observations.some((row) => filingObservationMatchesIssuer(row, "0000034088")), true);

    const facts = companyfacts("0002115436");
    assert.ok(facts);
    const bundle = canonicalMetricBundle("XOM", facts, identity("XOM", "0002115436", "ExxonMobil Holdings Corp"), RETRIEVED, [], parsed.observations);
    const revenue = bundle.reconciliation.find((row) => row.metric === "annual_revenue");
    assert.notEqual(revenue?.status, "ACCEPTED");
    assert.equal(revenue?.scoringEligible, false);
    assert.ok(revenue?.selectionReason);
    const scored = consumers("XOM", bundle.rows, bundle.reconciliation);
    for (const surface of Object.values(scored)) {
      assert.equal(surface.revenue, null);
      assert.equal(surface.netMargin, null);
    }
  });

  it("does not let a similar company name bypass CIK validation and leaves other mappings unchanged", () => {
    const holdingsFacts = companyfacts("0002115436") as { entityName?: string };
    const predecessorFacts = companyfacts("0000034088") as { entityName?: string };
    assert.match(String(holdingsFacts.entityName), /ExxonMobil Holdings/i);
    assert.match(String(predecessorFacts.entityName), /Exxon Mobil/i);
    const mismatched = canonicalMetricBundle(
      "XOM",
      predecessorFacts,
      identity("XOM", "0002115436", "ExxonMobil Holdings Corp"),
      RETRIEVED,
    );
    assert.equal(mismatched.reconciliation.find((row) => row.metric === "annual_revenue")?.status, "CONFLICTING");
    assert.match(mismatched.reconciliation.find((row) => row.metric === "annual_revenue")?.selectionReason ?? "", /Companyfacts CIK does not match the issuer/);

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
  });
});

describe("Phase 7 persisted evidence lifecycle", () => {
  it("acquires, parses, persists, reloads, and reconciles a deterministic filing without reparsing", () => {
    const store = new IsolatedMarketStore();
    const parsed = parseVisa();
    let parses = 0;
    const firstLoad = reloadOrParseFilingEvidence({
      store,
      issuerCik: "0001403161",
      accession: "0001403161-26-000134",
      document: "v-20260930.htm",
      html: parsed.html,
      parse: () => {
        parses += 1;
        return parsed.observations;
      },
    });
    assert.equal(firstLoad.parsed, true);
    const persisted = persistParsedFilingEvidence({
      store,
      ticker: "V",
      issuerCik: "0001403161",
      accession: "0001403161-26-000134",
      document: "v-20260930.htm",
      form: "10-K",
      filingDate: "2026-11-05",
      reportDate: "2026-09-30",
      html: parsed.html,
      observations: firstLoad.observations,
      storedAt: RETRIEVED,
      evidenceStatus: "review_required",
    });
    assert.equal(persisted.outcome, "inserted");
    const reloaded = store.getFilingEvidence("0001403161", XBRL_PARSER_VERSION);
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0]?.observations.length, parsed.observations.length);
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
    assert.equal(reconciliationAllowsScoring(shares!), false);
    const scored = consumers("V", bundle.rows, bundle.reconciliation);
    assert.equal(scored.stock.shares, scored.ranking.shares);
    assert.equal(scored.onDemand.eps, scored.shared.eps);
    assert.equal(scored.stock.shares, null);

    const secondLoad = reloadOrParseFilingEvidence({
      store,
      issuerCik: "0001403161",
      accession: "0001403161-26-000134",
      document: "v-20260930.htm",
      html: parsed.html,
      parse: () => {
        parses += 1;
        return parsed.observations;
      },
    });
    assert.equal(secondLoad.reused, true);
    assert.equal(secondLoad.parsed, false);
    assert.equal(parses, 1);
    const again = persistParsedFilingEvidence({
      store,
      ticker: "V",
      issuerCik: "0001403161",
      accession: "0001403161-26-000134",
      document: "v-20260930.htm",
      form: "10-K",
      filingDate: "2026-11-05",
      reportDate: "2026-09-30",
      html: parsed.html,
      observations: secondLoad.observations,
      storedAt: RETRIEVED,
    });
    assert.equal(again.outcome, "unchanged_identical");
    assert.equal(store.getFilingEvidence("0001403161").length, 1);
  });

  it("preserves rejected, amended, and versioned evidence while excluding it from scoring", () => {
    const store = new IsolatedMarketStore();
    const parsed = parseVisa();
    persistParsedFilingEvidence({
      store,
      ticker: "V",
      issuerCik: "0001403161",
      accession: "0001403161-26-000134",
      document: "v-20260930.htm",
      form: "10-K",
      filingDate: "2026-11-05",
      reportDate: "2026-09-30",
      html: parsed.html,
      observations: parsed.observations,
      storedAt: RETRIEVED,
      evidenceStatus: "review_required",
    });
    const duplicateObservation = persistParsedFilingEvidence({
      store,
      ticker: "V",
      issuerCik: "0001403161",
      accession: "0001403161-26-000134",
      document: "v-20260930.htm",
      form: "10-K",
      filingDate: "2026-11-05",
      reportDate: "2026-09-30",
      html: parsed.html,
      observations: parsed.observations,
      storedAt: RETRIEVED,
    });
    assert.equal(duplicateObservation.outcome, "unchanged_identical");

    const amendment = persistParsedFilingEvidence({
      store,
      ticker: "V",
      issuerCik: "0001403161",
      accession: "0001403161-26-000200",
      document: "v-20260930a.htm",
      form: "10-K/A",
      filingDate: "2026-12-01",
      reportDate: "2026-09-30",
      html: `${parsed.html}\n`,
      observations: parsed.observations,
      storedAt: RETRIEVED,
      amendmentOfAccession: "0001403161-26-000134",
      supersedesAccession: "0001403161-26-000134",
    });
    assert.equal(amendment.outcome, "inserted");

    const parserChange = persistParsedFilingEvidence({
      store,
      ticker: "V",
      issuerCik: "0001403161",
      accession: "0001403161-26-000134",
      document: "v-20260930.htm",
      form: "10-K",
      filingDate: "2026-11-05",
      reportDate: "2026-09-30",
      html: parsed.html,
      observations: parsed.observations,
      parserVersion: "m5-phase7-other-parser",
      storedAt: RETRIEVED,
    });
    assert.equal(parserChange.outcome, "inserted");

    const hashChange = persistParsedFilingEvidence({
      store,
      ticker: "V",
      issuerCik: "0001403161",
      accession: "0001403161-26-000134",
      document: "v-20260930.htm",
      form: "10-K",
      filingDate: "2026-11-05",
      reportDate: "2026-09-30",
      html: `${parsed.html}\n<!-- hash -->`,
      observations: parsed.observations,
      storedAt: RETRIEVED,
    });
    assert.equal(hashChange.outcome, "inserted");
    assert.equal(store.getFilingEvidence("0001403161").length, 4);
    assert.equal(store.getFilingEvidence("0001403161", XBRL_PARSER_VERSION).length, 3);

    const wrongCik = persistParsedFilingEvidence({
      store,
      ticker: "XOM",
      issuerCik: "0002115436",
      accession: "0000034088-26-000045",
      document: "xom-20251231.htm",
      form: "10-K",
      filingDate: "2026-02-18",
      reportDate: "2025-12-31",
      html: parseXom("0002115436").html,
      observations: parseXom("0002115436").observations,
      storedAt: RETRIEVED,
    });
    assert.equal(wrongCik.outcome, "rejected_identity");
    assert.match(wrongCik.reason, /entity CIK/);
    assert.equal(store.getFilingEvidence("0002115436").length, 0);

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
    assert.equal(consumers("V", bundle.rows, bundle.reconciliation).stock.shares, null);
    assert.ok(bundle.reconciliation.some((row) => row.status === "REVIEW_REQUIRED" || row.rejectedAlternatives.some((item) => item.status === "WRONG_CLASS" || item.status === "UNAPPROVED_EQUIVALENCE" || item.status === "UNSUPPORTED_CONCEPT")));
  });

  it("fails closed on persistence failure, reconciliation mismatch, and stale fallback", () => {
    const store = new IsolatedMarketStore();
    const parsed = parseVisa();
    store.persistFilingEvidence = () => {
      throw new Error("isolated persistence unavailable");
    };
    const failed = persistParsedFilingEvidence({
      store,
      ticker: "V",
      issuerCik: "0001403161",
      accession: "0001403161-26-000134",
      document: "v-20260930.htm",
      form: "10-K",
      filingDate: "2026-11-05",
      reportDate: "2026-09-30",
      html: parsed.html,
      observations: parsed.observations,
      storedAt: RETRIEVED,
    });
    assert.equal(failed.outcome, "persistence_failed");
    assert.match(failed.reason, /persistence unavailable/);

    const mismatch = canonicalMetricBundle(
      "V",
      companyfacts("0000034088"),
      identity("V", "0001403161", "Visa Inc."),
      RETRIEVED,
      [],
      parsed.observations,
    );
    assert.equal(mismatch.reconciliation.find((row) => row.metric === "annual_revenue")?.status, "CONFLICTING");
    const stale = [
      { concept: "metric:annual_revenue", value: 1, validation_status: "valid", period_end: "2025-12-31" },
      { concept: "metric:shares_outstanding", value: 99, validation_status: "valid", period_end: "2024-09-30" },
    ];
    assert.equal(financialScoringInputs("V", stale, { coverageGates: false, reconciliation: mismatch.reconciliation }).revenue, null);
    assert.notEqual(financialScoringInputs("V", stale, { coverageGates: false, reconciliation: mismatch.reconciliation }).shares, 99);
  });
});

describe("Phase 7 population reconciliation", () => {
  it("classifies the 503, 518, and 19 populations without overlapping issuer counts", () => {
    const lines = readFileSync(AUDIT_CSV, "utf8").trim().split(/\r?\n/).slice(1);
    assert.equal(lines.length, 503);
    const auditTickers = lines.map((line) => line.split(",")[0] ?? "");
    assert.equal(new Set(auditTickers).size, 503);
    const auditCiks = lines.map((line) => line.split(",")[2] ?? "");
    const cikCounts = new Map<string, string[]>();
    for (const line of lines) {
      const [ticker, , cik] = line.split(",");
      cikCounts.set(cik, [...(cikCounts.get(cik) ?? []), ticker]);
    }
    const duplicateCiks = [...cikCounts.entries()].filter(([, tickers]) => tickers.length > 1);
    assert.equal(new Set(auditCiks).size, 500);
    assert.deepEqual(duplicateCiks, [
      ["0001652044", ["GOOGL", "GOOG"]],
      ["0001754301", ["FOXA", "FOX"]],
      ["0001564708", ["NWSA", "NWS"]],
    ]);

    const issuer = {
      acceptedCompanyfacts: 0,
      filingFallback: 0,
      reviewRequired: 0,
      conflictingIdentity: 0,
      missingFixture: 0,
    };
    const metrics: Record<string, Record<string, number>> = {};
    const xom: Record<string, string> = {};
    for (const line of lines) {
      const [ticker, , cik] = line.split(",");
      const facts = companyfacts(cik);
      if (!facts) {
        issuer.missingFixture += 1;
        continue;
      }
      const bundle = canonicalMetricBundle(ticker, facts, identity(ticker, cik), RETRIEVED);
      if (ticker === "XOM") {
        for (const row of bundle.reconciliation) xom[row.metric] = row.status;
      }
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

    const universe = loadPublishedUniverse();
    assert.equal(universe.length, 518);
    assert.equal(new Set(universe.map((row) => row.symbol)).size, 518);
    const auditSet = new Set(auditTickers);
    const outside = universe.filter((row) => !auditSet.has(row.symbol)).map((row) => row.symbol).sort();
    assert.deepEqual(outside, [...OUTSIDE].sort());
    const universeSet = new Set(universe.map((row) => row.symbol));
    const auditOnly = auditTickers.filter((ticker) => !universeSet.has(ticker)).sort();
    assert.deepEqual(auditOnly, [...AUDIT_ONLY].sort());
    const published = JSON.parse(readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8")) as {
      universe: Array<{ symbol: string; name: string }>;
    };
    for (const ticker of OUTSIDE) {
      const member = published.universe.find((row) => row.symbol === ticker);
      assert.ok(member?.name);
    }

    const issuerTotal = issuer.acceptedCompanyfacts + issuer.filingFallback + issuer.reviewRequired + issuer.conflictingIdentity + issuer.missingFixture;
    assert.equal(issuerTotal, 503);
    assert.equal(issuer.missingFixture, 0);
    assert.equal(issuer.acceptedCompanyfacts, 417);
    assert.equal(issuer.filingFallback, 49);
    assert.equal(issuer.reviewRequired, 37);
    assert.equal(issuer.conflictingIdentity, 0);
    assert.equal(xom.annual_revenue, "WRONG_PERIOD");
    assert.equal(xom.net_income, "WRONG_PERIOD");
    assert.equal(xom.shares_outstanding, "WRONG_DIMENSION");
    assert.equal(metrics.annual_revenue.accepted_companyfacts, 497);
    assert.equal(metrics.net_income.accepted_companyfacts, 458);
    assert.equal(metrics.shares_outstanding.accepted_companyfacts, 459);
    assert.equal(metrics.annual_diluted_eps.accepted_companyfacts, 483);
    console.log(JSON.stringify({
      auditRows: 503,
      uniqueAuditCiks: 500,
      duplicateCiks,
      universePopulation: 518,
      outsideAudit: outside.length,
      auditOnly,
      issuer,
      metrics,
      xom,
      outsideNames: published.universe.filter((row) => OUTSIDE.includes(row.symbol)).map((row) => ({ symbol: row.symbol, name: row.name })),
    }));
  });
});
