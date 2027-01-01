import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { approvedPreservedEvidence, approvedAcceptedEvidence, approvedRecoveryEvidence } from "./canonical-universe-recovery-approved";
import { loadStage2FrozenInventory } from "./canonical-universe-stage2-inventory";
import {
  evaluateStage2Postwrite,
  evaluateStage2Prewrite,
  jsonValuesEqual,
} from "./canonical-universe-stage2-reconciliation";

const PREWRITE_SQL = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "stage2-derivation-prewrite.sql"));
const POSTWRITE_SQL = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "stage2-derivation-postwrite.sql"));
const WRITER_SOURCE = readFileSync(path.join(process.cwd(), "src", "lib", "canonical-evidence-ingest-writer.ts"));
const RUNNER_SOURCE = readFileSync(path.join(process.cwd(), "scripts", "run-universe-canonical-stage2.ts"), "utf8");
const LAUNCHER_SOURCE = readFileSync(path.join(process.cwd(), "scripts", "run-phase12-stage2-derivation.ps1"), "utf8");
const STAGE1_POSTWRITE_SQL = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "stage1-recovery-postwrite.sql"));

function sha256(buffer: Buffer) {
  return createHash("sha256").update(buffer).digest("hex").toUpperCase();
}

function presentRow(row: { issuerCik: string; contentHash: string; observationCount: number }) {
  return {
    issuer_cik: row.issuerCik,
    expected_hash: row.contentHash,
    expected_observation_count: row.observationCount,
    raw_row_count: 1,
    stored_hash: row.contentHash,
    computed_hash: row.contentHash,
    observation_count: row.observationCount,
  };
}

function session() {
  return {
    database_name: "postgres",
    current_user: "postgres",
    session_user: "postgres",
    transaction_read_only: "on",
    duplicate_raw_identities: [],
    duplicate_raw_ciks: [],
    unexpected_ciks: [],
    orphan_observation_ciks: [],
  };
}

function preservedDerivedRows() {
  return Array.from({ length: 15 }, (_, index) => ({
    ticker: ["CAT", "ORCL", "ACN"][index % 3],
    metric: `preserved_${index}`,
  }));
}

function preservedSnapshotRows() {
  return [
    { ticker: "CAT", required_metrics_reconciled: false },
    { ticker: "ORCL", required_metrics_reconciled: true },
    { ticker: "ACN", required_metrics_reconciled: false },
  ];
}

function prewriteFixture() {
  return {
    collector: "m5-stage2-derivation-prewrite",
    ...session(),
    production_totals: {
      companyfacts_raw_rows: 515,
      companyfacts_observation_rows: 13042621,
      derived_metric_rows: 15,
      snapshot_rows: 3,
    },
    present_matches: [...approvedPreservedEvidence(), ...approvedAcceptedEvidence(), ...approvedRecoveryEvidence()].map(presentRow),
    stage2_derived_rows: [] as Array<Record<string, unknown>>,
    stage2_snapshot_rows: [] as Array<Record<string, unknown>>,
    preserved_derived_rows: preservedDerivedRows(),
    preserved_snapshot_rows: preservedSnapshotRows(),
  };
}

function postwriteFixture() {
  const inventory = loadStage2FrozenInventory();
  return {
    collector: "m5-stage2-derivation-postwrite",
    ...session(),
    production_totals: {
      companyfacts_raw_rows: 515,
      companyfacts_observation_rows: 13042621,
      derived_metric_rows: inventory.expectedDerivedTotal,
      snapshot_rows: inventory.expectedSnapshotTotal,
    },
    present_matches: [...approvedPreservedEvidence(), ...approvedAcceptedEvidence(), ...approvedRecoveryEvidence()].map(presentRow),
    stage2_derived_rows: inventory.tickers.flatMap((ticker) => ticker.acceptedMetrics),
    stage2_snapshot_rows: inventory.tickers.map((ticker) => ticker.snapshot),
    preserved_derived_rows: preservedDerivedRows(),
    preserved_snapshot_rows: preservedSnapshotRows(),
    duplicate_derived_identities: [],
    duplicate_snapshot_identities: [],
    unexpected_derived_tickers: [],
    unexpected_snapshot_tickers: [],
    orphan_derived_rows: [],
    orphan_snapshot_rows: [],
  };
}

