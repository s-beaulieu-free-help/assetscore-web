import { dateDaysBefore, etCalendarDate, lastExpectedUsSession } from "./us-market-calendar";

export type FreshnessRules = {
  /** Calendar days behind America/New_York "today" allowed for max latest_prices.trading_date. */
  maxLatestAgeDays: number;
  /** Minimum share of universe tickers that must have a latest_prices row inside the age window. */
  minFreshLatestRatio: number;
  /** Minimum share of universe tickers that must have any normalized history bars. */
  minHistoryCoverageRatio: number;
  /** Minimum share of universe tickers that must have at least one valid SEC metric fact. */
  minSecMetricCoverageRatio: number;
  /** Minimum symbols_written / symbols_seen for the latest completed marketstack run. */
  minMarketstackWriteRatio: number;
  /** Minimum symbols_written / symbols_seen for the latest completed sec run.
   *  SEC symbols_written is companies processed, not records inserted or updated. */
  minSecWriteRatio: number;
};

export const DEFAULT_FRESHNESS_RULES: FreshnessRules = {
  maxLatestAgeDays: 4,
  minFreshLatestRatio: 0.9,
  minHistoryCoverageRatio: 0.9,
  minSecMetricCoverageRatio: 0.85,
  minMarketstackWriteRatio: 0.85,
  minSecWriteRatio: 0.85,
};

export type IngestionRunSummary = {
  job: string;
  mode: string;
  status: string;
  symbolsSeen: number;
  symbolsWritten: number;
  finishedAt: string | null;
};

export type FreshnessSnapshot = {
  asOfDateEt: string;
  expectedTradingDate: string;
  universeSize: number;
  latest: {
    present: number;
    fresh: number;
    maxTradingDate: string | null;
    minTradingDate: string | null;
  };
  history: {
    withBars: number;
  };
  sec: {
    withMetrics: number;
    maxPeriodEnd: string | null;
    maxRetrievedAt: string | null;
  };
  runs: {
    marketstack: IngestionRunSummary | null;
    sec: IngestionRunSummary | null;
  };
};

export type FreshnessEvaluation = {
  ok: boolean;
  failures: string[];
  warnings: string[];
  snapshot: FreshnessSnapshot;
  rules: FreshnessRules;
};

export { dateDaysBefore, etCalendarDate, lastExpectedUsSession };

export function hasExpectedLatestSession(
  maxTradingDate: string | null | undefined,
  expectedTradingDate: string,
): boolean {
  return Boolean(maxTradingDate && maxTradingDate >= expectedTradingDate);
}

/** Pure skip decision for Marketstack latest refresh (no network). */
export function shouldSkipMarketstackLatest(options: {
  skipIfFresh: boolean;
  maxTradingDate: string | null | undefined;
  expectedTradingDate: string;
}): { skip: boolean; reason: string } {
  if (!options.skipIfFresh) {
    return { skip: false, reason: "skip-if-fresh disabled" };
  }
  if (hasExpectedLatestSession(options.maxTradingDate, options.expectedTradingDate)) {
    return {
      skip: true,
      reason: `max trading_date ${options.maxTradingDate} already covers expected session ${options.expectedTradingDate}`,
    };
  }
  return {
    skip: false,
    reason: `max trading_date ${options.maxTradingDate ?? "null"} is behind expected session ${options.expectedTradingDate}`,
  };
}

export function evaluateFreshness(
  snapshot: FreshnessSnapshot,
  rules: FreshnessRules = DEFAULT_FRESHNESS_RULES,
): FreshnessEvaluation {
  const failures: string[] = [];
  const warnings: string[] = [];
  const universe = Math.max(snapshot.universeSize, 1);
  const cutoff = dateDaysBefore(snapshot.asOfDateEt, rules.maxLatestAgeDays);
  const expected = snapshot.expectedTradingDate;

  if (!snapshot.latest.maxTradingDate) {
    failures.push("latest_prices has no trading_date values.");
  } else {
    if (snapshot.latest.maxTradingDate < cutoff) {
      failures.push(
        `latest_prices max trading_date ${snapshot.latest.maxTradingDate} is older than allowed cutoff ${cutoff}.`,
      );
    }
    if (snapshot.latest.maxTradingDate < expected) {
      failures.push(
        `latest_prices max trading_date ${snapshot.latest.maxTradingDate} is behind expected US session ${expected}.`,
      );
    }
  }

  const freshRatio = snapshot.latest.fresh / universe;
  if (freshRatio < rules.minFreshLatestRatio) {
    failures.push(
      `Fresh latest_prices coverage ${(freshRatio * 100).toFixed(1)}% is below ${(rules.minFreshLatestRatio * 100).toFixed(0)}%.`,
    );
  }

  const historyRatio = snapshot.history.withBars / universe;
  if (historyRatio < rules.minHistoryCoverageRatio) {
    failures.push(
      `Normalized history coverage ${(historyRatio * 100).toFixed(1)}% is below ${(rules.minHistoryCoverageRatio * 100).toFixed(0)}%.`,
    );
  }

  const secRatio = snapshot.sec.withMetrics / universe;
  if (secRatio < rules.minSecMetricCoverageRatio) {
    failures.push(
      `SEC metric coverage ${(secRatio * 100).toFixed(1)}% is below ${(rules.minSecMetricCoverageRatio * 100).toFixed(0)}%.`,
    );
  }

  const market = snapshot.runs.marketstack;
  if (!market) {
    warnings.push("No marketstack ingestion_runs row was found.");
  } else if (market.status === "failed") {
    failures.push("Latest marketstack ingestion_run status is failed.");
  } else if (market.status === "running") {
    failures.push("Latest marketstack ingestion_run is still running.");
  } else if (market.symbolsSeen > 0) {
    const ratio = market.symbolsWritten / market.symbolsSeen;
    if (ratio < rules.minMarketstackWriteRatio) {
      failures.push(
        `Latest marketstack write ratio ${(ratio * 100).toFixed(1)}% is below ${(rules.minMarketstackWriteRatio * 100).toFixed(0)}% (${market.symbolsWritten}/${market.symbolsSeen}, status=${market.status}).`,
      );
    } else if (market.status === "completed-with-gaps") {
      warnings.push(
        `Latest marketstack run completed with gaps (${market.symbolsWritten}/${market.symbolsSeen}).`,
      );
    }
  }

  const secRun = snapshot.runs.sec;
  if (!secRun) {
    warnings.push("No sec ingestion_runs row was found.");
  } else if (secRun.status === "failed") {
    failures.push("Latest sec ingestion_run status is failed.");
  } else if (secRun.status === "running") {
    failures.push("Latest sec ingestion_run is still running.");
  } else if (secRun.symbolsSeen > 0) {
    const ratio = secRun.symbolsWritten / secRun.symbolsSeen;
    if (ratio < rules.minSecWriteRatio) {
      failures.push(
        `Latest sec processed ratio ${(ratio * 100).toFixed(1)}% is below ${(rules.minSecWriteRatio * 100).toFixed(0)}% (${secRun.symbolsWritten}/${secRun.symbolsSeen} companies processed, status=${secRun.status}).`,
      );
    } else if (secRun.status === "completed-with-gaps") {
      warnings.push(`Latest sec run completed with gaps (${secRun.symbolsWritten}/${secRun.symbolsSeen} companies processed).`);
    }
  }

  return {
    ok: failures.length === 0,
    failures,
    warnings,
    snapshot,
    rules,
  };
}
