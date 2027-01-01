import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  dryRunUniverseIssuer,
  estimateUniverseFetchSeconds,
  publishedUniverseMembers,
  remainingUniverseMembers,
  SHARED_CIK_TICKER_PAIRS,
  uniqueCikObservationCount,
  uniqueIssuerCiks,
  universeIdentityResolver,
} from "./canonical-universe-dry-run";
import { loadReconciledCompanyfactsFixture } from "./canonical-derivation";
import { assertSecureEvidenceIngestUrl } from "./canonical-evidence-ingest-writer";

const RETRIEVED = "2026-12-30T00:00:00.000Z";
const SCRIPT = readFileSync(path.join(process.cwd(), "scripts", "dry-run-universe-canonical-evidence.ts"), "utf8");

describe("M5 full-universe canonical evidence dry-run", () => {
  it("covers the published 518-member map and leaves 515 tickers without production Companyfacts", () => {
    const members = publishedUniverseMembers();
    assert.equal(members.length, 518);
    assert.equal(uniqueIssuerCiks(members).length, 515);
    const remaining = remainingUniverseMembers(members);
    assert.equal(remaining.length, 515);
    assert.equal(uniqueIssuerCiks(remaining).length, 512);
    assert.equal(remaining.some((row) => row.ticker === "ORCL" || row.ticker === "CAT" || row.ticker === "ACN"), false);
    assert.deepEqual(SHARED_CIK_TICKER_PAIRS.map((pair) => [...pair]), [["FOX", "FOXA"], ["GOOG", "GOOGL"], ["NWS", "NWSA"]]);
    assert.equal(uniqueCikObservationCount([
      { issuerCik: "0001652044", observationCount: 10 },
      { issuerCik: "0001652044", observationCount: 10 },
    ]), 10);
  });

  it("fails closed when a ticker CIK does not match the bundled identity map", () => {
    const resolver = universeIdentityResolver();
    assert.equal(resolver("ORCL", "0000018230"), null);
    assert.equal(resolver("NOTATICKER", "0001341439"), null);
    const orcl = resolver("ORCL", "0001341439");
    assert.equal(orcl?.cik, "0001341439");
  });

  it("dry-runs ORCL as scoring-eligible and keeps CAT and ACN incomplete", async () => {
    const orcl = loadReconciledCompanyfactsFixture("0001341439");
    const cat = loadReconciledCompanyfactsFixture("0000018230");
    const acn = loadReconciledCompanyfactsFixture("0001467373");
    assert.ok(orcl && cat && acn);

    const orclResult = await dryRunUniverseIssuer({
      ticker: "ORCL",
      issuerCik: "0001341439",
      rawPayload: orcl.rawPayload,
      sourceUrl: "https://data.sec.gov/api/xbrl/companyfacts/CIK0001341439.json",
      retrievedAt: RETRIEVED,
      fetchStatus: "cached",
    });
    const catResult = await dryRunUniverseIssuer({
      ticker: "CAT",
      issuerCik: "0000018230",
      rawPayload: cat.rawPayload,
      sourceUrl: "https://data.sec.gov/api/xbrl/companyfacts/CIK0000018230.json",
      retrievedAt: RETRIEVED,
      fetchStatus: "cached",
    });
    const acnResult = await dryRunUniverseIssuer({
      ticker: "ACN",
      issuerCik: "0001467373",
      rawPayload: acn.rawPayload,
      sourceUrl: "https://data.sec.gov/api/xbrl/companyfacts/CIK0001467373.json",
      retrievedAt: RETRIEVED,
      fetchStatus: "cached",
    });

    assert.equal(orclResult.ingestStatus, "accepted");
    assert.equal(orclResult.observationCount, 26733);
    assert.equal(orclResult.requiredMetricsReconciled, true);
    assert.equal(orclResult.snapshotValid, true);
    assert.equal(catResult.ingestStatus, "accepted");
    assert.equal(catResult.requiredMetricsReconciled, false);
    assert.equal(catResult.snapshotValid, false);
    assert.ok(catResult.missingRequiredMetrics.includes("net_income"));
    assert.equal(acnResult.ingestStatus, "accepted");
    assert.equal(acnResult.requiredMetricsReconciled, false);
    assert.equal(acnResult.snapshotValid, false);
    assert.ok(acnResult.missingRequiredMetrics.includes("shares_outstanding"));
  });

  it("refuses production writes and keeps the dry-run script non-executing", () => {
    assert.throws(
      () => assertSecureEvidenceIngestUrl("postgresql://sec_ticker_ingest:secret@db.egmjrygfanjnsfldzmsy.supabase.co:5432/postgres"),
      /production evidence ingestion is blocked/,
    );
    assert.match(SCRIPT, /universe dry-run refuses production writes/);
    assert.doesNotMatch(SCRIPT, /--execute writes/);
    assert.equal(estimateUniverseFetchSeconds(512), 103);
  });
});
