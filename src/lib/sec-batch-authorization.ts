/**
 * Bounded multi-ticker SEC batch authorization.
 *
 * Separate from the single-ticker production canary runner.
 * Isolated execution only. Production batch execution stays disabled.
 * Default maximum batch size is 25, so the 518-stock universe is not enabled.
 */

import { createHash } from "node:crypto";
import { parseTicker } from "./stocks";
import { assertScheduledTicker, curatedTickerSet } from "./universe-population";
import { normalizeDate, secFactKey, type SecIngestRow } from "./sec-ingest-accounting";
import { canonicalJson } from "./sec-ticker-manifest";
import { IsolatedMarketStore } from "./isolated-market-store";

export const SEC_BATCH_IDENTITY = "sec_ticker_ingest" as const;
export const DEFAULT_SEC_BATCH_MAX_SIZE = 25;
export const SEC_BATCH_PRODUCTION_ENABLED = false;

export type BoundedBatchTickerManifest = {
  ticker: string;
  cik: string;
  filingCutoff: string;
  candidates: SecIngestRow[];
};

export type BoundedBatchManifest = {
  tickers: string[];
  filingCutoff: string;
  batchSize: number;
  manifests: BoundedBatchTickerManifest[];
};

export type BoundedBatchAuthorization = {
  readonly executionId: string;
  readonly identity: typeof SEC_BATCH_IDENTITY;
  readonly tickers: readonly string[];
  readonly manifestHash: string;
  readonly candidateKeys: readonly string[];
  readonly filingCutoff: string;
  readonly batchSize: number;
  readonly maxBatchSize: number;
};

export type BoundedBatchTickerResult = {
  ticker: string;
  status: "succeeded" | "failed" | "quarantined";
  writes: number;
  accounting: Record<string, number>;
  storedFacts: number;
  error: string | null;
};

export type BoundedBatchReport = {
  executionId: string;
  manifestHash: string;
  identity: typeof SEC_BATCH_IDENTITY;
  results: BoundedBatchTickerResult[];
  writes: number;
};

export function configuredBatchMaxSize(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SEC_BATCH_MAX_SIZE;
  if (raw == null || raw.trim() === "") return DEFAULT_SEC_BATCH_MAX_SIZE;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error("SEC batch maximum size must be a positive integer.");
  return value;
}

function sortedKeys(manifest: BoundedBatchManifest): string[] {
  return manifest.manifests
    .flatMap((item) => item.candidates.map((row) => secFactKey(row)))
    .sort((left, right) => left.localeCompare(right));
}

export function hashBoundedBatchManifest(manifest: BoundedBatchManifest): string {
  const canonical = {
    tickers: [...manifest.tickers],
    filingCutoff: manifest.filingCutoff,
    batchSize: manifest.batchSize,
    manifests: [...manifest.manifests]
      .map((item) => ({
        ticker: item.ticker,
        cik: item.cik,
        filingCutoff: item.filingCutoff,
        candidates: [...item.candidates]
          .map((row) => ({
            ticker: row.ticker,
            concept: row.concept,
            period_end: row.period_end,
            method: row.method,
            value: row.value ?? null,
            filed: row.filed ?? null,
            accession: row.accession ?? null,
          }))
          .sort((left, right) => secFactKey(left).localeCompare(secFactKey(right))),
      }))
      .sort((left, right) => left.ticker.localeCompare(right.ticker)),
  };
  return createHash("sha256").update(canonicalJson(canonical)).digest("hex");
}

