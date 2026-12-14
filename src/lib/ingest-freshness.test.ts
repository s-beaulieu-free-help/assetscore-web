import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  dateDaysBefore,
  DEFAULT_FRESHNESS_RULES,
  etCalendarDate,
  evaluateFreshness,
  type FreshnessSnapshot,
} from "./ingest-freshness";

function snapshot(overrides: Partial<FreshnessSnapshot> = {}): FreshnessSnapshot {
  const asOfDateEt = "2026-12-13";
  return {
    asOfDateEt,
    universeSize: 100,
    latest: {
      present: 100,
      fresh: 95,
      maxTradingDate: "2026-12-12",
      minTradingDate: "2026-12-01",
    },
    history: { withBars: 96 },
    sec: {
      withMetrics: 90,
      maxPeriodEnd: "2025-12-31",
      maxRetrievedAt: "2026-12-10T00:00:00.000Z",
    },
    runs: {
      marketstack: {
        job: "marketstack",
        mode: "incremental",
        status: "completed",
        symbolsSeen: 100,
        symbolsWritten: 98,
        finishedAt: "2026-12-13T00:00:00.000Z",
      },
      sec: {
        job: "sec",
        mode: "backfill",
        status: "completed",
        symbolsSeen: 100,
        symbolsWritten: 92,
        finishedAt: "2026-12-12T00:00:00.000Z",
      },
    },
    ...overrides,
  };
}

describe("ingest freshness rules", () => {
  it("passes a healthy snapshot", () => {
    const result = evaluateFreshness(snapshot());
    assert.equal(result.ok, true);
    assert.deepEqual(result.failures, []);
  });

  it("fails when latest prices are too old", () => {
    const result = evaluateFreshness(
      snapshot({
        latest: {
          present: 100,
          fresh: 10,
          maxTradingDate: "2026-11-01",
          minTradingDate: "2026-10-01",
        },
      }),
    );
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((item) => item.includes("max trading_date")));
  });

  it("fails when a completed-with-gaps run wrote too few symbols", () => {
    const result = evaluateFreshness(
      snapshot({
        runs: {
          marketstack: {
            job: "marketstack",
            mode: "incremental",
            status: "completed-with-gaps",
            symbolsSeen: 100,
            symbolsWritten: 40,
            finishedAt: "2026-12-13T00:00:00.000Z",
          },
          sec: snapshot().runs.sec,
        },
      }),
    );
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((item) => item.includes("marketstack write ratio")));
  });

  it("fails a failed ingestion run even if table coverage looks fine", () => {
    const result = evaluateFreshness(
      snapshot({
        runs: {
          marketstack: {
            job: "marketstack",
            mode: "incremental",
            status: "failed",
            symbolsSeen: 100,
            symbolsWritten: 0,
            finishedAt: "2026-12-13T00:00:00.000Z",
          },
          sec: snapshot().runs.sec,
        },
      }),
    );
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((item) => item.includes("failed")));
  });

  it("computes ET date helpers", () => {
    assert.match(etCalendarDate(new Date("2026-12-13T18:00:00Z")), /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(dateDaysBefore("2026-12-13", DEFAULT_FRESHNESS_RULES.maxLatestAgeDays), "2026-12-09");
  });
});
