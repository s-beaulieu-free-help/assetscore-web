import {
  STAGE1_POSTWRITE_OBSERVATION_COUNT,
  STAGE1_POSTWRITE_RAW_COUNT,
  approvedPreservedEvidence,
  assertApprovedStage1EvidenceInventory,
} from "./canonical-universe-recovery-approved";
import { approvedStage2CikEvidence } from "./canonical-universe-stage2-approved";
import { loadStage2FrozenInventory } from "./canonical-universe-stage2-inventory";
import type { Stage2FrozenInventory } from "./canonical-universe-stage2";

export type Stage2SqlEditorReconciliation = {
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
  stage2_derived_rows?: Array<Record<string, unknown>>;
  stage2_snapshot_rows?: Array<Record<string, unknown>>;
  preserved_derived_rows?: Array<Record<string, unknown>>;
  preserved_snapshot_rows?: Array<Record<string, unknown>>;
  duplicate_derived_identities?: unknown[];
  duplicate_snapshot_identities?: unknown[];
  unexpected_derived_tickers?: unknown[];
  unexpected_snapshot_tickers?: unknown[];
  orphan_derived_rows?: unknown[];
  orphan_snapshot_rows?: unknown[];
};

const FORBIDDEN_RECONCILIATION_USERS = new Set([
  "sec_ticker_ingest",
  "service_role",
  "canonical_scoring_read",
]);

function asNumber(value: unknown) {
  return typeof value === "number" ? value : Number(value);
}

function asText(value: unknown) {
  return value == null ? null : String(value);
}

function timestampsEqual(left: unknown, right: unknown) {
  const leftMs = Date.parse(String(left ?? ""));
  const rightMs = Date.parse(String(right ?? ""));
  return Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs === rightMs;
}

function numbersEqual(left: unknown, right: unknown) {
  if (left == null && right == null) return true;
  return Number(left) === Number(right);
}

export function jsonValuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null) return left === right;
  if (typeof left !== typeof right) return false;
  if (typeof left !== "object" || typeof right !== "object") return false;
  const leftIsArray = Array.isArray(left);
  const rightIsArray = Array.isArray(right);
  if (leftIsArray || rightIsArray) {
    if (!leftIsArray || !rightIsArray || left.length !== right.length) return false;
    return left.every((value, index) => jsonValuesEqual(value, right[index]));
  }
  const leftObject = left as Record<string, unknown>;
  const rightObject = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObject);
  const rightKeys = Object.keys(rightObject);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(rightObject, key)) return false;
    if (!jsonValuesEqual(leftObject[key], rightObject[key])) return false;
  }
  return true;
}

export function parseStage2SqlEditorReconciliation(input: unknown): Stage2SqlEditorReconciliation {
  if (typeof input === "string") {
    return parseStage2SqlEditorReconciliation(JSON.parse(input));
  }
  if (!input || typeof input !== "object") {
    throw new Error("SQL-editor reconciliation result is missing");
  }
  const record = input as Record<string, unknown>;
  if (typeof record.reconciliation === "string") {
    return parseStage2SqlEditorReconciliation(record.reconciliation);
  }
  if (record.reconciliation && typeof record.reconciliation === "object") {
    return parseStage2SqlEditorReconciliation(record.reconciliation);
  }
  if (Array.isArray(input) && input[0] && typeof input[0] === "object") {
    return parseStage2SqlEditorReconciliation(input[0]);
  }
  return record as Stage2SqlEditorReconciliation;
}

