import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { activateEvidenceStoreAdapter } from "./canonical-evidence-select";
import { isDatabaseEvidenceStore } from "./canonical-evidence-database";
import { resetEvidenceStoreAdapter } from "./canonical-evidence-store";
import {
  clearCanonicalStoredDataCache,
  evaluateDatabaseScoringEligibility,
  scoreCanonicalStoredData,
} from "./canonical-stored-data";
import { assembleCanonicalPublication } from "./ranking-publication";
import { activateFilesystemEvidenceStoreForTests } from "./m5-test-evidence";
import {
  B1_POSTWRITE_JSON,
  STAGE2_INVENTORY_SHA256,
  STAGE2_POSTWRITE_JSON_SHA256,
  createCacheOnlyEvidenceClient,
  loadUniverseScoringEvidence,
  mutateCacheOnlyEvidence,
  runUniverseScoringProof,
} from "./canonical-universe-scoring-proof";

function sha256(filePath: string) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex").toUpperCase();
}

async function scoreTicker(ticker: string, issuerCik: string, tables = loadUniverseScoringEvidence(process.cwd(), [ticker])) {
  resetEvidenceStoreAdapter();
  clearCanonicalStoredDataCache();
  const store = activateEvidenceStoreAdapter({
    kind: "database",
    databaseClient: createCacheOnlyEvidenceClient(tables),
  });
  assert.equal(isDatabaseEvidenceStore(store), true);
  if (!isDatabaseEvidenceStore(store)) throw new Error("database adapter was not selected");
  await store.preloadScoringEvidence(issuerCik, ticker);
  const companyfacts = store.readCompanyfacts(issuerCik);
  const eligibility = evaluateDatabaseScoringEligibility({
    ticker,
    issuerCik,
    evidenceHash: companyfacts.value?.contentHash ?? null,
    companyfacts: companyfacts.value?.payload ?? null,
  });
  const scored = scoreCanonicalStoredData({
    ticker,
    price: 100,
    bars: [],
    coverageGates: true,
  });
  return { eligibility, scored, tables };
}

afterEach(() => {
  resetEvidenceStoreAdapter();
  activateFilesystemEvidenceStoreForTests();
  clearCanonicalStoredDataCache();
});

