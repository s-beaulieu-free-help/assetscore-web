import { parseTicker } from "./stocks";
import { assertScheduledTicker, curatedTickerSet } from "./universe-population";
import type { SecIngestRow } from "./sec-ingest-accounting";
import { IsolatedMarketStore } from "./isolated-market-store";

export type BatchTickerManifest = {
  ticker: string;
  cik: string;
  manifestHash: string;
  candidates: SecIngestRow[];
};

export type BatchAuthorization = {
  jobId: string;
  identity: "sec_ticker_ingest";
  tickers: string[];
  manifests: BatchTickerManifest[];
  maxCandidates: number;
  maxWrites: number;
  concurrency: number;
};

export type BatchTickerResult = {
  ticker: string;
  status: "succeeded" | "failed" | "quarantined" | "skipped";
  writes: number;
  accounting: Record<string, number>;
  error: string | null;
};

export type BatchJobReport = {
  jobId: string;
  stopped: boolean;
  stopReason: string | null;
  checkpoint: string | null;
  results: BatchTickerResult[];
  writes: number;
};

/**
 * The production upsert still requires exactly one enabled ticker.
 * This batch authorizer is isolated-only and does not replace that gate.
 */
export function assertBatchAuthorization(auth: BatchAuthorization, curated = curatedTickerSet()): void {
  if (auth.identity !== "sec_ticker_ingest") throw new Error("batch identity must be sec_ticker_ingest");
  if (!auth.jobId.trim()) throw new Error("batch job id is required");
  if (auth.tickers.length === 0) throw new Error("batch ticker set is required");
  if (auth.concurrency < 1 || auth.concurrency > 2) throw new Error("batch concurrency must be 1 or 2");
  const unique = new Set(auth.tickers.map((ticker) => assertScheduledTicker(ticker, curated)));
  if (unique.size !== auth.tickers.length) throw new Error("duplicate batch tickers are rejected");
  const candidateCount = auth.manifests.reduce((sum, manifest) => sum + manifest.candidates.length, 0);
  if (candidateCount > auth.maxCandidates) throw new Error("batch candidate count exceeds the authorized maximum");
  for (const manifest of auth.manifests) {
    const ticker = parseTicker(manifest.ticker);
    if (!ticker || !unique.has(ticker)) throw new Error("manifest ticker is outside the authorized batch");
    for (const row of manifest.candidates) {
      if (row.ticker !== ticker) throw new Error("cross-ticker batch candidate rejected");
      if (String(row.concept).startsWith("metric:")) throw new Error("metric writes are blocked in the fact batch");
    }
  }
}

export async function executeIsolatedBatch(options: {
  auth: BatchAuthorization;
  store: IsolatedMarketStore;
  curated?: Set<string>;
  failTicker?: string;
}): Promise<BatchJobReport> {
  const curated = options.curated ?? curatedTickerSet();
  assertBatchAuthorization(options.auth, curated);
  const results: BatchTickerResult[] = [];
  let writes = 0;
  let stopped = false;
  let stopReason: string | null = null;
  let checkpoint: string | null = null;

  for (const ticker of options.auth.tickers) {
    if (stopped) {
      results.push({ ticker, status: "skipped", writes: 0, accounting: {}, error: stopReason });
      continue;
    }
    const manifest = options.auth.manifests.find((item) => item.ticker === ticker);
    if (!manifest) {
      results.push({ ticker, status: "failed", writes: 0, accounting: {}, error: "missing manifest" });
      continue;
    }
    try {
      if (options.failTicker === ticker) throw new Error(`isolated failure for ${ticker}`);
      const accounting: Record<string, number> = {};
      let tickerWrites = 0;
      let conflict = false;
      for (const row of manifest.candidates) {
        if (writes >= options.auth.maxWrites) {
          stopped = true;
          stopReason = "global write maximum reached";
          break;
        }
        const outcome = options.store.upsertFact(row);
        accounting[outcome] = (accounting[outcome] ?? 0) + 1;
        if (outcome === "inserted" || outcome === "updated") {
          writes += 1;
          tickerWrites += 1;
        }
        if (outcome === "retained_equal_filed_conflict") conflict = true;
      }
      results.push({
        ticker,
        status: conflict ? "quarantined" : "succeeded",
        writes: tickerWrites,
        accounting,
        error: conflict ? "equal-filed conflict quarantined" : null,
      });
      checkpoint = ticker;
    } catch (error) {
      results.push({
        ticker,
        status: "failed",
        writes: 0,
        accounting: {},
        error: error instanceof Error ? error.message : "ticker failed",
      });
      checkpoint = ticker;
    }
  }

  return { jobId: options.auth.jobId, stopped, stopReason, checkpoint, results, writes };
}
