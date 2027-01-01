import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { extractFacts } from "../../shadow/sec/facts";
import { MemoryEvidenceStore } from "./canonical-evidence-memory";
import { createDatabaseEvidenceStore } from "./canonical-evidence-database";
import {
  extractCompanyfactsObservations,
  rawContentHash,
} from "./canonical-evidence-store";
import {
  deriveCanonicalIssuerEvidence,
  deriveReconciledIssuerEvidence,
  loadReconciledCompanyfactsFixture,
  quarterlyMetricStatus,
  RECONCILED_COMPANYFACTS_EVIDENCE,
  reproduceCanonicalDerivation,
} from "./canonical-derivation";
import { reconcileCanonicalMetric } from "./canonical-reconciliation";
import type { FilingObservation } from "./xbrl-observation";

const RETRIEVED = "2026-12-30T00:00:00.000Z";

function fixture(ticker: "CAT" | "ORCL" | "ACN") {
  const row = RECONCILED_COMPANYFACTS_EVIDENCE.find((item) => item.ticker === ticker);
  assert.ok(row);
  const loaded = loadReconciledCompanyfactsFixture(row.issuerCik);
  assert.ok(loaded);
  return loaded;
}

function compactFacts(cik: number, facts: Record<string, unknown>) {
  return JSON.stringify({ cik, entityName: "Synthetic", facts: { "us-gaap": facts, dei: {} } });
}

function filingObservation(): FilingObservation {
  return {
    cik: "0001341439",
    ticker: "ORCL",
    listedSecurityClass: null,
    shareClassIdentifier: null,
    accession: "0001193125-26-277521",
    namespace: "us-gaap",
    localName: "Revenues",
    qualifiedConcept: "us-gaap:Revenues",
    standardConcept: true,
    issuerExtension: false,
    rawValue: "1",
    numericValue: 1,
    normalizationError: null,
    originalUnit: "USD",
    normalizedUnit: "USD",
    scale: 0,
    sign: null,
    decimals: null,
    contextId: "c1",
    periodStart: "2025-06-01",
    periodEnd: "2026-05-31",
    instant: null,
    periodKind: "annual",
    entityIdentifier: "0001341439",
    explicitDimensions: [],
    typedDimensions: [],
    memberValues: [],
    rawContext: null,
    form: "10-K",
    filingDate: "2026-06-22",
    reportDate: "2026-05-31",
    filingUrl: null,
    sourceDocument: "orcl-20260531.htm",
    extractedAt: RETRIEVED,
    parserVersion: "m5-phase2-inline-xbrl-1",
    hidden: false,
    duplicate: false,
    conflict: true,
    scoringEligible: false,
    accountingStatus: "EVIDENCE_ONLY",
  };
}