function assertSqlEditorSession(result: Stage2SqlEditorReconciliation) {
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

function expectedPresentEvidence() {
  return [...approvedPreservedEvidence(), ...approvedStage2CikEvidence()];
}

function assertPresentMatches(result: Stage2SqlEditorReconciliation) {
  const expected = expectedPresentEvidence();
  const rows = result.present_matches;
  if (!Array.isArray(rows) || rows.length !== expected.length) {
    throw new Error("present Companyfacts evidence count is not 515");
  }
  const expectedSet = new Set(expected.map((row) => row.issuerCik));
  const seen = new Set<string>();
  for (const row of rows) {
    const cik = row.issuer_cik;
    if (!cik) throw new Error("present Companyfacts evidence is missing an issuer CIK");
    if (seen.has(cik)) throw new Error(`present Companyfacts evidence contains duplicate CIK ${cik}`);
    seen.add(cik);
    if (!expectedSet.has(cik)) throw new Error(`present Companyfacts evidence contains unexpected CIK ${cik}`);
  }
  const byCik = new Map(rows.map((row) => [row.issuer_cik, row]));
  for (const item of expected) {
    const row = byCik.get(item.issuerCik);
    if (!row) throw new Error(`present Companyfacts evidence is missing ${item.issuerCik}`);
    if (asNumber(row.raw_row_count) !== 1) throw new Error(`raw row count mismatch for ${item.issuerCik}`);
    if (row.stored_hash !== item.contentHash || row.computed_hash !== item.contentHash || row.expected_hash !== item.contentHash) {
      throw new Error(`hash mismatch for ${item.issuerCik}`);
    }
    if (asNumber(row.observation_count) !== item.observationCount || asNumber(row.expected_observation_count) !== item.observationCount) {
      throw new Error(`observation count mismatch for ${item.issuerCik}`);
    }
  }
}

function assertProtectedEvidence(result: Stage2SqlEditorReconciliation) {
  const preserved = approvedPreservedEvidence();
  const byCik = new Map((result.present_matches ?? []).map((row) => [row.issuer_cik, row]));
  for (const item of preserved) {
    const row = byCik.get(item.issuerCik);
    if (!row || row.stored_hash !== item.contentHash || asNumber(row.observation_count) !== item.observationCount) {
      throw new Error(`protected CIK ${item.issuerCik} is not unchanged`);
    }
  }
}

function assertRawTotals(result: Stage2SqlEditorReconciliation) {
  const totals = result.production_totals ?? {};
  if (asNumber(totals.companyfacts_raw_rows) !== STAGE1_POSTWRITE_RAW_COUNT) {
    throw new Error("raw Companyfacts count is not 515");
  }
  if (asNumber(totals.companyfacts_observation_rows) !== STAGE1_POSTWRITE_OBSERVATION_COUNT) {
    throw new Error("observation count is not 13042621");
  }
  assertEmpty(result.duplicate_raw_identities, "duplicate identities");
  assertEmpty(result.duplicate_raw_ciks, "duplicate CIKs");
  assertEmpty(result.unexpected_ciks, "unexpected CIKs");
  assertEmpty(result.orphan_observation_ciks, "orphan observations");
}

function expectedDerivedRows(inventory: Stage2FrozenInventory) {
  return inventory.tickers.flatMap((ticker) => ticker.acceptedMetrics.map((metric) => ({
    ...metric,
    ticker: ticker.ticker,
    issuerCik: ticker.issuerCik,
  })));
}

function derivedKey(row: { ticker?: unknown; metric?: unknown; evidence_hash?: unknown }) {
  return `${row.ticker}|${row.metric}|${row.evidence_hash}`;
}

function assertDerivedRows(result: Stage2SqlEditorReconciliation, inventory: Stage2FrozenInventory) {
  const expected = expectedDerivedRows(inventory);
  const rows = result.stage2_derived_rows;
  if (!Array.isArray(rows) || rows.length !== expected.length) {
    throw new Error("Stage 2 derived metric count does not match the frozen inventory");
  }
  const expectedByKey = new Map(expected.map((row) => [derivedKey(row), row]));
  const seen = new Set<string>();
  for (const row of rows) {
    const key = derivedKey(row);
    if (seen.has(key)) throw new Error(`duplicate derived identity ${key}`);
    seen.add(key);
    const expectedRow = expectedByKey.get(key);
    if (!expectedRow) throw new Error(`unexpected derived metric ${key}`);
    if (asText(row.derived_id) !== expectedRow.derived_id) throw new Error(`derived identity mismatch for ${key}`);
    if (asText(row.issuer_cik) !== expectedRow.issuer_cik) throw new Error(`derived CIK mismatch for ${key}`);
    if (!numbersEqual(row.metric_value, expectedRow.metric_value)) throw new Error(`derived value mismatch for ${key}`);
    if (asText(row.period_end) !== asText(expectedRow.period_end) && String(row.period_end ?? "").slice(0, 10) !== String(expectedRow.period_end ?? "")) {
      throw new Error(`derived period mismatch for ${key}`);
    }
    if (asText(row.reconciliation_status) !== expectedRow.reconciliation_status) {
      throw new Error(`derived status mismatch for ${key}`);
    }
    if (Boolean(row.scoring_eligible) !== Boolean(expectedRow.scoring_eligible)) {
      throw new Error(`derived eligibility mismatch for ${key}`);
    }
    if (asText(row.evidence_hash) !== expectedRow.evidence_hash) throw new Error(`derived source hash mismatch for ${key}`);
    if (JSON.stringify(row.source_observation_refs) !== JSON.stringify(expectedRow.source_observation_refs)) {
      throw new Error(`derived provenance mismatch for ${key}`);
    }
    if (!timestampsEqual(row.validated_at, expectedRow.validated_at)) {
      throw new Error(`derived timestamp mismatch for ${key}`);
    }
  }
}

function assertSnapshotRows(result: Stage2SqlEditorReconciliation, inventory: Stage2FrozenInventory) {
  const rows = result.stage2_snapshot_rows;
  if (!Array.isArray(rows) || rows.length !== inventory.snapshotWrites) {
    throw new Error("Stage 2 snapshot count does not match the frozen inventory");
  }
  const expectedByTicker = new Map(inventory.tickers.map((row) => [row.ticker, row]));
  const seen = new Set<string>();
  let eligible = 0;
  let incomplete = 0;
  for (const row of rows) {
    const ticker = asText(row.ticker);
    if (!ticker) throw new Error("Stage 2 snapshot is missing a ticker");
    if (seen.has(ticker)) throw new Error(`duplicate snapshot ticker ${ticker}`);
    seen.add(ticker);
    const expected = expectedByTicker.get(ticker);
    if (!expected) throw new Error(`unexpected snapshot ticker ${ticker}`);
    if (asText(row.snapshot_id) !== expected.snapshotId) throw new Error(`snapshot identity mismatch for ${ticker}`);
    if (asText(row.issuer_cik) !== expected.issuerCik) throw new Error(`snapshot CIK mismatch for ${ticker}`);
    if (asText(row.evidence_hash) !== expected.contentHash) throw new Error(`snapshot source hash mismatch for ${ticker}`);
    if (Boolean(row.required_metrics_reconciled) !== expected.requiredMetricsReconciled) {
      throw new Error(`snapshot eligibility mismatch for ${ticker}`);
    }
    if (expected.snapshotValid && row.required_metrics_reconciled !== true) {
      throw new Error(`eligible snapshot ${ticker} is not marked reconciled`);
    }
    if (!expected.snapshotValid && row.required_metrics_reconciled === true) {
      throw new Error(`incomplete snapshot ${ticker} cannot be marked valid`);
    }
    if (!timestampsEqual(row.generated_at, expected.retrievedAt)) {
      throw new Error(`snapshot timestamp mismatch for ${ticker}`);
    }
    if (!jsonValuesEqual(row.metric_freshness, expected.snapshot.metric_freshness)) {
      throw new Error(`snapshot provenance mismatch for ${ticker}`);
    }
    if (expected.snapshotValid) eligible += 1;
    else incomplete += 1;
  }
  if (eligible !== inventory.eligibleSnapshots || incomplete !== inventory.incompleteSnapshots) {
    throw new Error("eligible and incomplete snapshot counts do not match the frozen inventory");
  }
}

function assertPreservedDerivedAndSnapshots(result: Stage2SqlEditorReconciliation) {
  if (!Array.isArray(result.preserved_derived_rows) || result.preserved_derived_rows.length !== 15) {
    throw new Error("preserved derived metric count is not 15");
  }
  if (!Array.isArray(result.preserved_snapshot_rows) || result.preserved_snapshot_rows.length !== 3) {
    throw new Error("preserved snapshot count is not 3");
  }
  const preservedTickers = new Set(["CAT", "ORCL", "ACN"]);
  if (result.preserved_derived_rows.some((row) => !preservedTickers.has(String(row.ticker)))) {
    throw new Error("preserved derived metrics include an unexpected ticker");
  }
  if (result.preserved_snapshot_rows.some((row) => !preservedTickers.has(String(row.ticker)))) {
    throw new Error("preserved snapshots include an unexpected ticker");
  }
}

export function evaluateStage2Prewrite(input: unknown, inventory = loadStage2FrozenInventory()) {
  assertApprovedStage1EvidenceInventory();
  const result = parseStage2SqlEditorReconciliation(input);
  if (result.collector !== "m5-stage2-derivation-prewrite") {
    throw new Error("pre-write reconciliation collector is not the Stage 2 pre-write query");
  }
  assertSqlEditorSession(result);
  assertRawTotals(result);
  const totals = result.production_totals ?? {};
  if (asNumber(totals.derived_metric_rows) !== inventory.preservedDerivedMetrics) {
    throw new Error("pre-write derived metric count is not 15");
  }
  if (asNumber(totals.snapshot_rows) !== inventory.preservedSnapshots) {
    throw new Error("pre-write snapshot count is not 3");
  }
  assertPresentMatches(result);
  assertProtectedEvidence(result);
  if (!Array.isArray(result.stage2_derived_rows) || result.stage2_derived_rows.length !== 0) {
    throw new Error("pre-write Stage 2 derived metrics are already present");
  }
  if (!Array.isArray(result.stage2_snapshot_rows) || result.stage2_snapshot_rows.length !== 0) {
    throw new Error("pre-write Stage 2 snapshots are already present");
  }
  assertPreservedDerivedAndSnapshots(result);
  return {
    ok: true as const,
    mode: "prewrite" as const,
    rawCount: 515,
    observationCount: 13042621,
    derivedMetricCount: 15,
    snapshotCount: 3,
    stage2TickerCount: inventory.tickerCount,
    stage2CikCount: inventory.cikCount,
    protectedCiksUnchanged: true,
  };
}

export function evaluateStage2Postwrite(input: unknown, inventory = loadStage2FrozenInventory()) {
  assertApprovedStage1EvidenceInventory();
  const result = parseStage2SqlEditorReconciliation(input);
  if (result.collector !== "m5-stage2-derivation-postwrite") {
    throw new Error("post-write reconciliation collector is not the Stage 2 post-write query");
  }
  assertSqlEditorSession(result);
  assertRawTotals(result);
  const totals = result.production_totals ?? {};
  if (asNumber(totals.derived_metric_rows) !== inventory.expectedDerivedTotal) {
    throw new Error(`post-write derived metric count is not ${inventory.expectedDerivedTotal}`);
  }
  if (asNumber(totals.snapshot_rows) !== inventory.expectedSnapshotTotal) {
    throw new Error(`post-write snapshot count is not ${inventory.expectedSnapshotTotal}`);
  }
  assertPresentMatches(result);
  assertProtectedEvidence(result);
  assertEmpty(result.duplicate_derived_identities, "duplicate derived identities");
  assertEmpty(result.duplicate_snapshot_identities, "duplicate snapshot identities");
  assertEmpty(result.unexpected_derived_tickers, "unexpected derived tickers");
  assertEmpty(result.unexpected_snapshot_tickers, "unexpected snapshot tickers");
  assertEmpty(result.orphan_derived_rows, "orphan derived rows");
  assertEmpty(result.orphan_snapshot_rows, "orphan snapshot rows");
  assertPreservedDerivedAndSnapshots(result);
  assertDerivedRows(result, inventory);
  assertSnapshotRows(result, inventory);
  const accounted = new Set((result.stage2_snapshot_rows ?? []).map((row) => String(row.ticker)));
  if (accounted.size !== inventory.tickerCount) {
    throw new Error("post-write Stage 2 ticker outcomes are not fully accounted for");
  }
  return {
    ok: true as const,
    mode: "postwrite" as const,
    rawCount: 515,
    observationCount: 13042621,
    derivedMetricCount: inventory.expectedDerivedTotal,
    snapshotCount: inventory.expectedSnapshotTotal,
    stage2TickerCount: inventory.tickerCount,
    acceptedMetricWrites: inventory.acceptedMetricWrites,
    eligibleSnapshots: inventory.eligibleSnapshots,
    incompleteSnapshots: inventory.incompleteSnapshots,
    protectedCiksUnchanged: true,
  };
}