describe("B1 cache-only universe scoring proof", { concurrency: false }, () => {
  it("keeps ranking and stock-page consumers on the same canonical scoring function", () => {
    const ranking = readFileSync(path.join(process.cwd(), "scripts", "publish-top-rated.ts"), "utf8");
    const stock = readFileSync(path.join(process.cwd(), "src", "lib", "validated-snapshot.ts"), "utf8");
    assert.match(ranking, /scoreCanonicalStoredData/);
    assert.match(stock, /scoreCanonicalStoredData/);
    assert.match(ranking, /coverageGates: true/);
    assert.match(stock, /coverageGates: true/);
    assert.doesNotMatch(ranking, /scoreInputsFromStoredData\(/);
    assert.doesNotMatch(stock, /scoreInputsFromStoredData\(/);
  });

  it("fails closed on hash mismatch, missing metrics, invalid provenance, and stale snapshots", async () => {
    const hashMismatch = await scoreTicker("ORCL", "0001341439", mutateCacheOnlyEvidence(
      loadUniverseScoringEvidence(process.cwd(), ["ORCL"]),
      "ORCL",
      ({ companyfacts }) => {
        if (companyfacts) companyfacts.contentHash = "00".repeat(32);
      },
    ));
    assert.equal(hashMismatch.eligibility.eligible, false);
    assert.equal(hashMismatch.scored.revenue, null);

    const missingMetric = await scoreTicker("ORCL", "0001341439", mutateCacheOnlyEvidence(
      loadUniverseScoringEvidence(process.cwd(), ["ORCL"]),
      "ORCL",
      ({ metrics }) => {
        const index = metrics.findIndex((row) => row.metric === "annual_revenue");
        if (index >= 0) metrics.splice(index, 1);
      },
    ));
    assert.equal(missingMetric.eligibility.eligible, false);
    assert.match(missingMetric.eligibility.reason ?? "", /annual_revenue/);

    const badProvenance = await scoreTicker("ORCL", "0001341439", mutateCacheOnlyEvidence(
      loadUniverseScoringEvidence(process.cwd(), ["ORCL"]),
      "ORCL",
      ({ metrics }) => {
        const row = metrics.find((item) => item.metric === "annual_revenue");
        if (row) row.source_observation_refs = ["filing:invalid"];
      },
    ));
    assert.equal(badProvenance.eligibility.eligible, false);

    const stale = await scoreTicker("ORCL", "0001341439", mutateCacheOnlyEvidence(
      loadUniverseScoringEvidence(process.cwd(), ["ORCL"]),
      "ORCL",
      ({ snapshot }) => {
        if (!snapshot) return;
        snapshot.parser_version = "legacy-parser";
      },
    ));
    assert.equal(stale.eligibility.eligible, false);
    assert.equal(stale.scored.revenue, null);
  });

  it("does not carry a legacy ranking score forward as a current Methodology 5 result", () => {
    const published = assembleCanonicalPublication({
      members: [{ symbol: "CAT", name: "Caterpillar", indexes: ["sp500"] }],
      previous: new Map([["CAT", {
        symbol: "CAT",
        name: "Caterpillar",
        score: 71,
        band: "Solid",
        indexes: ["sp500"],
        price: 100,
        marketCap: 1,
        pe: 10,
        annualPe: null,
        revenueGrowth: 0.1,
        netMargin: 0.1,
        currentRatio: 1,
        debtToEquity: 1,
        value: 70,
        growth: 70,
        quality: 70,
        health: 70,
        momentum: 70,
        sector: "Industrials",
        industry: "Farm Machinery",
        industryGroup: "general",
        methodologyVersion: "5",
        scoreStatus: "current",
      }]]),
      current: new Map([["CAT", {
        symbol: "CAT",
        name: "Caterpillar",
        score: null,
        band: null,
        indexes: ["sp500"],
        price: 100,
        marketCap: null,
        pe: null,
        annualPe: null,
        revenueGrowth: null,
        netMargin: null,
        currentRatio: null,
        debtToEquity: null,
        value: null,
        growth: null,
        quality: null,
        health: null,
        momentum: null,
        sector: "Industrials",
        industry: "Farm Machinery",
        industryGroup: "general",
        methodologyVersion: "5",
        scoreStatus: "unavailable",
        unscoredReason: "insufficient-inputs",
      }]]),
    });
    assert.equal(published[0]?.score, null);
    assert.equal(published[0]?.scoreStatus, "unavailable");
  });

  it("proves cache-only scoring across all 518 published members", { timeout: 1_800_000 }, async () => {
    assert.equal(sha256(path.join(process.cwd(), "src", "data", "stage2-derivation-approved-inventory.json")), STAGE2_INVENTORY_SHA256);
    assert.equal(sha256(path.join(process.cwd(), B1_POSTWRITE_JSON)), STAGE2_POSTWRITE_JSON_SHA256);
    const report = await runUniverseScoringProof({ writeReport: true });
    assert.equal(report.universeCount, 518);
    assert.equal(report.uniqueCikCount, 515);
    assert.equal(report.stage2TickerCount, 515);
    assert.equal(report.stage2CikCount, 512);
    assert.equal(report.eligibleSnapshots, 422);
    assert.equal(report.incompleteSnapshots, 93);
    assert.equal(report.eligiblePassed, 422);
    assert.equal(report.incompleteFailedClosed, 93);
    assert.equal(report.protected.CAT?.databaseScoringEligible, false);
    assert.equal(report.protected.CAT?.methodology5Score, null);
    assert.equal(report.protected.ACN?.databaseScoringEligible, false);
    assert.equal(report.protected.ACN?.methodology5Score, null);
    assert.equal(report.protected.ORCL?.databaseScoringEligible, true);
    assert.equal(report.protected.ORCL?.snapshotIntegrityAccepted, true);
    assert.equal(report.rankingStockPageMismatches, 0);
    assert.equal(report.legacyCarryForwardCount, 0);
    assert.deepEqual(report.missingTickers, []);
    assert.deepEqual(report.duplicateTickers, []);
    assert.deepEqual(report.unexpectedTickers, []);
    assert.equal(report.tickers.some((row) => row.snapshotStatus !== "eligible" && row.methodology5Score != null), false);
    assert.equal(report.ok, true);
    assert.equal(sha256(path.join(process.cwd(), "src", "data", "stage2-derivation-approved-inventory.json")), STAGE2_INVENTORY_SHA256);
    assert.equal(sha256(path.join(process.cwd(), B1_POSTWRITE_JSON)), STAGE2_POSTWRITE_JSON_SHA256);
  });
});