describe("M5 stage 2 SQL-editor reconciliation", () => {
  it("keeps Stage 1 evidence hashes and original writer bytes unchanged", () => {
    assert.equal(sha256(WRITER_SOURCE), "27C00CEF2F7BFEB6DAC145DE6E48E359AA51835C317C4B2F5D263E453183DAB5");
    assert.equal(sha256(STAGE1_POSTWRITE_SQL), "09F07A5A62FD549FE6CFA86F8177B0C2FCEB9314A57A217DA3B30777B9950883");
    assert.match(PREWRITE_SQL.toString("utf8"), /repeatable read read only/);
    assert.match(POSTWRITE_SQL.toString("utf8"), /repeatable read read only/);
    assert.match(PREWRITE_SQL.toString("utf8"), /Do not run as sec_ticker_ingest, service_role, or canonical_scoring_read/);
    assert.doesNotMatch(PREWRITE_SQL.toString("utf8"), /insert into|update |delete from|drop |alter /i);
    assert.doesNotMatch(POSTWRITE_SQL.toString("utf8"), /insert into|update |delete from|drop |alter /i);
    const inventory = loadStage2FrozenInventory();
    assert.equal(inventory.acceptedMetricWrites, 2889);
    assert.equal(inventory.eligibleSnapshots, 422);
    assert.equal(inventory.incompleteSnapshots, 93);
    assert.equal(inventory.expectedDerivedTotal, 2904);
    assert.equal(inventory.expectedSnapshotTotal, 518);
  });

  it("accepts a passing pre-write reconciliation and fails closed on discrepancies", () => {
    assert.equal(evaluateStage2Prewrite(prewriteFixture()).ok, true);
    assert.throws(() => evaluateStage2Prewrite({
      ...prewriteFixture(),
      current_user: "sec_ticker_ingest",
      session_user: "sec_ticker_ingest",
    }), /postgres|writer or scoring-read/);
    assert.throws(() => evaluateStage2Prewrite({
      ...prewriteFixture(),
      transaction_read_only: "off",
    }), /not read-only/);
    const hashMismatch = prewriteFixture();
    hashMismatch.present_matches[3]!.stored_hash = "00".repeat(32);
    assert.throws(() => evaluateStage2Prewrite(hashMismatch), /hash mismatch/);
    const preexisting = prewriteFixture();
    preexisting.stage2_derived_rows = [{ ticker: "A" }];
    assert.throws(() => evaluateStage2Prewrite(preexisting), /already present/);
    assert.throws(() => evaluateStage2Prewrite({
      ...prewriteFixture(),
      production_totals: {
        companyfacts_raw_rows: 515,
        companyfacts_observation_rows: 13042621,
        derived_metric_rows: 16,
        snapshot_rows: 3,
      },
    }), /derived metric count is not 15/);
  });

  it("accepts a passing post-write reconciliation and fails closed on incomplete or conflicting writes", () => {
    const passing = evaluateStage2Postwrite(postwriteFixture());
    assert.equal(passing.ok, true);
    assert.equal(passing.stage2TickerCount, 515);
    assert.equal(passing.acceptedMetricWrites, 2889);
    assert.equal(passing.eligibleSnapshots, 422);
    assert.equal(passing.incompleteSnapshots, 93);
    assert.equal(passing.derivedMetricCount, 2904);
    assert.equal(passing.snapshotCount, 518);
    assert.equal(passing.protectedCiksUnchanged, true);

    const missingTicker = postwriteFixture();
    missingTicker.stage2_snapshot_rows = missingTicker.stage2_snapshot_rows.slice(1);
    assert.throws(() => evaluateStage2Postwrite(missingTicker), /snapshot count does not match/);

    const valueMismatch = postwriteFixture();
    valueMismatch.stage2_derived_rows[0]!.metric_value = 1;
    assert.throws(() => evaluateStage2Postwrite(valueMismatch), /value mismatch/);

    const incompleteMarkedValid = postwriteFixture();
    const incomplete = incompleteMarkedValid.stage2_snapshot_rows.find((row) => row.required_metrics_reconciled === false);
    assert.ok(incomplete);
    incomplete!.required_metrics_reconciled = true;
    assert.throws(() => evaluateStage2Postwrite(incompleteMarkedValid), /eligibility mismatch|cannot be marked valid/);

    assert.throws(() => evaluateStage2Postwrite({
      ...postwriteFixture(),
      production_totals: {
        companyfacts_raw_rows: 515,
        companyfacts_observation_rows: 13042621,
        derived_metric_rows: 15,
        snapshot_rows: 3,
      },
    }), /derived metric count is not 2904/);
    assert.throws(() => evaluateStage2Postwrite({
      ...postwriteFixture(),
      unexpected_derived_tickers: ["ZZZZ"],
    }), /unexpected derived tickers/);
  });

  it("compares JSON provenance independently of object-key order without weakening value checks", () => {
    assert.equal(jsonValuesEqual(
      { b: 1, a: 2 },
      { a: 2, b: 1 },
    ), true);
    assert.equal(jsonValuesEqual(
      { outer: { b: true, a: null }, keep: "x" },
      { keep: "x", outer: { a: null, b: true } },
    ), true);
    assert.equal(jsonValuesEqual(["annual_revenue", "net_income"], ["net_income", "annual_revenue"]), false);
    assert.equal(jsonValuesEqual({ a: 1 }, { a: 1, b: 2 }), false);
    assert.equal(jsonValuesEqual({ a: 1, b: 2 }, { a: 1 }), false);
    assert.equal(jsonValuesEqual({ a: 1 }, { a: 2 }), false);
    assert.equal(jsonValuesEqual({ a: 1 }, { a: "1" }), false);
    assert.equal(jsonValuesEqual({ a: true }, { a: 1 }), false);
    assert.equal(jsonValuesEqual({ a: null }, { a: false }), false);

    const inventoryFreshness = loadStage2FrozenInventory().tickers.find((row) => row.ticker === "A")!.snapshot.metric_freshness;
    const reorderedFreshness = {
      net_income: {
        status: inventoryFreshness.net_income.status,
        periodEnd: inventoryFreshness.net_income.periodEnd,
        rejectionReason: inventoryFreshness.net_income.rejectionReason,
        scoringEligible: inventoryFreshness.net_income.scoringEligible,
      },
      annual_revenue: {
        status: inventoryFreshness.annual_revenue.status,
        periodEnd: inventoryFreshness.annual_revenue.periodEnd,
        rejectionReason: inventoryFreshness.annual_revenue.rejectionReason,
        scoringEligible: inventoryFreshness.annual_revenue.scoringEligible,
      },
      annual_diluted_eps: {
        status: inventoryFreshness.annual_diluted_eps.status,
        periodEnd: inventoryFreshness.annual_diluted_eps.periodEnd,
        rejectionReason: inventoryFreshness.annual_diluted_eps.rejectionReason,
        scoringEligible: inventoryFreshness.annual_diluted_eps.scoringEligible,
      },
      shares_outstanding: {
        status: inventoryFreshness.shares_outstanding.status,
        periodEnd: inventoryFreshness.shares_outstanding.periodEnd,
        rejectionReason: inventoryFreshness.shares_outstanding.rejectionReason,
        scoringEligible: inventoryFreshness.shares_outstanding.scoringEligible,
      },
    };
    assert.equal(JSON.stringify(reorderedFreshness) === JSON.stringify(inventoryFreshness), false);
    assert.equal(jsonValuesEqual(reorderedFreshness, inventoryFreshness), true);

    const changedFreshness = {
      ...reorderedFreshness,
      annual_revenue: {
        ...reorderedFreshness.annual_revenue,
        status: "STALE",
      },
    };
    assert.equal(jsonValuesEqual(changedFreshness, inventoryFreshness), false);

    const reorderedPostwrite = postwriteFixture();
    const firstSnapshot = reorderedPostwrite.stage2_snapshot_rows[0]!;
    firstSnapshot.metric_freshness = reorderedFreshness;
    assert.equal(evaluateStage2Postwrite(reorderedPostwrite).ok, true);

    const mismatchedPostwrite = postwriteFixture();
    mismatchedPostwrite.stage2_snapshot_rows[0]!.metric_freshness = changedFreshness;
    assert.throws(() => evaluateStage2Postwrite(mismatchedPostwrite), /snapshot provenance mismatch/);
  });

  it("requires SQL-editor pre-write reconciliation before Stage 2 writes", () => {
    assert.match(RUNNER_SOURCE, /--execute-stage2-derivation/);
    assert.match(RUNNER_SOURCE, /--prewrite-reconciliation/);
    assert.match(RUNNER_SOURCE, /evaluateStage2Prewrite/);
    assert.match(RUNNER_SOURCE, /POSTWRITE_RECONCILIATION_REQUIRED/);
    assert.match(RUNNER_SOURCE, /must not use sec_ticker_ingest, service_role, or canonical_scoring_read/);
    assert.match(LAUNCHER_SOURCE, /Read-Host 'Enter the existing sec_ticker_ingest password' -AsSecureString/);
    assert.match(LAUNCHER_SOURCE, /NOT YET AUTHORIZED/);
    assert.doesNotMatch(LAUNCHER_SOURCE, /execute-full-universe/);
  });
});
