/**
 * Dry-run invalidation plan for the 104 confirmed on-demand tickers.
 * Reads cache through read_on_demand_cache. Does not expire rows or call Marketstack.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { X535_ON_DEMAND_TICKERS, assertX535WritesClosed } from "../src/lib/x5-35-release.ts";
import { productionReader } from "./x535-production-read.ts";

const REPORT = path.join(process.cwd(), "shadow", "sec", "cache", "x535-ondemand-invalidate.json");

async function main() {
  assertX535WritesClosed(process.argv, "X5.35 on-demand cache invalidation");
  if (X535_ON_DEMAND_TICKERS.length !== 104) throw new Error("on-demand invalidation list must contain 104 tickers");
  const { db } = productionReader();
  const now = Date.now();
  const rows = [];
  let rpcCalls = 0;
  for (const ticker of X535_ON_DEMAND_TICKERS) {
    const { data, error } = await db.rpc("read_on_demand_cache", { p_ticker: ticker });
    rpcCalls += 1;
    if (error) throw new Error(`${ticker}: ${error.message}`);
    const cache = data as {
      ticker?: string;
      fundamentals_expires_at?: string | null;
      price_expires_at?: string | null;
      snapshot?: unknown;
    } | null;
    const fundamentalsFresh = Boolean(cache?.fundamentals_expires_at && Date.parse(cache.fundamentals_expires_at) > now);
    const priceFresh = Boolean(cache?.price_expires_at && Date.parse(cache.price_expires_at) > now);
    rows.push({
      ticker,
      cached: cache != null,
      hasSnapshot: cache?.snapshot != null,
      fundamentalsFresh,
      priceFresh,
      fundamentalsExpiresAt: cache?.fundamentals_expires_at ?? null,
      priceExpiresAt: cache?.price_expires_at ?? null,
      wouldExpireFundamentals: fundamentalsFresh,
      marketstack: false,
    });
  }
  const summary = {
    mode: "dry-run",
    writes: 0,
    marketstack: false,
    rpc: "read_on_demand_cache",
    rpcCalls,
    tickers: rows.length,
    cached: rows.filter((row) => row.cached).length,
    fundamentalsFresh: rows.filter((row) => row.fundamentalsFresh).length,
    wouldExpireFundamentals: rows.filter((row) => row.wouldExpireFundamentals).length,
    missingCache: rows.filter((row) => !row.cached).map((row) => row.ticker),
    rows,
  };
  mkdirSync(path.dirname(REPORT), { recursive: true });
  writeFileSync(REPORT, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ ...summary, rows: undefined, sample: rows.slice(0, 5) }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
