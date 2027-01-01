import {
  STAGE1_DERIVED_METRIC_COUNT,
  STAGE1_POSTWRITE_OBSERVATION_COUNT,
  STAGE1_POSTWRITE_RAW_COUNT,
  STAGE1_PREWRITE_OBSERVATION_COUNT,
  STAGE1_PREWRITE_RAW_COUNT,
  STAGE1_RECOVERY_OBSERVATION_COUNT,
  STAGE1_SNAPSHOT_COUNT,
  approvedAcceptedEvidence,
  approvedPreservedEvidence,
  approvedRecoveryEvidence,
  assertApprovedStage1EvidenceInventory,
} from "./canonical-universe-recovery-approved";
import { STAGE1_RECOVERY_CIKS } from "./canonical-universe-recovery";

export type SqlEditorReconciliation = {
  collector?: string;
  database_name?: string;
  current_user?: string;
  session_user?: string;
  transaction_read_only?: string;
  production_totals?: {
    companyfacts_raw_rows?: number;
    companyfacts_observation_rows?: number;
    derived_metric_rows?: number;
    snapshot_rows?: number;
  };
  duplicate_raw_identities?: unknown[];
  duplicate_raw_ciks?: unknown[];
  unexpected_ciks?: unknown[];
  orphan_observation_ciks?: unknown[];
  present_matches?: Array<{
    issuer_cik?: string;
    expected_hash?: string;
    expected_observation_count?: number;
    raw_row_count?: number;
    stored_hash?: string | null;
    computed_hash?: string | null;
    observation_count?: number;
  }>;
  recovery_rows?: Array<{
    issuer_cik?: string;
    raw_row_count?: number;
    observation_count?: number;
  }>;
  recovery_matches?: Array<{
    issuer_cik?: string;
    expected_hash?: string;
    expected_observation_count?: number;
    raw_row_count?: number;
    stored_hash?: string | null;
    computed_hash?: string | null;
    observation_count?: number;
  }>;
  recovery_observation_rows?: number;
};

const FORBIDDEN_RECONCILIATION_USERS = new Set([
  "sec_ticker_ingest",
  "service_role",
  "canonical_scoring_read",
]);

function asNumber(value: unknown) {
  return typeof value === "number" ? value : Number(value);
}

export function parseSqlEditorReconciliation(input: unknown): SqlEditorReconciliation {
  if (typeof input === "string") {
    return parseSqlEditorReconciliation(JSON.parse(input));
  }
  if (!input || typeof input !== "object") {
    throw new Error("SQL-editor reconciliation result is missing");
  }
  const record = input as Record<string, unknown>;
  if (typeof record.reconciliation === "string") {
    return parseSqlEditorReconciliation(record.reconciliation);
  }
  if (record.reconciliation && typeof record.reconciliation === "object") {
    return parseSqlEditorReconciliation(record.reconciliation);
  }
  if (Array.isArray(input) && input[0] && typeof input[0] === "object") {
    return parseSqlEditorReconciliation(input[0]);
  }
  return record as SqlEditorReconciliation;
}

function assertSqlEditorSession(result: SqlEditorReconciliation) {
  if (result.database_name !== "postgres") {
    throw new Error("SQL-editor reconciliation database is not postgres");
  }
  if (result.current_user !== "postgres" || result.session_user !== "postgres") {
    throw new Error("SQL-editor reconciliation session is not postgres");
  }
  if (FORBIDDEN_RECONCILIATION_USERS.has(result.current_user ?? "") || FORBIDDEN_RECONCILIATION_USERS.has(result.session_user ?? "")) {
    throw new Error("SQL-editor reconciliation cannot use a writer or scoring-read role");
  }
  if (result.transaction_read_only !== "on") {
    throw new Error("SQL-editor reconciliation transaction is not read-only");
  }
}

function assertEmpty(list: unknown[] | undefined, label: string) {
  if (!Array.isArray(list) || list.length !== 0) {
    throw new Error(`SQL-editor reconciliation found ${label}`);
  }
}

type EvidenceMatchRow = NonNullable<SqlEditorReconciliation["present_matches"]>[number];
type ApprovedEvidenceRow = { issuerCik: string; contentHash: string; observationCount: number };

