import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  approvedAcceptedEvidence,
  approvedPreservedEvidence,
  approvedRecoveryEvidence,
  assertApprovedStage1EvidenceInventory,
} from "./canonical-universe-recovery-approved";
import {
  evaluateStage1RecoveryPostwrite,
  evaluateStage1RecoveryPrewrite,
} from "./canonical-universe-recovery-reconciliation";
import { STAGE1_RECOVERY_CIKS } from "./canonical-universe-recovery";

const PREWRITE_SQL = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "stage1-recovery-prewrite.sql"));
const POSTWRITE_SQL = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "stage1-recovery-postwrite.sql"));
const WRITER_SOURCE = readFileSync(path.join(process.cwd(), "src", "lib", "canonical-evidence-ingest-writer.ts"));
const RUNNER_SOURCE = readFileSync(path.join(process.cwd(), "scripts", "run-universe-canonical-recovery.ts"), "utf8");
const LAUNCHER_SOURCE = readFileSync(path.join(process.cwd(), "scripts", "run-phase12-stage1-recovery.ps1"), "utf8");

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

function prewriteFixture() {
  return {
    collector: "m5-stage1-recovery-prewrite",
    ...session(),
    production_totals: {
      companyfacts_raw_rows: 480,
      companyfacts_observation_rows: 12012185,
      derived_metric_rows: 15,
      snapshot_rows: 3,
    },
    present_matches: [...approvedPreservedEvidence(), ...approvedAcceptedEvidence()].map(presentRow),
    recovery_rows: STAGE1_RECOVERY_CIKS.map((issuer_cik) => ({
      issuer_cik,
      raw_row_count: 0,
      observation_count: 0,
    })),
    recovery_observation_rows: 0,
  };
}

function postwriteFixture() {
  const preserved = approvedPreservedEvidence();
  const accepted = approvedAcceptedEvidence();
  const recovery = approvedRecoveryEvidence();
  return {
    collector: "m5-stage1-recovery-postwrite",
    ...session(),
    production_totals: {
      companyfacts_raw_rows: 515,
      companyfacts_observation_rows: 13042621,
      derived_metric_rows: 15,
      snapshot_rows: 3,
    },
    present_matches: [...preserved, ...accepted, ...recovery].map(presentRow),
    recovery_matches: recovery.map(presentRow),
    recovery_observation_rows: 1030436,
  };
}

function unexpectedPresentRow() {
  return presentRow({
    issuerCik: "0000000001",
    contentHash: "11".repeat(32),
    observationCount: 1,
  });
}

