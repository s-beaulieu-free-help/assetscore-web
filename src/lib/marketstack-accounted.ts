import { randomUUID } from "node:crypto";
import { marketstackPage, type MarketstackPageOptions } from "./marketstack";
import type { BudgetLane, MarketstackBudgetLedger } from "./marketstack-budget";
import { SharedCoordinationError, type CoordinationClient } from "./shared-coordination";
import { getProductionRpcStore } from "./shared-coordination-rpc";

/** Documented Marketstack charging is one request per ticker symbol in the call. */
export function marketstackAccountedCount(params: Record<string, string | number>): number {
  const symbols = params.symbols;
  if (typeof symbols !== "string" || symbols.trim() === "") return 1;
  const count = symbols
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean).length;
  return Math.max(1, count);
}

let sharedQuotaStore: CoordinationClient | null = null;

export function setSharedQuotaStore(store: CoordinationClient | null) {
  sharedQuotaStore = store;
}

function quotaStore(): CoordinationClient {
  return sharedQuotaStore ?? getProductionRpcStore();
}

/**
 * Account each Marketstack attempt against the durable shared ledger.
 * Process-local counters are not the authority for distributed quota enforcement.
 */
export async function accountedMarketstackPage<T>(
  lane: BudgetLane,
  path: string,
  params: Record<string, string | number>,
  ledger?: MarketstackBudgetLedger,
): Promise<{ pagination: { limit: number; offset: number; count: number; total: number }; data: T[] }> {
  void ledger;
  const store = quotaStore();
  const jobId = `quota:${lane}`;
  const open: string[] = [];
  const accountedCount = marketstackAccountedCount(params);
  let attempts = 0;
  const options: MarketstackPageOptions = {
    beforeAttempt: async () => {
      const reservation = await store.reserveQuota({
        idempotencyKey: `quota:${lane}:${randomUUID()}`,
        pipeline: lane,
        endpoint: path.slice(0, 120),
        count: accountedCount,
        jobId,
      });
      if (reservation.duplicate) {
        throw new SharedCoordinationError("duplicate reservation cannot start another provider call");
      }
      open.push(reservation.id);
      attempts += 1;
    },
  };
  try {
    const page = await marketstackPage<T>(path, params, options);
    const current = open.pop();
    if (current) {
      await store.finalizeQuota(current, "consumed");
      if (attempts > 0) await store.reconcileQuota(current, accountedCount);
    }
    for (const prior of open) {
      try {
        await store.finalizeQuota(prior, "failed");
      } catch {
        // Prior attempts stay charged if already finalized.
      }
    }
    return page;
  } catch (error) {
    const ambiguous = error instanceof Error && /unexpected|could not be reached|timed out|abort/i.test(error.message);
    const quotaBlocked = error instanceof Error && /quota-exhausted|budget is exhausted/i.test(error.message);
    if (!quotaBlocked) {
      for (const id of open) {
        try {
          await store.finalizeQuota(id, ambiguous ? "ambiguous" : "failed");
        } catch {
          // Already finalized reservations stay charged.
        }
      }
    } else {
      for (const id of open) {
        try {
          await store.finalizeQuota(id, "failed");
        } catch {
          // Already finalized reservations stay charged.
        }
      }
    }
    throw error;
  }
}