function assertManifestScope(manifest: BoundedBatchManifest, curated: Set<string>, maxBatchSize: number) {
  if (!manifest.filingCutoff || !normalizeDate(manifest.filingCutoff)) {
    throw new Error("filing cutoff is required");
  }
  if (!Array.isArray(manifest.tickers) || manifest.tickers.length === 0) {
    throw new Error("exact ticker list is required");
  }
  if (manifest.batchSize !== manifest.tickers.length) {
    throw new Error("batch size must match the exact ticker list");
  }
  if (manifest.batchSize > maxBatchSize) {
    throw new Error("batch size exceeds the configured maximum");
  }
  if (manifest.batchSize >= 518 && maxBatchSize < 518) {
    throw new Error("full curated batch is not enabled");
  }
  const seen = new Set<string>();
  for (const raw of manifest.tickers) {
    const ticker = assertScheduledTicker(raw, curated);
    if (seen.has(ticker)) throw new Error("duplicate batch tickers are rejected");
    seen.add(ticker);
  }
  if (manifest.manifests.length !== manifest.tickers.length) {
    throw new Error("manifest ticker coverage must match the authorized ticker list");
  }
  const keys = new Set<string>();
  for (const item of manifest.manifests) {
    const ticker = parseTicker(item.ticker);
    if (!ticker || !seen.has(ticker)) throw new Error("unauthorized ticker");
    if (item.filingCutoff !== manifest.filingCutoff) throw new Error("wrong filing cutoff");
    for (const row of item.candidates) {
      if (row.ticker !== ticker) throw new Error("unauthorized ticker");
      const key = secFactKey(row);
      if (keys.has(key)) throw new Error("duplicate candidate key");
      keys.add(key);
      if (String(row.concept).startsWith("metric:")) throw new Error("metric writes are blocked in the fact batch");
      const filed = normalizeDate(row.filed);
      if (!filed || filed > manifest.filingCutoff) throw new Error("wrong filing cutoff");
    }
  }
  for (const ticker of manifest.tickers) {
    if (!manifest.manifests.some((item) => item.ticker === ticker)) {
      throw new Error("unauthorized ticker");
    }
  }
}

