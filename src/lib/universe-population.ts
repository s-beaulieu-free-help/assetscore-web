import { readFileSync } from "node:fs";
import path from "node:path";
import { loadLastKnownGoodMembership, uniqueMembershipSymbols } from "./index-membership";
import { parseTicker } from "./stocks";

export type DataPopulation = "curated" | "on_demand";

let cachedCurated: Set<string> | null = null;

export function loadCuratedUniverse(cwd = process.cwd()): string[] {
  const publishedRaw = readFileSync(path.join(cwd, "src", "data", "top-rated.json"), "utf8");
  return uniqueMembershipSymbols(loadLastKnownGoodMembership(cwd, publishedRaw));
}

export function curatedTickerSet(cwd = process.cwd()): Set<string> {
  if (!cachedCurated) cachedCurated = new Set(loadCuratedUniverse(cwd));
  return cachedCurated;
}

export function resetCuratedUniverseCache() {
  cachedCurated = null;
}

export function classifyPopulation(raw: string, curated = curatedTickerSet()): DataPopulation | null {
  const ticker = parseTicker(raw);
  if (!ticker) return null;
  return curated.has(ticker) ? "curated" : "on_demand";
}

export function assertScheduledTicker(raw: string, curated = curatedTickerSet()): string {
  const ticker = parseTicker(raw);
  if (!ticker) throw new Error("malformed ticker");
  if (!curated.has(ticker)) throw new Error(`scheduled processing rejected non-curated ticker ${ticker}`);
  return ticker;
}

export function assertOnDemandTicker(raw: string, curated = curatedTickerSet()): string {
  const ticker = parseTicker(raw);
  if (!ticker) throw new Error("malformed ticker");
  if (curated.has(ticker)) throw new Error(`on-demand processing rejected curated ticker ${ticker}`);
  return ticker;
}

export function scheduledUniverse(curated = curatedTickerSet()): string[] {
  return [...curated].sort();
}