function evidenceCikSet(rows: Array<{ issuerCik: string }>) {
  return new Set(rows.map((row) => row.issuerCik));
}

function assertDisjointEvidenceGroups(
  preserved: ApprovedEvidenceRow[],
  accepted: ApprovedEvidenceRow[],
  recovery: ApprovedEvidenceRow[],
) {
  const preservedSet = evidenceCikSet(preserved);
  const acceptedSet = evidenceCikSet(accepted);
  const recoverySet = evidenceCikSet(recovery);
  if (preservedSet.size !== 3 || acceptedSet.size !== 477 || recoverySet.size !== 35) {
    throw new Error("approved Stage 1 evidence groups are not unique");
  }
  for (const cik of preservedSet) {
    if (acceptedSet.has(cik) || recoverySet.has(cik)) {
      throw new Error(`approved Stage 1 evidence groups overlap at ${cik}`);
    }
  }
  for (const cik of acceptedSet) {
    if (recoverySet.has(cik)) {
      throw new Error(`approved Stage 1 evidence groups overlap at ${cik}`);
    }
  }
}

function assertPresentMatches(
  rows: SqlEditorReconciliation["present_matches"] | SqlEditorReconciliation["recovery_matches"],
  expected: ApprovedEvidenceRow[],
  label: string,
) {
  if (!Array.isArray(rows) || rows.length !== expected.length) {
    throw new Error(`${label} count does not match the approved inventory`);
  }
  const expectedSet = evidenceCikSet(expected);
  if (expectedSet.size !== expected.length) {
    throw new Error(`${label} approved inventory contains duplicate CIKs`);
  }
  const seen = new Set<string>();
  for (const row of rows) {
    const cik = row.issuer_cik;
    if (!cik) throw new Error(`${label} is missing an issuer CIK`);
    if (seen.has(cik)) throw new Error(`${label} contains duplicate CIK ${cik}`);
    seen.add(cik);
    if (!expectedSet.has(cik)) throw new Error(`${label} contains unexpected CIK ${cik}`);
  }
  const byCik = new Map(rows.map((row) => [row.issuer_cik, row]));
  for (const item of expected) {
    const row = byCik.get(item.issuerCik);
    if (!row) throw new Error(`${label} is missing ${item.issuerCik}`);
    if (asNumber(row.raw_row_count) !== 1) throw new Error(`${label} raw row count mismatch for ${item.issuerCik}`);
    if (row.stored_hash !== item.contentHash || row.computed_hash !== item.contentHash || row.expected_hash !== item.contentHash) {
      throw new Error(`${label} hash mismatch for ${item.issuerCik}`);
    }
    if (asNumber(row.observation_count) !== item.observationCount || asNumber(row.expected_observation_count) !== item.observationCount) {
      throw new Error(`${label} observation count mismatch for ${item.issuerCik}`);
    }
  }
}

function rowsForGroup(rows: EvidenceMatchRow[], group: Set<string>) {
  return rows.filter((row) => row.issuer_cik !== undefined && group.has(row.issuer_cik));
}

