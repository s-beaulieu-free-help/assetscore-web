import { readFileSync } from "node:fs";
import path from "node:path";
import {
  STAGE2_FROZEN_RETRIEVED_AT,
  STAGE2_INVENTORY_VERSION,
  STAGE2_TICKER_COUNT,
} from "./canonical-universe-stage2-approved";
import type { Stage2FrozenInventory } from "./canonical-universe-stage2";

export const STAGE2_INVENTORY_PATH = path.join("src", "data", "stage2-derivation-approved-inventory.json");

export function loadStage2FrozenInventory(
  filePath = path.join(process.cwd(), STAGE2_INVENTORY_PATH),
): Stage2FrozenInventory {
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Stage2FrozenInventory;
  if (parsed.version !== STAGE2_INVENTORY_VERSION) {
    throw new Error("Stage 2 inventory version is not the approved derivation inventory");
  }
  if (parsed.retrievedAt !== STAGE2_FROZEN_RETRIEVED_AT) {
    throw new Error("Stage 2 inventory timestamp is not the frozen retrievedAt");
  }
  if (parsed.tickerCount !== STAGE2_TICKER_COUNT || parsed.tickers.length !== STAGE2_TICKER_COUNT) {
    throw new Error("Stage 2 inventory does not contain 515 tickers");
  }
  if (parsed.snapshotWrites !== STAGE2_TICKER_COUNT) {
    throw new Error("Stage 2 inventory snapshot count is not 515");
  }
  if (parsed.eligibleSnapshots + parsed.incompleteSnapshots !== STAGE2_TICKER_COUNT) {
    throw new Error("Stage 2 inventory eligible and incomplete snapshots do not sum to 515");
  }
  if (parsed.expectedDerivedTotal !== parsed.preservedDerivedMetrics + parsed.acceptedMetricWrites) {
    throw new Error("Stage 2 inventory derived total is inconsistent");
  }
  if (parsed.expectedSnapshotTotal !== parsed.preservedSnapshots + parsed.snapshotWrites) {
    throw new Error("Stage 2 inventory snapshot total is inconsistent");
  }
  const tickers = new Set(parsed.tickers.map((row) => row.ticker));
  if (tickers.size !== STAGE2_TICKER_COUNT) {
    throw new Error("Stage 2 inventory contains duplicate tickers");
  }
  if (parsed.tickers.some((row) => row.ticker === "CAT" || row.ticker === "ORCL" || row.ticker === "ACN")) {
    throw new Error("Stage 2 inventory cannot include CAT, ORCL, or ACN");
  }
  if (parsed.tickers.some((row) => row.snapshotValid && !row.requiredMetricsReconciled)) {
    throw new Error("Stage 2 inventory marks an incomplete snapshot valid");
  }
  return parsed;
}
