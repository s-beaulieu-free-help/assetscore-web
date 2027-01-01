import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { IsolatedMarketStore } from "./isolated-market-store";
import { buildStoredOnDemandSnapshot } from "./on-demand-page";
import { buildOnDemandSnapshot } from "./on-demand-snapshot";
import { scoreSnapshot } from "./score";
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
import { activateEvidenceStoreAdapter } from "./canonical-evidence-select";
import { MemoryEvidenceStore } from "./canonical-evidence-memory";
import { createLocalDurableEvidenceStore } from "./canonical-evidence-durable";
import { createDatabaseEvidenceStore } from "./canonical-evidence-database";
import { extractCompanyfactsObservations, rawContentHash, resetEvidenceStoreAdapter } from "./canonical-evidence-store";
import { canonicalSnapshotMetadata, validateCanonicalSnapshot } from "./canonical-snapshot-integrity";
import { CANONICAL_RECONCILIATION_VERSION } from "./canonical-versions";
import { activateFilesystemEvidenceStoreForTests } from "./m5-test-evidence";
import type { FilingObservation } from "./xbrl-observation";
import type { FmpSnapshot } from "./fmp";

activateFilesystemEvidenceStoreForTests();

const RETRIEVED = "2026-12-26T00:00:00.000Z";
const CAT_CIK = "0000018230";
const XOM_CIK = "0002115436";

function bars() {
  return [
    { trading_date: "2025-12-01", high: 160, low: 120, close: 140 },
    { trading_date: "2026-06-20", high: 155, low: 125, close: 145 },
    { trading_date: "2026-12-18", high: 158, low: 130, close: 150 },
  ];
}

function storedFacts(ticker: string): SecFactRow[] {
  return [
    { ticker, concept: "metric:annual_revenue", value: 1, validation_status: "valid", period_end: "2025-12-31", limitation: null },
    { ticker, concept: "metric:ttm_diluted_eps", value: 9, validation_status: "valid", period_end: "2025-12-31", limitation: null },
  ];
}

function store(ticker: string): ValidatedStore {
  return {
    async getLatestPrice() {
      return { ticker, trading_date: "2026-12-18", close: 150, currency: "USD", exchange: "NYSE", validation_status: "valid", retrieved_at: "2026-12-22T00:00:00.000Z" };
    },
    async getNormalizedBars() {
      return bars();
    },
    async getSecFacts() {
      return storedFacts(ticker);
    },
  };
}

function isolatedStore(ticker: string) {
  const isolated = new IsolatedMarketStore();
  isolated.upsertLatest({ ticker, trading_date: "2026-12-18", close: 150, currency: "USD", exchange: "NYSE", validation_status: "valid" });
  return isolated;
}

function catPayload() {
  const payload = loadLocalCompanyfacts(CAT_CIK);
  assert.ok(payload);
  return payload;
}

function filingObservation(): FilingObservation {
  return {
    cik: CAT_CIK,
    ticker: "CAT",
    listedSecurityClass: "Common Stock",
    shareClassIdentifier: null,
    accession: "0000018230-26-000001",
    namespace: "us-gaap",
    localName: "Revenues",
    qualifiedConcept: "us-gaap:Revenues",
    standardConcept: true,
    issuerExtension: false,
    rawValue: "100",
    numericValue: 100,
    normalizationError: null,
    originalUnit: "USD",
    normalizedUnit: "USD",
    scale: 6,
    sign: null,
    decimals: "-6",
    contextId: "annual",
    periodStart: "2025-01-01",
    periodEnd: "2025-12-31",
    instant: null,
    periodKind: "annual",
    entityIdentifier: CAT_CIK,
    explicitDimensions: [{ dimension: "us-gaap:StatementClassOfStockAxis", member: "us-gaap:CommonStockMember" }],
    typedDimensions: [],
    memberValues: ["us-gaap:CommonStockMember"],
    rawContext: "annual",
    form: "10-K",
    filingDate: "2026-02-01",
    reportDate: "2025-12-31",
    filingUrl: "local://cat",
    sourceDocument: "cat-20251231.htm",
    extractedAt: RETRIEVED,
    parserVersion: "m5-phase2-inline-xbrl-1",
    hidden: false,
    duplicate: false,
    conflict: false,
    scoringEligible: false,
    accountingStatus: "EVIDENCE_ONLY",
  };
}

