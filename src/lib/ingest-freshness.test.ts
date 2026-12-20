import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  dateDaysBefore,
  DEFAULT_FRESHNESS_RULES,
  etCalendarDate,
  evaluateFreshness,
  hasExpectedLatestSession,
  shouldSkipMarketstackLatest,
  type FreshnessSnapshot,
} from "./ingest-freshness";

function snapshot(overrides: Partial<FreshnessSnapshot> = {}): FreshnessSnapshot {
  const asOfDateEt = "2026-12-15";
  return {
    asOfDateEt,
    expectedTradingDate: "2026-12-15",
    universeSize: 100,
    latest: {
      present: 100,
      fresh: 95,
      maxTradingDate: "2026-12-15",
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
        finishedAt: "2026-12-15T22:50:00.000Z",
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

  it("fails when latest prices are older than the four-day cutoff", () => {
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
    assert.ok(result.failures.some((item) => item.includes("cutoff")));
  });

  it("fails when a completed session is missing even inside the four-day window", () => {
    const result = evaluateFreshness(
      snapshot({
        asOfDateEt: "2026-12-15",
        expectedTradingDate: "2026-12-15",
        latest: {
          present: 100,
          fresh: 95,
          maxTradingDate: "2026-12-11",
          minTradingDate: "2026-12-01",
        },
      }),
    );
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((item) => item.includes("expected US session")));
  });

  it("does not require today's session before close when expected is the prior day", () => {
    const result = evaluateFreshness(
      snapshot({
        asOfDateEt: "2026-12-15",
        expectedTradingDate: "2026-12-14",
        latest: {
          present: 100,
          fresh: 95,
          maxTradingDate: "2026-12-14",
          minTradingDate: "2026-12-01",
        },
      }),
    );
    assert.equal(result.ok, true);
  });

  it("treats holiday-aware expected dates as the freshness target", () => {
    const result = evaluateFreshness(
      snapshot({
        asOfDateEt: "2026-04-03",
        expectedTradingDate: "2026-04-02",
        latest: {
          present: 100,
          fresh: 95,
          maxTradingDate: "2026-04-02",
          minTradingDate: "2026-03-20",
        },
      }),
    );
    assert.equal(result.ok, true);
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
            finishedAt: "2026-12-15T00:00:00.000Z",
          },
          sec: snapshot().runs.sec,
        },
      }),
    );
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((item) => item.includes("marketstack write ratio")));
  });

  it("treats SEC symbols_written as companies processed", () => {
    const result = evaluateFreshness(
      snapshot({
        runs: {
          marketstack: snapshot().runs.marketstack,
          sec: {
            job: "sec",
            mode: "backfill",
            status: "completed",
            symbolsSeen: 100,
            symbolsWritten: 40,
            finishedAt: "2026-12-12T00:00:00.000Z",
          },
        },
      }),
    );
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((item) => item.includes("sec processed ratio")));
    assert.ok(result.failures.some((item) => item.includes("companies processed")));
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
            finishedAt: "2026-12-15T00:00:00.000Z",
          },
          sec: snapshot().runs.sec,
        },
      }),
    );
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((item) => item.includes("failed")));
  });

  it("supports skip-if-fresh session checks", () => {
    assert.equal(hasExpectedLatestSession("2026-12-15", "2026-12-15"), true);
    assert.equal(hasExpectedLatestSession("2026-12-14", "2026-12-15"), false);
    assert.equal(hasExpectedLatestSession(null, "2026-12-15"), false);

    const skipFresh = shouldSkipMarketstackLatest({
      skipIfFresh: true,
      maxTradingDate: "2026-12-15",
      expectedTradingDate: "2026-12-15",
    });
    assert.equal(skipFresh.skip, true);

    const runStale = shouldSkipMarketstackLatest({
      skipIfFresh: true,
      maxTradingDate: "2026-12-11",
      expectedTradingDate: "2026-12-15",
    });
    assert.equal(runStale.skip, false);

    const forceRun = shouldSkipMarketstackLatest({
      skipIfFresh: false,
      maxTradingDate: "2026-12-15",
      expectedTradingDate: "2026-12-15",
    });
    assert.equal(forceRun.skip, false);
  });

  it("computes ET date helpers", () => {
    assert.match(etCalendarDate(new Date("2026-12-13T18:00:00Z")), /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(dateDaysBefore("2026-12-13", DEFAULT_FRESHNESS_RULES.maxLatestAgeDays), "2026-12-09");
  });
});