function assertPostwriteGroupMembership(
  presentMatches: EvidenceMatchRow[],
  recoveryMatches: EvidenceMatchRow[],
  preserved: ApprovedEvidenceRow[],
  accepted: ApprovedEvidenceRow[],
  recovery: ApprovedEvidenceRow[],
) {
  const preservedSet = evidenceCikSet(preserved);
  const acceptedSet = evidenceCikSet(accepted);
  const recoverySet = evidenceCikSet(recovery);
  let preservedCount = 0;
  let acceptedCount = 0;
  let recoveryCount = 0;
  for (const row of presentMatches) {
    const cik = row.issuer_cik;
    if (!cik) throw new Error("post-write present evidence is missing an issuer CIK");
    const membership = Number(preservedSet.has(cik)) + Number(acceptedSet.has(cik)) + Number(recoverySet.has(cik));
    if (membership !== 1) {
      throw new Error(`post-write present evidence has overlapping or incorrect group membership for ${cik}`);
    }
    if (preservedSet.has(cik)) preservedCount += 1;
    if (acceptedSet.has(cik)) acceptedCount += 1;
    if (recoverySet.has(cik)) recoveryCount += 1;
  }
  if (preservedCount !== 3 || acceptedCount !== 477 || recoveryCount !== 35) {
    throw new Error("post-write present evidence group counts do not match 3 preserved, 477 accepted, and 35 recovery CIKs");
  }
  const presentByCik = new Map(presentMatches.map((row) => [row.issuer_cik, row]));
  const recoveryByCik = new Map(recoveryMatches.map((row) => [row.issuer_cik, row]));
  for (const item of recovery) {
    if (!presentByCik.has(item.issuerCik)) {
      throw new Error(`post-write recovery CIK ${item.issuerCik} is missing from present_matches`);
    }
    if (!recoveryByCik.has(item.issuerCik)) {
      throw new Error(`post-write recovery CIK ${item.issuerCik} is missing from recovery_matches`);
    }
  }
  for (const row of recoveryMatches) {
    const cik = row.issuer_cik;
    if (!cik || !recoverySet.has(cik) || preservedSet.has(cik) || acceptedSet.has(cik)) {
      throw new Error(`post-write recovery_matches has overlapping or incorrect group membership for ${cik ?? "missing"}`);
    }
  }
}

export function evaluateStage1RecoveryPrewrite(input: unknown) {
  assertApprovedStage1EvidenceInventory();
  const result = parseSqlEditorReconciliation(input);
  if (result.collector !== "m5-stage1-recovery-prewrite") {
    throw new Error("pre-write reconciliation collector is not the Stage 1 recovery pre-write query");
  }
  assertSqlEditorSession(result);
  const totals = result.production_totals ?? {};
  if (asNumber(totals.companyfacts_raw_rows) !== STAGE1_PREWRITE_RAW_COUNT) {
    throw new Error("pre-write raw Companyfacts count is not 480");
  }
  if (asNumber(totals.companyfacts_observation_rows) !== STAGE1_PREWRITE_OBSERVATION_COUNT) {
    throw new Error("pre-write observation count is not 12012185");
  }
  if (asNumber(totals.derived_metric_rows) !== STAGE1_DERIVED_METRIC_COUNT) {
    throw new Error("pre-write derived metric count is not 15");
  }
  if (asNumber(totals.snapshot_rows) !== STAGE1_SNAPSHOT_COUNT) {
    throw new Error("pre-write snapshot count is not 3");
  }
  assertEmpty(result.duplicate_raw_identities, "duplicate identities");
  assertEmpty(result.duplicate_raw_ciks, "duplicate CIKs");
  assertEmpty(result.unexpected_ciks, "unexpected CIKs");
  assertEmpty(result.orphan_observation_ciks, "orphan observations");
  assertPresentMatches(
    result.present_matches,
    [...approvedPreservedEvidence(), ...approvedAcceptedEvidence()],
    "pre-write present evidence",
  );
  if (!Array.isArray(result.recovery_rows) || result.recovery_rows.length !== 35) {
    throw new Error("pre-write recovery CIK count is not 35");
  }
  const recoveryByCik = new Map(result.recovery_rows.map((row) => [row.issuer_cik, row]));
  for (const cik of STAGE1_RECOVERY_CIKS) {
    const row = recoveryByCik.get(cik);
    if (!row) throw new Error(`pre-write recovery CIK ${cik} is missing from reconciliation`);
    if (asNumber(row.raw_row_count) !== 0 || asNumber(row.observation_count) !== 0) {
      throw new Error(`pre-write recovery CIK ${cik} already has Companyfacts rows`);
    }
  }
  if (asNumber(result.recovery_observation_rows) !== 0) {
    throw new Error("pre-write recovery observation rows are not zero");
  }
  return {
    ok: true as const,
    mode: "prewrite" as const,
    acceptedCikCount: 477,
    recoveryCikCount: 35,
    recoveryRowsAbsent: true,
  };
}