describe("M5 stage 1 recovery SQL-editor reconciliation", () => {
  it("loads the approved 477/35 inventory and keeps original writer bytes unchanged", () => {
    const inventory = assertApprovedStage1EvidenceInventory();
    assert.equal(inventory.accepted.length, 477);
    assert.equal(inventory.recovery.length, 35);
    assert.equal(inventory.preserved.length, 3);
    assert.equal(sha256(WRITER_SOURCE), "27C00CEF2F7BFEB6DAC145DE6E48E359AA51835C317C4B2F5D263E453183DAB5");
    assert.equal(sha256(POSTWRITE_SQL), "09F07A5A62FD549FE6CFA86F8177B0C2FCEB9314A57A217DA3B30777B9950883");
    assert.match(PREWRITE_SQL.toString("utf8"), /repeatable read read only/);
    assert.match(POSTWRITE_SQL.toString("utf8"), /repeatable read read only/);
    assert.match(PREWRITE_SQL.toString("utf8"), /Do not run as sec_ticker_ingest, service_role, or canonical_scoring_read/);
    assert.doesNotMatch(PREWRITE_SQL.toString("utf8"), /insert into|update |delete from|drop |alter /i);
    assert.doesNotMatch(POSTWRITE_SQL.toString("utf8"), /insert into|update |delete from|drop |alter /i);
  });

  it("accepts a passing pre-write reconciliation and fails closed on discrepancies", () => {
    assert.equal(evaluateStage1RecoveryPrewrite(prewriteFixture()).ok, true);
    assert.throws(() => evaluateStage1RecoveryPrewrite({
      ...prewriteFixture(),
      current_user: "sec_ticker_ingest",
      session_user: "sec_ticker_ingest",
    }), /postgres|writer or scoring-read/);
    assert.throws(() => evaluateStage1RecoveryPrewrite({
      ...prewriteFixture(),
      transaction_read_only: "off",
    }), /not read-only/);
    const hashMismatch = prewriteFixture();
    hashMismatch.present_matches[3]!.stored_hash = "00".repeat(32);
    assert.throws(() => evaluateStage1RecoveryPrewrite(hashMismatch), /hash mismatch/);
    const presentRecovery = prewriteFixture();
    presentRecovery.recovery_rows[0]!.raw_row_count = 1;
    assert.throws(() => evaluateStage1RecoveryPrewrite(presentRecovery), /already has Companyfacts rows/);
    const preservedChanged = prewriteFixture();
    preservedChanged.present_matches[0]!.observation_count = 1;
    assert.throws(() => evaluateStage1RecoveryPrewrite(preservedChanged), /observation count mismatch/);
    assert.throws(() => evaluateStage1RecoveryPrewrite({
      ...prewriteFixture(),
      unexpected_ciks: ["0000320193"],
    }), /unexpected CIKs/);
    assert.throws(() => evaluateStage1RecoveryPrewrite({
      ...prewriteFixture(),
      duplicate_raw_ciks: [{ issuer_cik: "0000001800", n: 2 }],
    }), /duplicate CIKs/);
  });

  it("accepts a passing 515-record post-write reconciliation and fails closed on incomplete recovery", () => {
    const passing = evaluateStage1RecoveryPostwrite(postwriteFixture());
    assert.equal(passing.ok, true);
    assert.equal(passing.presentMatchCount, 515);
    assert.equal(passing.preservedCikCount, 3);
    assert.equal(passing.acceptedCikCount, 477);
    assert.equal(passing.newlyAcceptedCikCount, 35);
    assert.equal(passing.previouslyMissingCikCount, 512);
    assert.equal(passing.recoveryMatchCount, 35);
    assert.equal(passing.finalRawCount, 515);
    assert.equal(passing.finalObservationCount, 13042621);
    assert.equal(passing.recoveryObservationCount, 1030436);
    assert.equal(passing.derivedMetricCount, 15);
    assert.equal(passing.snapshotCount, 3);
    assert.equal(passing.protectedCiksUnchanged, true);
    assert.equal(postwriteFixture().present_matches.length, 515);

    const stale480 = postwriteFixture();
    stale480.present_matches = [...approvedPreservedEvidence(), ...approvedAcceptedEvidence()].map(presentRow);
    assert.throws(() => evaluateStage1RecoveryPostwrite(stale480), /present evidence count is not 515/);

    assert.throws(() => evaluateStage1RecoveryPostwrite({
      ...postwriteFixture(),
      production_totals: {
        companyfacts_raw_rows: 480,
        companyfacts_observation_rows: 12012185,
        derived_metric_rows: 15,
        snapshot_rows: 3,
      },
    }), /not 515/);
    const missingRecoveryMatch = postwriteFixture();
    missingRecoveryMatch.recovery_matches[0]!.raw_row_count = 0;
    missingRecoveryMatch.recovery_matches[0]!.stored_hash = "";
    assert.throws(() => evaluateStage1RecoveryPostwrite(missingRecoveryMatch), /raw row count mismatch|hash mismatch/);
    assert.throws(() => evaluateStage1RecoveryPostwrite({
      ...postwriteFixture(),
      production_totals: {
        companyfacts_raw_rows: 515,
        companyfacts_observation_rows: 13042621,
        derived_metric_rows: 16,
        snapshot_rows: 3,
      },
    }), /derived metric count is not 15/);
  });

  it("fails closed on missing, duplicate, unexpected, hash, count, and group-membership discrepancies", () => {
    const missingPreserved = postwriteFixture();
    missingPreserved.present_matches[0] = unexpectedPresentRow();
    assert.throws(() => evaluateStage1RecoveryPostwrite(missingPreserved), /missing|unexpected CIK|group/);

    const missingAccepted = postwriteFixture();
    missingAccepted.present_matches[3] = unexpectedPresentRow();
    assert.throws(() => evaluateStage1RecoveryPostwrite(missingAccepted), /missing|unexpected CIK|group/);

    const missingRecoveryPresent = postwriteFixture();
    missingRecoveryPresent.present_matches[missingRecoveryPresent.present_matches.length - 1] = unexpectedPresentRow();
    assert.throws(
      () => evaluateStage1RecoveryPostwrite(missingRecoveryPresent),
      /missing|unexpected CIK|group|present_matches/,
    );

    const duplicate = postwriteFixture();
    duplicate.present_matches[duplicate.present_matches.length - 1] = { ...duplicate.present_matches[0]! };
    assert.throws(() => evaluateStage1RecoveryPostwrite(duplicate), /duplicate CIK|missing/);

    assert.throws(() => evaluateStage1RecoveryPostwrite({
      ...postwriteFixture(),
      unexpected_ciks: ["0000320193"],
    }), /unexpected CIKs/);

    const hashMismatch = postwriteFixture();
    hashMismatch.present_matches[3]!.stored_hash = "00".repeat(32);
    assert.throws(() => evaluateStage1RecoveryPostwrite(hashMismatch), /hash mismatch/);

    const observationMismatch = postwriteFixture();
    observationMismatch.present_matches[0]!.observation_count = 1;
    assert.throws(() => evaluateStage1RecoveryPostwrite(observationMismatch), /observation count mismatch/);

    assert.throws(() => evaluateStage1RecoveryPostwrite({
      ...postwriteFixture(),
      production_totals: {
        companyfacts_raw_rows: 515,
        companyfacts_observation_rows: 13042620,
        derived_metric_rows: 15,
        snapshot_rows: 3,
      },
    }), /observation count is not 13042621/);

    const missingRecoveryMatches = postwriteFixture();
    missingRecoveryMatches.recovery_matches = missingRecoveryMatches.recovery_matches.slice(1);
    assert.throws(() => evaluateStage1RecoveryPostwrite(missingRecoveryMatches), /recovery evidence count is not 35|missing/);

    const recoveryMissingFromPresent = postwriteFixture();
    const droppedRecovery = recoveryMissingFromPresent.present_matches.pop();
    recoveryMissingFromPresent.present_matches.push(unexpectedPresentRow());
    assert.equal(droppedRecovery?.issuer_cik, approvedRecoveryEvidence()[34]!.issuerCik);
    assert.throws(
      () => evaluateStage1RecoveryPostwrite(recoveryMissingFromPresent),
      /missing|unexpected CIK|present_matches|group/,
    );

    const overlappingRecoveryMatches = postwriteFixture();
    overlappingRecoveryMatches.recovery_matches[0] = presentRow(approvedAcceptedEvidence()[0]!);
    assert.throws(
      () => evaluateStage1RecoveryPostwrite(overlappingRecoveryMatches),
      /unexpected CIK|missing|overlapping or incorrect group membership/,
    );

    const overlappingPresent = postwriteFixture();
    overlappingPresent.present_matches[3] = presentRow(approvedRecoveryEvidence()[0]!);
    assert.throws(
      () => evaluateStage1RecoveryPostwrite(overlappingPresent),
      /duplicate CIK|missing|group/,
    );
  });

  it("requires SQL-editor pre-write reconciliation before recovery writes", () => {
    assert.match(RUNNER_SOURCE, /--execute-stage1-recovery/);
    assert.match(RUNNER_SOURCE, /--prewrite-reconciliation/);
    assert.match(RUNNER_SOURCE, /evaluateStage1RecoveryPrewrite/);
    assert.match(RUNNER_SOURCE, /POSTWRITE_RECONCILIATION_REQUIRED/);
    assert.doesNotMatch(RUNNER_SOURCE, /production writes are not authorized/);
    assert.match(RUNNER_SOURCE, /must not use sec_ticker_ingest, service_role, or canonical_scoring_read/);
    assert.doesNotMatch(RUNNER_SOURCE, /createStage1RecoveryEvidenceWriterFromEnvironment[\s\S]*canonical_scoring_read/);
    assert.match(LAUNCHER_SOURCE, /Read-Host 'Enter the existing sec_ticker_ingest password' -AsSecureString/);
    assert.match(LAUNCHER_SOURCE, /NOT YET AUTHORIZED/);
    assert.doesNotMatch(LAUNCHER_SOURCE, /postgresql:\/\/sec_ticker_ingest[^:]+:[^$\s]+@/);
  });
});