describe("M5 canonical derivation from verified Companyfacts evidence", { concurrency: false }, () => {
  it("loads CAT, ORCL, and ACN fixtures that match the reconciled production hashes and counts", () => {
    for (const row of RECONCILED_COMPANYFACTS_EVIDENCE) {
      const loaded = fixture(row.ticker);
      assert.equal(loaded.contentHash, row.contentHash);
      const observations = extractCompanyfactsObservations({
        issuerCik: row.issuerCik,
        ticker: row.ticker,
        payload: JSON.parse(loaded.rawPayload),
        contentHash: loaded.contentHash,
      });
      assert.equal(observations.length, row.observationCount);
    }
  });

  it("derives deterministic CAT, ORCL, and ACN metrics from the reconciled fixtures", () => {
    for (const row of RECONCILED_COMPANYFACTS_EVIDENCE) {
      const first = deriveReconciledIssuerEvidence(row.ticker, RETRIEVED);
      const second = deriveReconciledIssuerEvidence(row.ticker, RETRIEVED);
      assert.equal(first.accepted, true, first.reason ?? row.ticker);
      assert.equal(first.evidenceHash, row.contentHash);
      assert.equal(first.observationCount, row.observationCount);
      assert.equal(first.integrity.accepted, true);
      assert.deepEqual(first.metrics, second.metrics);
      assert.equal(first.filingExclusions.length, 0);
      const revenue = first.metrics.find((metric) => metric.metric === "annual_revenue");
      const independent = reconcileCanonicalMetric({
        metric: "annual_revenue",
        ticker: row.ticker,
        issuerCik: row.issuerCik,
        companyfacts: JSON.parse(fixture(row.ticker).rawPayload),
      });
      assert.equal(revenue?.status, independent.status);
      assert.equal(revenue?.value, independent.selected?.value ?? null);
      assert.equal(revenue?.periodEnd, independent.periodEnd);
      if (revenue?.scoringEligible) {
        assert.ok(revenue.sourceObservationRefs.length > 0);
        assert.equal(first.observations.some((observation) => revenue.sourceObservationRefs.includes(observation.observationRef) && observation.value === revenue.value), true);
      }
    }
  });

  it("handles annual, quarterly, and YTD periods without substituting a quarter for an annual metric", () => {
    const cat = fixture("CAT");
    const payload = JSON.parse(cat.rawPayload);
    const annual = reconcileCanonicalMetric({
      metric: "annual_revenue",
      ticker: "CAT",
      issuerCik: "0000018230",
      companyfacts: payload,
    });
    const quarter = quarterlyMetricStatus({
      ticker: "CAT",
      issuerCik: "0000018230",
      companyfacts: payload,
      metric: "annual_revenue",
    });
    assert.equal(annual.status, "ACCEPTED");
    assert.equal(quarter.status, "ACCEPTED");
    assert.equal(quarter.selected?.periodStart != null && quarter.periodEnd !== annual.periodEnd, true);
    const annualOnly = compactFacts(1, {
      Revenues: {
        units: {
          USD: [{ start: "2025-01-01", end: "2025-12-31", val: 100, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "0000000001-26-000001" }],
        },
      },
    });
    const annualOnlyQuarter = quarterlyMetricStatus({
      ticker: "ZZ",
      issuerCik: "0000000001",
      companyfacts: JSON.parse(annualOnly),
      metric: "annual_revenue",
    });
    assert.notEqual(annualOnlyQuarter.status, "ACCEPTED");
    const derived = deriveReconciledIssuerEvidence("CAT", RETRIEVED);
    assert.equal(derived.observations.some((row) => row.periodKind === "annual" && row.eligible), true);
    assert.equal(derived.observations.some((row) => row.periodKind === "quarter" && row.eligible), true);
    assert.equal(derived.quarters.some((row) => row.method === "reported_quarter" || row.method === "annual_minus_year_to_date"), true);

    const ytdPayload = compactFacts(1, {
      Revenues: {
        units: {
          USD: [
            { start: "2025-01-01", end: "2025-12-31", val: 100, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "0000000001-26-000001" },
            { start: "2025-01-01", end: "2025-09-30", val: 70, filed: "2025-11-01", form: "10-Q", fp: "Q3", accn: "0000000001-25-000003" },
            { start: "2025-07-01", end: "2025-09-30", val: 25, filed: "2025-11-01", form: "10-Q", fp: "Q3", accn: "0000000001-25-000003" },
          ],
        },
      },
    });
    const ytd = deriveCanonicalIssuerEvidence({
      ticker: "ZZ",
      issuerCik: "0000000001",
      rawPayload: ytdPayload,
      expectedHash: rawContentHash(ytdPayload),
      retrievedAt: RETRIEVED,
    });
    const fourth = ytd.quarters.find((row) => row.concept === "Revenues" && row.periodEnd === "2025-12-31");
    assert.equal(fourth?.method, "annual_minus_year_to_date");
    assert.equal(fourth?.value, 30);
    assert.equal(fourth?.sourceObservationRefs.length, 2);
  });

  it("collapses identical duplicates and refuses conflicting facts, missing facts, and invalid identities", () => {
    const duplicate = compactFacts(1, {
      Revenues: {
        units: {
          USD: [
            { start: "2025-01-01", end: "2025-12-31", val: 50, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "0000000001-26-000001" },
            { start: "2025-01-01", end: "2025-12-31", val: 50, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "0000000001-26-000001" },
          ],
        },
      },
      NetIncomeLoss: {
        units: {
          USD: [{ start: "2025-01-01", end: "2025-12-31", val: 5, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "0000000001-26-000001" }],
        },
      },
    });
    const collapsed = deriveCanonicalIssuerEvidence({
      ticker: "ZZ",
      issuerCik: "0000000001",
      rawPayload: duplicate,
      expectedHash: rawContentHash(duplicate),
      retrievedAt: RETRIEVED,
    });
    assert.equal(collapsed.accepted, true, collapsed.reason ?? "");
    assert.equal(collapsed.excludedObservations.some((row) => /duplicate/.test(row.reason)), true);
    assert.equal(collapsed.metrics.find((row) => row.metric === "annual_revenue")?.value, 50);

    const conflict = compactFacts(1, {
      Revenues: {
        units: {
          USD: [
            { start: "2025-01-01", end: "2025-12-31", val: 50, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "0000000001-26-000001" },
            { start: "2025-01-01", end: "2025-12-31", val: 80, filed: "2026-03-01", form: "10-K/A", fp: "FY", accn: "0000000001-26-000002" },
          ],
        },
      },
    });
    const conflicted = deriveCanonicalIssuerEvidence({
      ticker: "ZZ",
      issuerCik: "0000000001",
      rawPayload: conflict,
      expectedHash: rawContentHash(conflict),
      retrievedAt: RETRIEVED,
    });
    assert.equal(conflicted.metrics.find((row) => row.metric === "annual_revenue")?.scoringEligible, false);
    assert.equal(conflicted.metrics.find((row) => row.metric === "annual_revenue")?.value, null);

    const missing = deriveCanonicalIssuerEvidence({
      ticker: "ZZ",
      issuerCik: "0000000001",
      rawPayload: compactFacts(1, {}),
      retrievedAt: RETRIEVED,
    });
    assert.equal(missing.metrics.find((row) => row.metric === "annual_revenue")?.status, "MISSING");
    assert.equal(missing.metrics.find((row) => row.metric === "annual_revenue")?.value, null);

    const cikMismatch = deriveCanonicalIssuerEvidence({
      ticker: "CAT",
      issuerCik: "0000018230",
      rawPayload: fixture("ORCL").rawPayload,
      expectedHash: fixture("ORCL").contentHash,
      retrievedAt: RETRIEVED,
    });
    assert.equal(cikMismatch.accepted, false);
    assert.match(cikMismatch.reason ?? "", /CIK/);

    const hashMismatch = deriveCanonicalIssuerEvidence({
      ticker: "CAT",
      issuerCik: "0000018230",
      rawPayload: fixture("CAT").rawPayload,
      expectedHash: "0".repeat(64),
      retrievedAt: RETRIEVED,
    });
    assert.equal(hashMismatch.accepted, false);
    assert.match(hashMismatch.reason ?? "", /hash/);

    const unavailable = deriveCanonicalIssuerEvidence({
      ticker: "CAT",
      issuerCik: "0000018230",
      rawPayload: null,
      retrievedAt: RETRIEVED,
    });
    assert.equal(unavailable.accepted, false);
    assert.match(unavailable.reason ?? "", /missing/);
  });

  it("rejects stored observation mismatches, unsupported units, and review-required filing evidence", () => {
    const cat = fixture("CAT");
    const stored = extractCompanyfactsObservations({
      issuerCik: "0000018230",
      ticker: "CAT",
      payload: JSON.parse(cat.rawPayload),
      contentHash: cat.contentHash,
    });
    const accessionMismatch = deriveCanonicalIssuerEvidence({
      ticker: "CAT",
      issuerCik: "0000018230",
      rawPayload: cat.rawPayload,
      expectedHash: cat.contentHash,
      retrievedAt: RETRIEVED,
      storedObservations: stored.map((row, index) => index === 0 ? { ...row, accession: "0000000000-00-000000" } : row),
    });
    assert.equal(accessionMismatch.accepted, false);
    assert.match(accessionMismatch.reason ?? "", /identity/);

    const unsupported = compactFacts(1, {
      Revenues: {
        units: {
          USD: [{ start: "2024-01-01", end: "2024-12-31", val: 40, filed: "2025-02-01", form: "10-K", fp: "FY", accn: "0000000001-25-000001" }],
          EUR: [{ start: "2025-01-01", end: "2025-12-31", val: 50, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "0000000001-26-000001" }],
        },
      },
      ProfitLoss: {
        units: {
          USD: [{ start: "2025-01-01", end: "2025-12-31", val: 5, filed: "2026-02-01", form: "10-K", fp: "FY", accn: "0000000001-26-000001" }],
        },
      },
    });
    const rejected = deriveCanonicalIssuerEvidence({
      ticker: "ZZ",
      issuerCik: "0000000001",
      rawPayload: unsupported,
      expectedHash: rawContentHash(unsupported),
      retrievedAt: RETRIEVED,
    });
    assert.equal(rejected.metrics.find((row) => row.metric === "annual_revenue")?.scoringEligible, false);
    assert.equal(rejected.metrics.find((row) => row.metric === "annual_revenue")?.value, null);
    assert.equal(rejected.metrics.find((row) => row.metric === "net_income")?.scoringEligible, false);

    const filing = deriveCanonicalIssuerEvidence({
      ticker: "ORCL",
      issuerCik: "0001341439",
      rawPayload: fixture("ORCL").rawPayload,
      expectedHash: fixture("ORCL").contentHash,
      retrievedAt: RETRIEVED,
      filingEvidence: [{
        accession: "0001193125-26-277521",
        contentHash: "c44d9b66a03c61b95b3e2fa7404b339bb0535a4f7c0763c53d15c933fd7c9f4a",
        expectedHash: "c44d9b66a03c61b95b3e2fa7404b339bb0535a4f7c0763c53d15c933fd7c9f4a",
        observations: [filingObservation()],
        reviewRequired: true,
      }],
    });
    assert.equal(filing.accepted, true, filing.reason ?? "");
    assert.equal(filing.filingExclusions[0]?.scoringEligible, false);
    assert.match(filing.filingExclusions[0]?.reason ?? "", /review-required/);
    assert.equal(filing.metrics.every((row) => row.sourceObservationRefs.every((ref) => !ref.includes("filing"))), true);

    const filingHashMismatch = deriveCanonicalIssuerEvidence({
      ticker: "ORCL",
      issuerCik: "0001341439",
      rawPayload: fixture("ORCL").rawPayload,
      expectedHash: fixture("ORCL").contentHash,
      retrievedAt: RETRIEVED,
      filingEvidence: [{
        accession: "0001193125-26-277521",
        contentHash: "c44d9b66a03c61b95b3e2fa7404b339bb0535a4f7c0763c53d15c933fd7c9f4a",
        expectedHash: "0".repeat(64),
      }],
    });
    assert.equal(filingHashMismatch.accepted, false);
  });

  it("reproduces every derived metric and writes only to a local store", () => {
    const store = new MemoryEvidenceStore();
    const derived = deriveReconciledIssuerEvidence("ACN", RETRIEVED, { store, persistLocal: true });
    assert.equal(derived.accepted, true, derived.reason ?? "");
    const replay = reproduceCanonicalDerivation({
      ticker: "ACN",
      issuerCik: "0001467373",
      rawPayload: fixture("ACN").rawPayload,
      expectedHash: fixture("ACN").contentHash,
      retrievedAt: RETRIEVED,
    });
    assert.equal(replay.same, true);
    for (const metric of derived.metrics.filter((row) => row.scoringEligible)) {
      assert.ok(metric.sourceObservationRefs.length > 0, metric.metric);
      assert.equal(metric.evidenceHash, derived.evidenceHash);
    }
    const stored = store.readDerivedMetrics({
      issuerCik: "0001467373",
      ticker: "ACN",
      evidenceHash: derived.evidenceHash!,
      reconciliationVersion: derived.metrics[0]!.reconciliationVersion,
      identityVersion: derived.metrics[0]!.identityVersion,
      parserVersion: derived.metrics[0]!.parserVersion,
    });
    assert.equal(stored.status, "ok");
    assert.deepEqual(stored.value, derived.metrics);

    const blocked = deriveReconciledIssuerEvidence("ACN", RETRIEVED, {
      store: createDatabaseEvidenceStore(null),
      persistLocal: true,
    });
    assert.equal(blocked.accepted, false);
    assert.match(blocked.reason ?? "", /production database writes are blocked/);
  });

  it("does not invent values when source facts are incomplete or contradictory", () => {
    const incomplete = compactFacts(1, {
      EarningsPerShareDiluted: {
        units: {
          "USD/shares": [
            { start: "2025-01-01", end: "2025-03-31", val: 1, filed: "2025-05-01", form: "10-Q", fp: "Q1", accn: "0000000001-25-000001" },
          ],
        },
      },
    });
    const derived = deriveCanonicalIssuerEvidence({
      ticker: "ZZ",
      issuerCik: "0000000001",
      rawPayload: incomplete,
      expectedHash: rawContentHash(incomplete),
      retrievedAt: RETRIEVED,
    });
    assert.equal(derived.metrics.find((row) => row.metric === "ttm_diluted_eps")?.value, null);
    assert.equal(derived.metrics.find((row) => row.metric === "ttm_diluted_eps")?.scoringEligible, false);
    const facts = extractFacts(JSON.parse(incomplete), "ZZ");
    assert.equal(facts.length, 1);
    assert.equal(readFileSync(path.join(process.cwd(), "src", "lib", "canonical-derivation.ts"), "utf8").includes("insert_sec_companyfacts_evidence"), false);
  });
});
