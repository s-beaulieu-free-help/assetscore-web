import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyInvalidFiledCandidates,
  classifySecIngestBatch,
  classifySecIngestRow,
  collapseDuplicateSubmittedKeys,
  emptySecIngestCounts,
  formatSecIngestRunSummary,
  isInvalidFiled,
  partitionInvalidFiledCandidates,
  representationComplete,
  toRecordAccounting,
  type SecIngestRow,
} from "./sec-ingest-accounting";

function row(overrides: Partial<SecIngestRow> = {}): SecIngestRow {
  return {
    ticker: "IBM",
    concept: "StockholdersEquity",
    period_end: "2025-12-31",
    method: "annual_fact",
    value: 32648000000,
    unit: "USD",
    form: "10-K",
    accession: "0000051143-26-000010",
    filed: "2026-02-24",
    retrieved_at: "2026-12-18T03:19:18.000Z",
    validation_status: "valid",
    limitation: "restored-x53:ibm-instant-fy:ce10a688",
    ...overrides,
  };
}

describe("sec ingest accounting", () => {
  it("classifies a new insertion", () => {
    const candidate = row({ limitation: null, retrieved_at: "2026-12-18T12:00:00.000Z" });
    assert.equal(classifySecIngestRow({ candidate, existing: null, returned: candidate }), "inserted");
  });

  it("classifies a strictly newer update", () => {
    const existing = row({ filed: "2025-02-25", value: 100, accession: "old", limitation: null });
    const candidate = row({ limitation: null, retrieved_at: "2026-12-18T12:00:00.000Z" });
    assert.equal(classifySecIngestRow({ candidate, existing, returned: candidate }), "updated");
  });

  it("classifies an equal-filed identical retry as unchanged", () => {
    const existing = row();
    const candidate = row({ retrieved_at: "2026-12-18T13:00:00.000Z" });
    assert.equal(classifySecIngestRow({ candidate, existing, returned: existing }), "unchanged_identical");
  });

  it("classifies an equal-filed conflicting payload as retained", () => {
    const existing = row();
    const candidate = row({ value: 1, accession: "conflict", limitation: null, retrieved_at: "2026-12-18T13:00:00.000Z" });
    assert.equal(
      classifySecIngestRow({ candidate, existing, returned: existing }),
      "retained_equal_filed_conflict",
    );
  });

  it("classifies an older filing as retained", () => {
    const existing = row();
    const candidate = row({ filed: "2025-01-01", value: 1, accession: "older", limitation: null });
    assert.equal(classifySecIngestRow({ candidate, existing, returned: existing }), "retained_older_or_invalid");
  });

  it("classifies a missing filing date as retained", () => {
    const existing = row();
    const candidate = row({ filed: null, value: 1, accession: "nofiled", limitation: null });
    assert.equal(classifySecIngestRow({ candidate, existing, returned: existing }), "retained_older_or_invalid");
  });

  it("classifies an invalid filing date as retained", () => {
    const existing = row();
    const candidate = row({ filed: "not-a-date", value: 1, accession: "invalid", limitation: null });
    assert.equal(classifySecIngestRow({ candidate, existing, returned: existing }), "retained_older_or_invalid");
  });

  it("classifies a mixed-result batch by primary key", () => {
    const existingKeep = row();
    const existingUpdate = row({ concept: "Assets", filed: "2025-02-25", value: 1, accession: "old-assets", limitation: null });
    const insert = row({ concept: "Liabilities", limitation: null, retrieved_at: "2026-12-18T12:00:00.000Z" });
    const identical = row({ retrieved_at: "2026-12-18T13:00:00.000Z" });
    const conflict = row({ concept: "CashAndCashEquivalentsAtCarryingValue", limitation: null });
    const existingCash = row({
      concept: "CashAndCashEquivalentsAtCarryingValue",
      value: 13587000000,
      limitation: "restored-x53:ibm-instant-fy:ce10a688",
    });
    const newerAssets = row({
      concept: "Assets",
      filed: "2026-02-24",
      value: 151880000000,
      accession: "0000051143-26-000010",
      limitation: null,
      retrieved_at: "2026-12-18T12:00:00.000Z",
    });
    const result = classifySecIngestBatch({
      submitted: [identical, conflict, newerAssets, insert],
      existing: [existingKeep, existingCash, existingUpdate],
      returned: [existingKeep, existingCash, newerAssets, insert],
    });
    assert.deepEqual(result.counts, {
      ...emptySecIngestCounts(),
      inserted: 1,
      updated: 1,
      unchanged_identical: 1,
      retained_equal_filed_conflict: 1,
    });
  });

  it("does not inflate counters on a repeated identical batch", () => {
    const existing = row();
    const candidate = row({ retrieved_at: "2026-12-18T14:00:00.000Z" });
    const first = classifySecIngestBatch({ submitted: [candidate], existing: [existing], returned: [existing] });
    const second = classifySecIngestBatch({ submitted: [candidate], existing: [existing], returned: [existing] });
    assert.equal(first.counts.unchanged_identical, 1);
    assert.equal(second.counts.unchanged_identical, 1);
    assert.equal(first.counts.inserted + first.counts.updated, 0);
    assert.equal(second.counts.inserted + second.counts.updated, 0);
  });

  it("classifies a database error separately from retained rows", () => {
    const result = classifySecIngestBatch({
      submitted: [row(), row({ concept: "Assets" })],
      existing: [row()],
      returned: null,
      databaseError: true,
    });
    assert.equal(result.counts.database_errors, 2);
    assert.equal(result.counts.retained_equal_filed_conflict, 0);
  });

  it("collapses duplicate submitted keys to the last candidate", () => {
    const first = row({ value: 1, limitation: null });
    const last = row({ value: 32648000000, limitation: null });
    const collapsed = collapseDuplicateSubmittedKeys([first, last]);
    assert.equal(collapsed.length, 1);
    assert.equal(collapsed[0]?.value, 32648000000);
    const result = classifySecIngestBatch({
      submitted: [first, last],
      existing: [],
      returned: [last],
    });
    assert.equal(result.counts.inserted, 1);
    assert.equal(result.counts.database_errors, 0);
  });

  it("treats missing, malformed, and valid filing dates separately", () => {
    assert.equal(isInvalidFiled(null), false);
    assert.equal(isInvalidFiled(""), false);
    assert.equal(isInvalidFiled("2026-02-24"), false);
    assert.equal(isInvalidFiled("not-a-date"), true);
    assert.equal(isInvalidFiled("2026-13-40"), true);
    const partitioned = partitionInvalidFiledCandidates([
      row({ concept: "Assets", filed: "2026-02-24", limitation: null }),
      row({ concept: "Liabilities", filed: null, limitation: null }),
      row({ concept: "StockholdersEquity", filed: "not-a-date", limitation: null }),
    ]);
    assert.equal(partitioned.sendable.length, 2);
    assert.equal(partitioned.invalidFiled.length, 1);
    assert.equal(partitioned.invalidFiled[0]?.filed, "not-a-date");
    assert.equal(classifyInvalidFiledCandidates(partitioned.invalidFiled).counts.retained_older_or_invalid, 1);
  });

  it("does not treat an incomplete PostgREST representation as complete", () => {
    assert.equal(representationComplete([row(), row({ concept: "Assets" })], [row()]), false);
    assert.equal(representationComplete([row()], [row()]), true);
  });

  it("maps record counters separately from company processed counts", () => {
    const summary = formatSecIngestRunSummary({
      symbolsProcessed: 2,
      symbolsSeen: 3,
      counts: { ...emptySecIngestCounts(), inserted: 4, updated: 1, unchanged_identical: 5 },
    });
    assert.match(summary, /symbols_processed=2/);
    assert.match(summary, /records_inserted=4/);
    assert.match(summary, /records_updated=1/);
    assert.match(summary, /records_unchanged=5/);
    assert.deepEqual(toRecordAccounting({ ...emptySecIngestCounts(), retained_equal_filed_conflict: 7 }).records_retained_conflict, 7);
  });

  it("keeps IBM restored annual_fact rows classified as retained on equal-filed conflict", () => {
    const existing = row();
    const incoming = row({
      value: 999,
      accession: "companyfacts-retry",
      limitation: null,
      retrieved_at: "2026-12-18T15:00:00.000Z",
    });
    assert.equal(
      classifySecIngestRow({ candidate: incoming, existing, returned: existing }),
      "retained_equal_filed_conflict",
    );
  });
});
