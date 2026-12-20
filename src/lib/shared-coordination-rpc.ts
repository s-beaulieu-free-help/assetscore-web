import { createClient } from "@supabase/supabase-js";
import { normalizeSupabaseProjectUrl } from "./supabase/project-url";
import {
  SharedCoordinationError,
  type CoordinationClient,
  type LeaseGrant,
  type QuotaOutcome,
  type QuotaPipeline,
  type RefreshType,
  type SharedCacheRow,
} from "./shared-coordination";
import type { FmpSnapshot } from "./fmp";

type RpcCaller = (fn: string, args: Record<string, unknown>) => Promise<unknown>;

function productionAdmin() {
  const rawUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!rawUrl || !key) return null;
  try {
    const url = normalizeSupabaseProjectUrl(rawUrl);
    return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  } catch {
    return null;
  }
}

/** Server-only RPC adapter. Service-role credentials stay off the client. */
export class RpcCoordinationStore implements CoordinationClient {
  readonly operations = { db: 0 };

  constructor(private readonly rpc: RpcCaller) {}

  private async call<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    this.operations.db += 1;
    try {
      return (await this.rpc(fn, args)) as T;
    } catch (error) {
      const message = error instanceof Error ? error.message : "coordination query failed";
      throw new SharedCoordinationError(message);
    }
  }

  readCache(ticker: string) {
    return this.call<SharedCacheRow | null>("read_on_demand_cache", { p_ticker: ticker });
  }

  reserveQuota(input: {
    idempotencyKey: string;
    pipeline: QuotaPipeline;
    endpoint: string;
    count: number;
    jobId: string;
    now?: Date;
  }) {
    return this.call<{ id: string; status: string; period_key: string; reserved_count: number; duplicate: boolean }>(
      "reserve_marketstack_quota",
      {
        p_idempotency_key: input.idempotencyKey,
        p_pipeline: input.pipeline,
        p_endpoint: input.endpoint,
        p_count: input.count,
        p_job_id: input.jobId,
        p_now: (input.now ?? new Date()).toISOString(),
      },
    );
  }

  finalizeQuota(reservationId: string, outcome: QuotaOutcome) {
    return this.call<{ id: string; status: string }>("finalize_marketstack_quota", {
      p_reservation_id: reservationId,
      p_outcome: outcome,
    });
  }

  reconcileQuota(reservationId: string, actualCount: number) {
    return this.call<{ id: string; status: string; actual_count: number }>("reconcile_marketstack_quota", {
      p_reservation_id: reservationId,
      p_actual_count: actualCount,
    });
  }

  readUsage(now = new Date()) {
    return this.call<{
      period_key: string;
      pipelines: Array<{
        pipeline: string;
        reserved_outstanding: number;
        confirmed_consumed: number;
        failed_count: number;
        ambiguous_count: number;
        used: number;
      }>;
    }>("read_marketstack_quota_usage", { p_now: now.toISOString() });
  }

  acquireLease(input: {
    ticker: string;
    refreshType: RefreshType;
    ownerToken: string;
    jobId: string;
    ttlMs: number;
    now?: Date;
  }) {
    return this.call<LeaseGrant>("acquire_on_demand_lease", {
      p_ticker: input.ticker,
      p_refresh_type: input.refreshType,
      p_owner_token: input.ownerToken,
      p_job_id: input.jobId,
      p_ttl_ms: input.ttlMs,
      p_now: (input.now ?? new Date()).toISOString(),
    });
  }

  renewLease(input: {
    ticker: string;
    refreshType: RefreshType;
    ownerToken: string;
    fencingToken: number;
    ttlMs: number;
    now?: Date;
  }) {
    return this.call<{ renewed: boolean }>("renew_on_demand_lease", {
      p_ticker: input.ticker,
      p_refresh_type: input.refreshType,
      p_owner_token: input.ownerToken,
      p_fencing_token: input.fencingToken,
      p_ttl_ms: input.ttlMs,
      p_now: (input.now ?? new Date()).toISOString(),
    });
  }

  releaseLease(input: { ticker: string; refreshType: RefreshType; ownerToken: string; fencingToken: number }) {
    return this.call<{ released: boolean }>("release_on_demand_lease", {
      p_ticker: input.ticker,
      p_refresh_type: input.refreshType,
      p_owner_token: input.ownerToken,
      p_fencing_token: input.fencingToken,
    });
  }

  commitCache(input: {
    ticker: string;
    refreshType: RefreshType;
    ownerToken: string;
    fencingToken: number;
    snapshot: FmpSnapshot | null;
    availability: string;
    priceTtlMs: number;
    fundamentalsTtlMs: number;
    metadata: Record<string, unknown>;
    now?: Date;
  }) {
    return this.call<{ committed: boolean; cache_generation: number }>("commit_on_demand_cache", {
      p_ticker: input.ticker,
      p_refresh_type: input.refreshType,
      p_owner_token: input.ownerToken,
      p_fencing_token: input.fencingToken,
      p_snapshot: input.snapshot,
      p_availability: input.availability,
      p_price_ttl_ms: input.priceTtlMs,
      p_fundamentals_ttl_ms: input.fundamentalsTtlMs,
      p_metadata: input.metadata,
      p_now: (input.now ?? new Date()).toISOString(),
    });
  }

  markFailed(input: { ticker: string; refreshType: RefreshType; ownerToken: string; fencingToken: number; now?: Date }) {
    return this.call<{ marked: boolean }>("mark_on_demand_refresh_failed", {
      p_ticker: input.ticker,
      p_refresh_type: input.refreshType,
      p_owner_token: input.ownerToken,
      p_fencing_token: input.fencingToken,
      p_now: (input.now ?? new Date()).toISOString(),
    });
  }
}

let productionStore: RpcCoordinationStore | null = null;

export function getProductionRpcStore(): RpcCoordinationStore {
  if (productionStore) return productionStore;
  productionStore = new RpcCoordinationStore(async (fn, args) => {
    const admin = productionAdmin();
    if (!admin) throw new SharedCoordinationError("shared coordination unavailable");
    const { data, error } = await admin.rpc(fn, args);
    if (error) throw new SharedCoordinationError(error.message);
    return data;
  });
  return productionStore;
}
