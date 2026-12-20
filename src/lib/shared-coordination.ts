import { randomUUID } from "node:crypto";
import type { FmpSnapshot } from "./fmp";

export type SqlClient = {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
};

export type QuotaPipeline = "curated" | "on_demand" | "reserved";
export type QuotaOutcome = "consumed" | "failed" | "ambiguous" | "cancelled";
export type RefreshType = "bundle" | "sec" | "price";

export type SharedCacheRow = {
  ticker: string;
  fundamentals_retrieved_at: string | null;
  fundamentals_expires_at: string | null;
  price_retrieved_at: string | null;
  price_expires_at: string | null;
  history_retrieved_at: string | null;
  history_expires_at: string | null;
  availability_state: string;
  last_successful_refresh: string | null;
  last_attempted_refresh: string | null;
  refresh_status: string;
  cache_generation: number;
  provider_metadata: Record<string, unknown>;
  snapshot: FmpSnapshot | null;
};

export type LeaseGrant = {
  acquired: boolean;
  owner_token?: string;
  fencing_token?: number;
  job_id?: string;
  reason?: string;
};

export type OperationCounter = { db: number };

function asJson<T>(value: unknown): T {
  if (typeof value === "string") return JSON.parse(value) as T;
  return value as T;
}

export class SharedCoordinationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SharedCoordinationError";
  }
}

/** Server-side coordination against the shared Postgres functions. */
export type CoordinationClient = Pick<
  SharedCoordinationStore,
  | "operations"
  | "readCache"
  | "reserveQuota"
  | "finalizeQuota"
  | "reconcileQuota"
  | "readUsage"
  | "acquireLease"
  | "renewLease"
  | "releaseLease"
  | "commitCache"
  | "markFailed"
>;

export class SharedCoordinationStore {
  constructor(
    private readonly db: SqlClient,
    readonly operations: OperationCounter = { db: 0 },
  ) {}

  private async call<T>(sql: string, params: unknown[]): Promise<T> {
    this.operations.db += 1;
    try {
      const result = await this.db.query<{ result: unknown }>(sql, params);
      return asJson<T>(result.rows[0]?.result ?? null);
    } catch (error) {
      const message = error instanceof Error ? error.message : "coordination query failed";
      throw new SharedCoordinationError(message);
    }
  }

  readCache(ticker: string) {
    return this.call<SharedCacheRow | null>("select public.read_on_demand_cache($1) as result", [ticker]);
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
      "select public.reserve_marketstack_quota($1, $2, $3, $4, $5, $6::timestamptz) as result",
      [input.idempotencyKey, input.pipeline, input.endpoint, input.count, input.jobId, (input.now ?? new Date()).toISOString()],
    );
  }

  finalizeQuota(reservationId: string, outcome: QuotaOutcome) {
    return this.call<{ id: string; status: string }>("select public.finalize_marketstack_quota($1::uuid, $2) as result", [
      reservationId,
      outcome,
    ]);
  }

  reconcileQuota(reservationId: string, actualCount: number) {
    return this.call<{ id: string; status: string; actual_count: number }>(
      "select public.reconcile_marketstack_quota($1::uuid, $2) as result",
      [reservationId, actualCount],
    );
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
    }>("select public.read_marketstack_quota_usage($1::timestamptz) as result", [now.toISOString()]);
  }

  acquireLease(input: {
    ticker: string;
    refreshType: RefreshType;
    ownerToken: string;
    jobId: string;
    ttlMs: number;
    now?: Date;
  }) {
    return this.call<LeaseGrant>(
      "select public.acquire_on_demand_lease($1, $2, $3, $4, $5, $6::timestamptz) as result",
      [input.ticker, input.refreshType, input.ownerToken, input.jobId, input.ttlMs, (input.now ?? new Date()).toISOString()],
    );
  }

  renewLease(input: {
    ticker: string;
    refreshType: RefreshType;
    ownerToken: string;
    fencingToken: number;
    ttlMs: number;
    now?: Date;
  }) {
    return this.call<{ renewed: boolean }>(
      "select public.renew_on_demand_lease($1, $2, $3, $4, $5, $6::timestamptz) as result",
      [input.ticker, input.refreshType, input.ownerToken, input.fencingToken, input.ttlMs, (input.now ?? new Date()).toISOString()],
    );
  }

  releaseLease(input: { ticker: string; refreshType: RefreshType; ownerToken: string; fencingToken: number }) {
    return this.call<{ released: boolean }>("select public.release_on_demand_lease($1, $2, $3, $4) as result", [
      input.ticker,
      input.refreshType,
      input.ownerToken,
      input.fencingToken,
    ]);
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
    return this.call<{ committed: boolean; cache_generation: number }>(
      "select public.commit_on_demand_cache($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::jsonb, $10::timestamptz) as result",
      [
        input.ticker,
        input.refreshType,
        input.ownerToken,
        input.fencingToken,
        input.snapshot ? JSON.stringify(input.snapshot) : null,
        input.availability,
        input.priceTtlMs,
        input.fundamentalsTtlMs,
        JSON.stringify(input.metadata),
        (input.now ?? new Date()).toISOString(),
      ],
    );
  }

  markFailed(input: { ticker: string; refreshType: RefreshType; ownerToken: string; fencingToken: number; now?: Date }) {
    return this.call<{ marked: boolean }>(
      "select public.mark_on_demand_refresh_failed($1, $2, $3, $4, $5::timestamptz) as result",
      [input.ticker, input.refreshType, input.ownerToken, input.fencingToken, (input.now ?? new Date()).toISOString()],
    );
  }
}

export function newOwnerToken() {
  return randomUUID();
}

export function utcPeriodKey(now = new Date()) {
  return now.toISOString().slice(0, 7);
}