export function authorizeBoundedBatch(options: {
  executionId: string;
  identity?: string;
  manifest: BoundedBatchManifest;
  maxBatchSize?: number;
  curated?: Set<string>;
}): BoundedBatchAuthorization {
  const identity = options.identity ?? SEC_BATCH_IDENTITY;
  if (identity !== SEC_BATCH_IDENTITY) throw new Error("batch identity must be sec_ticker_ingest");
  if (!options.executionId.trim()) throw new Error("execution identity is required");
  const maxBatchSize = options.maxBatchSize ?? configuredBatchMaxSize();
  const curated = options.curated ?? curatedTickerSet();
  assertManifestScope(options.manifest, curated, maxBatchSize);
  const authorization: BoundedBatchAuthorization = Object.freeze({
    executionId: options.executionId,
    identity: SEC_BATCH_IDENTITY,
    tickers: Object.freeze([...options.manifest.tickers]),
    manifestHash: hashBoundedBatchManifest(options.manifest),
    candidateKeys: Object.freeze(sortedKeys(options.manifest)),
    filingCutoff: options.manifest.filingCutoff,
    batchSize: options.manifest.batchSize,
    maxBatchSize,
  });
  return authorization;
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function assertBoundedBatchBinding(
  authorization: BoundedBatchAuthorization,
  manifest: BoundedBatchManifest,
  identity: string = SEC_BATCH_IDENTITY,
) {
  if (identity !== authorization.identity) throw new Error("execution identity mismatch");
  if (manifest.batchSize !== authorization.batchSize) throw new Error("batch size mismatch");
  if (manifest.filingCutoff !== authorization.filingCutoff) throw new Error("wrong filing cutoff");
  if (!sameList(manifest.tickers, authorization.tickers)) throw new Error("authorized ticker list changed");
  const hash = hashBoundedBatchManifest(manifest);
  if (hash !== authorization.manifestHash) throw new Error("manifest changed after authorization");
  const keys = sortedKeys(manifest);
  if (!sameList(keys, authorization.candidateKeys)) throw new Error("unauthorized candidate key");
  for (const item of manifest.manifests) {
    if (!authorization.tickers.includes(item.ticker)) throw new Error("unauthorized ticker");
    for (const row of item.candidates) {
      if (!authorization.candidateKeys.includes(secFactKey(row))) throw new Error("unauthorized candidate key");
      if (!authorization.tickers.includes(row.ticker)) throw new Error("unauthorized ticker");
    }
  }
}

export class BoundedBatchExecutionRegistry {
  private runningIds = new Set<string>();
  private completedIds = new Set<string>();
  private runningHashes = new Set<string>();
  private completedHashes = new Set<string>();

  begin(authorization: BoundedBatchAuthorization) {
    if (this.runningIds.has(authorization.executionId) || this.completedIds.has(authorization.executionId)) {
      throw new Error("duplicate batch execution rejected");
    }
    if (this.runningHashes.has(authorization.manifestHash)) {
      throw new Error("overlapping batch execution rejected");
    }
    if (this.completedHashes.has(authorization.manifestHash)) {
      throw new Error("duplicate batch execution rejected");
    }
    this.runningIds.add(authorization.executionId);
    this.runningHashes.add(authorization.manifestHash);
  }

  finish(authorization: BoundedBatchAuthorization) {
    this.runningIds.delete(authorization.executionId);
    this.runningHashes.delete(authorization.manifestHash);
    this.completedIds.add(authorization.executionId);
    this.completedHashes.add(authorization.manifestHash);
  }
}

export async function executeBoundedBatch(options: {
  authorization: BoundedBatchAuthorization;
  manifest: BoundedBatchManifest;
  store: IsolatedMarketStore;
  registry: BoundedBatchExecutionRegistry;
  identity?: string;
  curated?: Set<string>;
  failTicker?: string;
  holdMs?: number;
}): Promise<BoundedBatchReport> {
  if (options.identity && options.identity !== SEC_BATCH_IDENTITY) {
    throw new Error("batch identity must be sec_ticker_ingest");
  }
  const curated = options.curated ?? curatedTickerSet();
  assertManifestScope(options.manifest, curated, options.authorization.maxBatchSize);
  assertBoundedBatchBinding(
    options.authorization,
    options.manifest,
    (options.identity as typeof SEC_BATCH_IDENTITY | undefined) ?? SEC_BATCH_IDENTITY,
  );
  options.registry.begin(options.authorization);
  try {
    if (options.holdMs) await new Promise((resolve) => setTimeout(resolve, options.holdMs));
    const results: BoundedBatchTickerResult[] = [];
    let writes = 0;
    for (const ticker of options.authorization.tickers) {
      const manifest = options.manifest.manifests.find((item) => item.ticker === ticker);
      if (!manifest) {
        results.push({
          ticker,
          status: "failed",
          writes: 0,
          accounting: {},
          storedFacts: options.store.getFacts(ticker).length,
          error: "missing manifest",
        });
        continue;
      }
      try {
        if (options.failTicker === ticker) throw new Error(`isolated failure for ${ticker}`);
        const accounting: Record<string, number> = {};
        let tickerWrites = 0;
        let conflict = false;
        for (const row of manifest.candidates) {
          if (!options.authorization.candidateKeys.includes(secFactKey(row))) {
            throw new Error("unauthorized candidate key");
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
          storedFacts: options.store.getFacts(ticker).length,
          error: conflict ? "equal-filed conflict quarantined" : null,
        });
      } catch (error) {
        results.push({
          ticker,
          status: "failed",
          writes: 0,
          accounting: {},
          storedFacts: options.store.getFacts(ticker).length,
          error: error instanceof Error ? error.message : "ticker failed",
        });
      }
    }
    return {
      executionId: options.authorization.executionId,
      manifestHash: options.authorization.manifestHash,
      identity: SEC_BATCH_IDENTITY,
      results,
      writes,
    };
  } finally {
    options.registry.finish(options.authorization);
  }
}

export function productionBatchExecutionAllowed(): boolean {
  return SEC_BATCH_PRODUCTION_ENABLED;
}
