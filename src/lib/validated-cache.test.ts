import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  SCORE_HISTORY_REVALIDATE_SECONDS,
  VALIDATED_SNAPSHOT_REVALIDATE_SECONDS,
  scoreHistoryCacheKey,
  scoreHistoryTag,
  validatedSnapshotCacheKey,
  validatedSnapshotTag,
} from "./validated-cache";

describe("validated-cache keys and tags", () => {
  it("separates cache keys by ticker", () => {
    assert.notDeepEqual(validatedSnapshotCacheKey("AAPL"), validatedSnapshotCacheKey("MSFT"));
    assert.notDeepEqual(scoreHistoryCacheKey("AAPL"), scoreHistoryCacheKey("MSFT"));
  });

  it("normalizes ticker case in keys and tags", () => {
    assert.deepEqual(validatedSnapshotCacheKey("aapl"), validatedSnapshotCacheKey("AAPL"));
    assert.equal(validatedSnapshotTag("cvs"), "validated-snapshot:CVS");
    assert.equal(scoreHistoryTag("ibm"), "score-history:IBM");
  });

  it("uses bounded revalidation intervals", () => {
    assert.equal(VALIDATED_SNAPSHOT_REVALIDATE_SECONDS, 300);
    assert.equal(SCORE_HISTORY_REVALIDATE_SECONDS, 3600);
    assert.ok(VALIDATED_SNAPSHOT_REVALIDATE_SECONDS < SCORE_HISTORY_REVALIDATE_SECONDS);
  });
});