export function evaluateStage1RecoveryPostwrite(input: unknown) {
  assertApprovedStage1EvidenceInventory();
  const result = parseSqlEditorReconciliation(input);
  if (result.collector !== "m5-stage1-recovery-postwrite") {
    throw new Error("post-write reconciliation collector is not the Stage 1 recovery post-write query");
  }
  assertSqlEditorSession(result);
  const totals = result.production_totals ?? {};
  if (asNumber(totals.companyfacts_raw_rows) !== STAGE1_POSTWRITE_RAW_COUNT) {
    throw new Error("post-write raw Companyfacts count is not 515");
  }
  if (asNumber(totals.companyfacts_observation_rows) !== STAGE1_POSTWRITE_OBSERVATION_COUNT) {
    throw new Error("post-write observation count is not 13042621");
  }
  if (asNumber(totals.derived_metric_rows) !== STAGE1_DERIVED_METRIC_COUNT) {
    throw new Error("post-write derived metric count is not 15");
  }
  if (asNumber(totals.snapshot_rows) !== STAGE1_SNAPSHOT_COUNT) {
    throw new Error("post-write snapshot count is not 3");
  }
  assertEmpty(result.duplicate_raw_identities, "duplicate identities");
  assertEmpty(result.duplicate_raw_ciks, "duplicate CIKs");
  assertEmpty(result.unexpected_ciks, "unexpected CIKs");
  assertEmpty(result.orphan_observation_ciks, "orphan observations");
  const preserved = approvedPreservedEvidence();
  const accepted = approvedAcceptedEvidence();
  const recovery = approvedRecoveryEvidence();
  const preservedSet = evidenceCikSet(preserved);
  const acceptedSet = evidenceCikSet(accepted);
  const recoverySet = evidenceCikSet(recovery);
  const previouslyMissingSet = new Set([...acceptedSet, ...recoverySet]);
  assertDisjointEvidenceGroups(preserved, accepted, recovery);
  const expectedPresent = [...preserved, ...accepted, ...recovery];
  if (expectedPresent.length !== STAGE1_POSTWRITE_RAW_COUNT) {
    throw new Error("approved post-write present evidence is not 515 CIKs");
  }
  if (!Array.isArray(result.present_matches) || result.present_matches.length !== STAGE1_POSTWRITE_RAW_COUNT) {
    throw new Error("post-write present evidence count is not 515");
  }
  if (!Array.isArray(result.recovery_matches) || result.recovery_matches.length !== 35) {
    throw new Error("post-write recovery evidence count is not 35");
  }
  assertPresentMatches(result.present_matches, expectedPresent, "post-write present evidence");
  assertPresentMatches(
    rowsForGroup(result.present_matches, preservedSet),
    preserved,
    "post-write preserved evidence",
  );
  assertPresentMatches(
    rowsForGroup(result.present_matches, acceptedSet),
    accepted,
    "post-write previously accepted evidence",
  );
  assertPresentMatches(
    rowsForGroup(result.present_matches, recoverySet),
    recovery,
    "post-write recovered present evidence",
  );
  assertPresentMatches(
    rowsForGroup(result.present_matches, previouslyMissingSet),
    [...accepted, ...recovery],
    "post-write previously missing evidence",
  );
  assertPresentMatches(result.recovery_matches, recovery, "post-write recovery evidence");
  assertPostwriteGroupMembership(
    result.present_matches,
    result.recovery_matches,
    preserved,
    accepted,
    recovery,
  );
  if (asNumber(result.recovery_observation_rows) !== STAGE1_RECOVERY_OBSERVATION_COUNT) {
    throw new Error("post-write recovery observation count is not 1030436");
  }
  return {
    ok: true as const,
    mode: "postwrite" as const,
    presentMatchCount: 515,
    preservedCikCount: 3,
    acceptedCikCount: 477,
    newlyAcceptedCikCount: 35,
    previouslyMissingCikCount: 512,
    recoveryMatchCount: 35,
    finalRawCount: 515,
    finalObservationCount: 13042621,
    recoveryObservationCount: 1030436,
    derivedMetricCount: 15,
    snapshotCount: 3,
    protectedCiksUnchanged: true,
  };
}

export function hashReconcilerFromPrewrite(input: unknown) {
  evaluateStage1RecoveryPrewrite(input);
  return async () => ({ present: false });
}