function snapshotFromScore(ticker: string, scored: ReturnType<typeof scoreCanonicalStoredData>): FmpSnapshot {
  return {
    symbol: ticker,
    companyName: ticker,
    exchange: "NYSE",
    price: 150,
    change: 0,
    marketCap: scored.marketCap,
    pe: scored.pe,
    annualPe: null,
    revenue: scored.revenue,
    revenueGrowth: scored.revenueGrowth,
    netMargin: scored.netMargin,
    currentRatio: scored.currentRatio,
    debtToEquity: scored.debtToEquity,
    operatingIncome: scored.operatingIncome,
    eps: scored.eps,
    shareholdersEquity: scored.shareholdersEquity,
    volume: null,
    yearLow: scored.yearLow,
    yearHigh: scored.yearHigh,
    sector: null,
    industry: null,
    isEtf: false,
    statementDate: scored.statementDate,
    fetchedAt: RETRIEVED,
    history: scored.history,
    canonicalMetadata: canonicalSnapshotMetadata({
      issuerCik: scored.bundle.issuerCik,
      evidenceHash: scored.bundle.evidenceHash,
      scoringPath: "canonical-stored-data",
      generatedAt: RETRIEVED,
      reconciliation: scored.bundle.reconciliation,
    }),
  };
}

describe("Phase 11 evidence persistence", () => {
  it("stores and reloads Companyfacts, filings, dimensions, hashes, and rejected observations", () => {
    const memory = new MemoryEvidenceStore();
    const payload = catPayload();
    const rawPayload = JSON.stringify(payload);
    const written = memory.writeCompanyfacts({
      issuerCik: CAT_CIK,
      sourceUrl: "local://companyfacts/CAT",
      retrievedAt: RETRIEVED,
      sourceIdentity: CAT_CIK,
      rawPayload,
    });
    assert.equal(written.status, "inserted");
    const reloaded = memory.readCompanyfacts(CAT_CIK);
    assert.equal(reloaded.status, "ok");
    assert.equal(reloaded.value?.issuerCik, CAT_CIK);
    assert.equal(reloaded.value?.contentHash, rawContentHash(rawPayload));
    const observations = memory.readCompanyfactsObservations(CAT_CIK);
    assert.equal(observations.status, "ok");
    assert.ok((observations.value ?? []).some((row) => row.accession && row.unit && row.periodEnd));

    const filing = filingObservation();
    const html = "<html>cat</html>";
    const hash = rawContentHash(html);
    assert.equal(memory.writeRawFiling({
      issuerCik: CAT_CIK,
      accession: filing.accession!,
      document: filing.sourceDocument!,
      sourceUrl: filing.filingUrl,
      retrievedAt: RETRIEVED,
      contentHash: hash,
      rawDocument: html,
    }).status, "inserted");
    assert.equal(memory.writeParsedFiling({
      issuerCik: CAT_CIK,
      ticker: "CAT",
      accession: filing.accession!,
      document: filing.sourceDocument!,
      form: "10-K",
      filingDate: "2026-02-01",
      parserVersion: filing.parserVersion,
      contentHash: hash,
      observations: [filing],
      amendmentOfAccession: null,
    }).status, "inserted");
    const parsed = memory.readParsedFiling(CAT_CIK, filing.accession!, filing.sourceDocument!, filing.parserVersion, hash);
    assert.equal(parsed.value?.observations[0]?.scale, 6);
    assert.equal(parsed.value?.observations[0]?.decimals, "-6");
    assert.equal(parsed.value?.observations[0]?.explicitDimensions[0]?.member, "us-gaap:CommonStockMember");
    assert.equal(memory.writeRawFiling({
      issuerCik: CAT_CIK,
      accession: filing.accession!,
      document: filing.sourceDocument!,
      sourceUrl: filing.filingUrl,
      retrievedAt: RETRIEVED,
      contentHash: hash,
      rawDocument: html,
    }).status, "unchanged_identical");
  });

  it("preserves amendments, rejects hash mismatches, missing CIKs, and storage failures", async () => {
    const memory = new MemoryEvidenceStore();
    const original = "<html>original</html>";
    const amendment = "<html>amendment</html>";
    memory.writeRawFiling({
      issuerCik: CAT_CIK,
      accession: "0000018230-26-000001",
      document: "cat.htm",
      sourceUrl: null,
      retrievedAt: RETRIEVED,
      contentHash: rawContentHash(original),
      rawDocument: original,
    });
    memory.writeRawFiling({
      issuerCik: CAT_CIK,
      accession: "0000018230-26-000002",
      document: "cat-a.htm",
      sourceUrl: null,
      retrievedAt: RETRIEVED,
      contentHash: rawContentHash(amendment),
      rawDocument: amendment,
    });
    assert.equal(memory.readRawFiling(CAT_CIK, "0000018230-26-000001", "cat.htm", rawContentHash(original)).status, "ok");
    assert.equal(memory.writeRawFiling({
      issuerCik: CAT_CIK,
      accession: "0000018230-26-000001",
      document: "cat.htm",
      sourceUrl: null,
      retrievedAt: RETRIEVED,
      contentHash: "deadbeef",
      rawDocument: original,
    }).status, "rejected");
    assert.equal(memory.writeCompanyfacts({
      issuerCik: "",
      sourceUrl: "local://x",
      retrievedAt: RETRIEVED,
      sourceIdentity: "x",
      rawPayload: JSON.stringify({ cik: CAT_CIK, facts: {} }),
    }).status, "rejected");
    memory.failReads = true;
    assert.equal(memory.readCompanyfacts(CAT_CIK).status, "store_failure");
    memory.failReads = false;
    memory.failWrites = true;
    assert.equal(memory.writeCompanyfacts({
      issuerCik: CAT_CIK,
      sourceUrl: "local://x",
      retrievedAt: RETRIEVED,
      sourceIdentity: CAT_CIK,
      rawPayload: JSON.stringify(catPayload()),
    }).status, "store_failure");

    const concurrent = new MemoryEvidenceStore();
    const rawPayload = JSON.stringify(catPayload());
    const results = [1, 2, 3].map(() => concurrent.writeCompanyfacts({
      issuerCik: CAT_CIK,
      sourceUrl: "local://companyfacts/CAT",
      retrievedAt: RETRIEVED,
      sourceIdentity: CAT_CIK,
      rawPayload,
    }));
    assert.equal(results.filter((row) => row.status === "inserted").length, 1);
    assert.equal(results.filter((row) => row.status === "unchanged_identical").length, 2);
  });

  it("survives a durable read/write/read cycle and does not activate a production filesystem fallback", () => {
    const root = mkdtempSync(path.join(tmpdir(), "m5-phase11-"));
    try {
      const first = createLocalDurableEvidenceStore(root);
      const rawPayload = JSON.stringify(catPayload());
      assert.equal(first.writeCompanyfacts({
        issuerCik: CAT_CIK,
        sourceUrl: "local://durable/CAT",
        retrievedAt: RETRIEVED,
        sourceIdentity: CAT_CIK,
        rawPayload,
      }).status, "inserted");
      const second = createLocalDurableEvidenceStore(root);
      const reloaded = second.readCompanyfacts(CAT_CIK);
      assert.equal(reloaded.status, "ok");
      assert.equal(reloaded.value?.sourceIdentity, CAT_CIK);
      assert.equal((reloaded.value?.payload as { cik?: number | string }).cik != null, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

    resetEvidenceStoreAdapter();
    const missing = reconcileCanonicalStoredEvidence({ ticker: "CAT", retrievedAt: RETRIEVED });
    assert.equal(missing.identityValid, false);
    assert.match(missing.rejectionReason ?? "", /adapter is not selected|missing/);
    const database = createDatabaseEvidenceStore(null);
    assert.equal(database.readCompanyfacts(CAT_CIK).status, "store_failure");
    activateFilesystemEvidenceStoreForTests();
  });

  it("invalidates parsed evidence when the parser version changes and keeps the original parse", () => {
    const memory = new MemoryEvidenceStore();
    const filing = filingObservation();
    const hash = rawContentHash("<html>cat</html>");
    memory.writeParsedFiling({
      issuerCik: CAT_CIK,
      ticker: "CAT",
      accession: filing.accession!,
      document: filing.sourceDocument!,
      form: "10-K",
      filingDate: "2026-02-01",
      parserVersion: "parser-a",
      contentHash: hash,
      observations: [filing],
      amendmentOfAccession: null,
    });
    memory.writeParsedFiling({
      issuerCik: CAT_CIK,
      ticker: "CAT",
      accession: filing.accession!,
      document: filing.sourceDocument!,
      form: "10-K",
      filingDate: "2026-02-01",
      parserVersion: "parser-b",
      contentHash: hash,
      observations: [{ ...filing, parserVersion: "parser-b", numericValue: 101 }],
      amendmentOfAccession: null,
    });
    assert.equal(memory.readParsedFiling(CAT_CIK, filing.accession!, filing.sourceDocument!, "parser-a", hash).value?.observations[0]?.numericValue, 100);
    assert.equal(memory.readParsedFiling(CAT_CIK, filing.accession!, filing.sourceDocument!, "parser-b", hash).value?.observations[0]?.numericValue, 101);
    assert.equal(extractCompanyfactsObservations({ issuerCik: CAT_CIK, payload: catPayload(), contentHash: "abc" }).length > 0, true);
  });
});

describe("Phase 11 snapshot integrity and cache correctness", () => {
  it("rejects legacy, mismatched, stale, and predecessor snapshots and accepts a validated canonical snapshot", () => {
    const scored = scoreCanonicalStoredData({ ticker: "CAT", price: 150, bars: bars(), companyfacts: catPayload(), coverageGates: false, retrievedAt: RETRIEVED });
    const canonical = snapshotFromScore("CAT", scored);
    assert.equal(validateCanonicalSnapshot(canonical).accepted, true);

    assert.equal(validateCanonicalSnapshot({ ...canonical, canonicalMetadata: null }).accepted, false);
    assert.equal(validateCanonicalSnapshot({
      ...canonical,
      canonicalMetadata: { ...canonical.canonicalMetadata!, methodologyVersion: "4" },
    }).reasons.includes("methodology version is incompatible"), true);
    assert.equal(validateCanonicalSnapshot({
      ...canonical,
      canonicalMetadata: { ...canonical.canonicalMetadata!, reconciliationVersion: "legacy" },
    }).reasons.includes("reconciliation version is incompatible"), true);
    assert.equal(validateCanonicalSnapshot({
      ...canonical,
      canonicalMetadata: { ...canonical.canonicalMetadata!, identityMapVersion: "stale" },
    }).reasons.includes("identity version is stale"), true);
    assert.equal(validateCanonicalSnapshot(canonical, { evidenceHash: "other" }).reasons.includes("evidence hash does not match"), true);
    assert.equal(validateCanonicalSnapshot({
      ...canonical,
      canonicalMetadata: {
        ...canonical.canonicalMetadata!,
        metricFreshness: {
          ...canonical.canonicalMetadata!.metricFreshness,
          annual_revenue: { status: "STALE", scoringEligible: false, periodEnd: "2020-12-31", rejectionReason: "STALE" },
        },
      },
    }).reasons.some((reason) => reason.includes("stale")), true);
    assert.equal(validateCanonicalSnapshot({
      symbol: "XOM",
      revenue: 1,
      eps: 1,
      marketCap: 1,
      canonicalMetadata: { ...canonical.canonicalMetadata!, issuerCik: "0000034088" },
    }).accepted, false);
    assert.equal(validateCanonicalSnapshot({
      ...canonical,
      canonicalMetadata: { ...canonical.canonicalMetadata!, scoringPath: "canonical-stored-data", requiredMetricsReconciled: false },
    }).accepted, false);
    const legacy = { ...canonical, revenue: 42, canonicalMetadata: undefined };
    assert.equal(validateCanonicalSnapshot(legacy).accepted, false);
    assert.notEqual(scoreSnapshot({ ...canonical }).score, undefined);
  });

  it("keeps cold and warm outputs identical and refuses cross-issuer or failed-read cache trust", () => {
    clearCanonicalStoredDataCache();
    const facts = catPayload();
    const cold = reconcileCanonicalStoredEvidence({ ticker: "CAT", companyfacts: facts, retrievedAt: RETRIEVED });
    const warm = reconcileCanonicalStoredEvidence({ ticker: "CAT", companyfacts: facts, retrievedAt: RETRIEVED });
    assert.equal(warm.cacheHit, true);
    assert.deepEqual(warm.reconciliation.map((row) => [row.metric, row.status, row.scoringEligible]), cold.reconciliation.map((row) => [row.metric, row.status, row.scoringEligible]));
    assert.equal(warm.evidenceHash, cold.evidenceHash);
    const other = reconcileCanonicalStoredEvidence({ ticker: "MMM", companyfacts: facts, retrievedAt: RETRIEVED });
    assert.equal(other.identityValid, false);
    const changed = reconcileCanonicalStoredEvidence({
      ticker: "CAT",
      companyfacts: { ...(facts as object), marker: "changed" },
      retrievedAt: RETRIEVED,
    });
    assert.equal(changed.cacheHit, false);
    assert.notEqual(changed.evidenceHash, cold.evidenceHash);
    const versioned = reconcileCanonicalStoredEvidence({ ticker: "CAT", companyfacts: facts, retrievedAt: "2026-12-25T00:00:00.000Z" });
    assert.equal(versioned.cacheHit, false);
    assert.equal(CANONICAL_RECONCILIATION_VERSION.startsWith("m5-phase11"), true);

    const memory = new MemoryEvidenceStore();
    activateEvidenceStoreAdapter({ kind: "memory", memoryStore: memory });
    memory.failReads = true;
    const failed = reconcileCanonicalStoredEvidence({ ticker: "CAT", retrievedAt: RETRIEVED });
    assert.equal(failed.identityValid, false);
    assert.equal(failed.rows.length, 0);
    activateFilesystemEvidenceStoreForTests();
  });
});

describe("Phase 11 consumer parity and universe integrity", () => {
  it("keeps CAT metrics identical across stock, ranking, stored on-demand, isolated on-demand, and refresh", async () => {
    const facts = catPayload();
    const stock = await buildValidatedSnapshot("CAT", store("CAT"));
    const ranking = scoreCanonicalStoredData({ ticker: "CAT", price: 150, bars: bars(), coverageGates: true, retrievedAt: RETRIEVED });
    const stored = await buildStoredOnDemandSnapshot("CAT", store("CAT"));
    const isolated = buildOnDemandSnapshot("CAT", isolatedStore("CAT"));
    const refresh = scoreSharedRefreshEvidence({ ticker: "CAT", issuerCik: CAT_CIK, companyfacts: facts, retrievedAt: RETRIEVED });
    assert.equal(stock.revenue, ranking.revenue);
    assert.equal(stock.revenue, stored?.revenue);
    assert.equal(stock.revenue, isolated?.revenue);
    assert.equal(ranking.revenue, refresh.revenue);
    assert.equal(validateCanonicalSnapshot(stock).accepted, true);
    assert.equal(validateCanonicalSnapshot(stored).accepted, true);
    assert.equal(validateCanonicalSnapshot(isolated).accepted, true);
    assert.notEqual(stock.revenue, 1);
  });

  it("preserves all 518 members and separates identity, instrument, evidence, and score eligibility", () => {
    const universe = loadPublishedUniverse();
    assert.equal(universe.length, 518);
    const duplicate = new Set(["GOOGL", "GOOG", "FOXA", "FOX", "NWSA", "NWS"]);
    const outside = new Set(["AES", "ALAB", "ALNY", "ARE", "ARM", "ASML", "CCEP", "CRWV", "FER", "MELI", "MOS", "MSTR", "NBIS", "PDD", "RKLB", "SHOP", "SPCX", "TECH", "TRI"]);
    const instrumentReview = new Set(["ACN", "ALLE", "AMCR", "AON", "APTV", "BG", "CCL", "CRH", "ETN", "FLEX", "LIN", "LYB", "MDT", "NCLH", "SLB", "STX", "SW", "STE", "TEL", "VMRK", "WTW"]);
    const counts = {
      identityVerified: 0,
      instrumentReview: 0,
      duplicateCik: 0,
      outsideAudit: 0,
      unresolved: 0,
      evidenceAccepted: 0,
      scoringEligible: 0,
      excludedFromScoring: 0,
    };
    for (const member of universe) {
      const ticker = member.symbol;
      const cik = resolveAuthoritativeIssuerCik(ticker);
      const facts = cik ? loadLocalCompanyfacts(cik) : null;
      const bundle = reconcileCanonicalStoredEvidence({ ticker, companyfacts: facts, retrievedAt: RETRIEVED });
      if (bundle.identityValid) counts.identityVerified += 1;
      else counts.unresolved += 1;
      if (duplicate.has(ticker)) counts.duplicateCik += 1;
      if (outside.has(ticker)) counts.outsideAudit += 1;
      if (instrumentReview.has(ticker)) counts.instrumentReview += 1;
      if (bundle.reconciliation.some((row) => reconciliationAllowsScoring(row))) counts.evidenceAccepted += 1;
      const scored = scoreCanonicalStoredData({ ticker, price: 10, bars: bars(), coverageGates: true, companyfacts: facts, retrievedAt: RETRIEVED });
      const result = scoreSnapshot({
        price: scored.price,
        pe: scored.pe,
        revenueGrowth: scored.revenueGrowth,
        netMargin: scored.netMargin,
        currentRatio: scored.currentRatio,
        debtToEquity: scored.debtToEquity,
        revenue: scored.revenue,
        operatingIncome: scored.operatingIncome,
        shareholdersEquity: scored.shareholdersEquity,
        operatingCashFlow: scored.operatingCashFlow,
        cash: scored.cash,
        currentLiabilities: scored.currentLiabilities,
        currentAssets: scored.currentAssets,
        inventory: scored.inventory,
        totalDebt: scored.totalDebt,
        interestExpense: scored.interestExpense,
        exceptionalGainLoss: scored.exceptionalGainLoss,
        eps: scored.eps,
        yearLow: scored.yearLow,
        yearHigh: scored.yearHigh,
        history: scored.history,
        sector: null,
        industry: null,
        statementDate: scored.statementDate,
      });
      if (result.score != null) counts.scoringEligible += 1;
      else counts.excludedFromScoring += 1;
    }
    assert.equal(counts.duplicateCik, 6);
    assert.equal(counts.outsideAudit, 19);
    assert.equal(counts.instrumentReview, 21);
    assert.equal(counts.identityVerified + counts.unresolved, 518);
    assert.equal(counts.scoringEligible + counts.excludedFromScoring, 518);
    assert.equal(universe.some((row) => row.symbol === "XOM"), true);
    assert.equal(resolveAuthoritativeIssuerCik("XOM"), XOM_CIK);
    console.log(JSON.stringify({ phase11Universe: counts }));
  });
});
