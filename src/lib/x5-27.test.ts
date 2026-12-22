import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import pg from "pg";
import { SharedCoordinationStore, type SqlClient } from "./shared-coordination";
import { loadSharedOnDemandPage, type SharedInstanceStats, type SharedRefreshProviders } from "./shared-on-demand";
import { MARKETSTACK_QUOTA_POLICY } from "./marketstack-quota";
import { loadCuratedUniverse } from "./universe-population";
import { SEC_BATCH_PRODUCTION_ENABLED, productionBatchExecutionAllowed } from "./sec-batch-authorization";
import { lastExpectedUsSession } from "./us-market-calendar";

const FIXTURE_SESSION = lastExpectedUsSession();
const CURATED = new Set(["AAPL", "MSFT", "ORCL"]);
const EVIDENCE = "F:\\sec-fact-archive-bench\\stage-x5-27-distributed-coordination";
const MIGRATION = path.join(process.cwd(), "supabase", "migrations", "20261219200000_x527_distributed_coordination.sql");

const measurements: Record<string, { operations: number; marketstackCalls: number; secCalls?: number; note: string }> = {};

type ClientHandle = {
  client: pg.Client;
  store: SharedCoordinationStore;
};

let db: PGlite;
let server: PGLiteSocketServer;
let port = 0;
let admin: pg.Client;
const instances: ClientHandle[] = [];
let isolatedApplied = false;

async function freePort() {
  return await new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const chosen = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(chosen));
    });
    probe.on("error", reject);
  });
}

function sqlClient(client: pg.Client): SqlClient {
  let chain: Promise<unknown> = Promise.resolve();
  return {
    query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]) {
      const run = chain.then(async () => {
        const result = await client.query(sql, params);
        return { rows: result.rows as T[] };
      });
      chain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}

async function connectClient() {
  const client = new pg.Client({
    host: "127.0.0.1",
    port,
    user: "postgres",
    password: "postgres",
    database: "postgres",
  });
  client.on("error", () => undefined);
  await client.connect();
  return client;
}

async function resetState() {
  await admin.query(`
    update public.marketstack_quota_policy
    set monthly_limit = 100000,
        curated_limit = 65000,
        on_demand_limit = 20000,
        reserved_limit = 10000,
        safety_margin = 5000
    where id = 1
  `);
  await admin.query(`
    truncate public.marketstack_quota_reservations,
             public.marketstack_quota_period_usage,
             public.on_demand_cache_state,
             public.on_demand_refresh_leases
  `);
  for (const instance of instances) instance.store.operations.db = 0;
}

function providers(options: {
  delayMs?: number;
  fail?: boolean;
  timeout?: boolean;
  price?: number;
  counters?: { latest: number; history: number; sec: number };
  inflight?: { current: number; max: number };
} = {}): SharedRefreshProviders & { counters: { latest: number; history: number; sec: number } } {
  const counters = options.counters ?? { latest: 0, history: 0, sec: 0 };
  const pause = async () => {
    if (options.inflight) {
      options.inflight.current += 1;
      options.inflight.max = Math.max(options.inflight.max, options.inflight.current);
    }
    if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    if (options.inflight) options.inflight.current -= 1;
  };
  return {
    counters,
    async fetchLatest(ticker: string) {
      counters.latest += 1;
      await pause();
      if (options.timeout) throw new Error("Marketstack latest timed out");
      if (options.fail) throw new Error("provider failure");
      return { trading_date: FIXTURE_SESSION, close: options.price ?? 21, exchange: "XNAS", ticker } as {
        trading_date: string;
        close: number;
        exchange: string | null;
      };
    },
    async fetchHistory() {
      counters.history += 1;
      await pause();
      if (options.fail) throw new Error("provider failure");
      return [
        { trading_date: "2026-06-01", high: 20, low: 14, close: 18 },
        { trading_date: FIXTURE_SESSION, high: 22, low: 17, close: 21 },
      ];
    },
    async fetchFundamentals() {
      counters.sec += 1;
      await pause();
      return {
        name: "Fixture On Demand Inc.",
        sector: "Information Technology",
        industry: "Software",
        revenueGrowth: 0.12,
        netMargin: 0.2,
        currentRatio: 1.5,
        debtToEquity: 0.4,
        eps: 2,
        shares: 1000,
        accession: "0001",
      };
    },
  };
}

function stats(): SharedInstanceStats {
  return { marketstackCalls: 0, secCalls: 0, refreshes: 0 };
}

async function laneUsed(pipeline: string, now = new Date()) {
  const usage = await instances[0].store.readUsage(now);
  const row = usage.pipelines.find((item) => item.pipeline === pipeline);
  return Number(row?.used ?? 0);
}

async function reservationCount(jobId?: string) {
  const result = jobId
    ? await admin.query("select count(*)::int as n from public.marketstack_quota_reservations where job_id = $1", [jobId])
    : await admin.query("select count(*)::int as n from public.marketstack_quota_reservations");
  return Number(result.rows[0].n);
}

describe("X5.27 distributed coordination", { concurrency: false }, () => {
  before(async () => {
    db = new PGlite();
    port = await freePort();
    server = new PGLiteSocketServer({ db, port, host: "127.0.0.1", maxConnections: 16 });
    await server.start();
    admin = await connectClient();
    await admin.query(`
      do $$ begin
        if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
        if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
        if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
        if not exists (select 1 from pg_roles where rolname = 'sec_ticker_ingest') then create role sec_ticker_ingest nologin; end if;
        if not exists (select 1 from pg_roles where rolname = 'x527_denied') then create role x527_denied nologin; end if;
      end $$;
    `);
    await admin.query(readFileSync(MIGRATION, "utf8"));
    isolatedApplied = true;
    for (let index = 0; index < 10; index += 1) {
      const client = await connectClient();
      instances.push({ client, store: new SharedCoordinationStore(sqlClient(client)) });
    }
  });

  beforeEach(async () => {
    await resetState();
  });

  after(async () => {
    mkdirSync(EVIDENCE, { recursive: true });
    writeFileSync(
      path.join(EVIDENCE, "measured-ops.json"),
      JSON.stringify({ isolatedApplied, measurements }, null, 2),
    );
    for (const instance of instances) await instance.client.end();
    await admin?.end();
    await server?.stop();
    await db?.close();
  });

  it("applies the migration only on the isolated database", async () => {
    assert.equal(isolatedApplied, true);
    const tables = await admin.query(`
      select tablename from pg_tables
      where schemaname = 'public'
        and tablename in (
          'marketstack_quota_policy',
          'marketstack_quota_period_usage',
          'marketstack_quota_reservations',
          'on_demand_cache_state',
          'on_demand_refresh_leases'
        )
      order by tablename
    `);
    assert.equal(tables.rows.length, 5);
    const policy = await admin.query("select monthly_limit, curated_limit, on_demand_limit, reserved_limit, safety_margin from public.marketstack_quota_policy where id = 1");
    assert.equal(Number(policy.rows[0].monthly_limit), 100000);
    assert.equal(Number(policy.rows[0].curated_limit), MARKETSTACK_QUOTA_POLICY.curatedMonthly);
    assert.equal(Number(policy.rows[0].on_demand_limit), MARKETSTACK_QUOTA_POLICY.onDemandMonthly);
    assert.equal(Number(policy.rows[0].reserved_limit), MARKETSTACK_QUOTA_POLICY.operationalReserveMonthly);
    assert.equal(Number(policy.rows[0].safety_margin), MARKETSTACK_QUOTA_POLICY.safetyMarginMonthly);
  });

  it("reserves concurrently across independent instances without overspending", async () => {
    await admin.query("update public.marketstack_quota_policy set on_demand_limit = 5 where id = 1");
    const attempts = await Promise.allSettled(
      Array.from({ length: 20 }, (_, index) =>
        instances[index % instances.length].store.reserveQuota({
          idempotencyKey: `concurrent-${index}-key`,
          pipeline: "on_demand",
          endpoint: "/v2/eod/latest",
          count: 1,
          jobId: `job:concurrent:${index}`,
        }),
      ),
    );
    const granted = attempts.filter((item) => item.status === "fulfilled").length;
    const rejected = attempts.filter((item) => item.status === "rejected").length;
    assert.equal(granted, 5);
    assert.equal(rejected, 15);
    assert.equal(await laneUsed("on_demand"), 5);
    assert.equal(await reservationCount(), 5);
  });

  it("grants a reservation at one request below the limit and at the exact boundary", async () => {
    await admin.query("update public.marketstack_quota_policy set on_demand_limit = 5 where id = 1");
    for (let index = 0; index < 4; index += 1) {
      await instances[0].store.reserveQuota({
        idempotencyKey: `below-limit-${index}`,
        pipeline: "on_demand",
        endpoint: "/v2/eod/latest",
        count: 1,
        jobId: `job:below:${index}`,
      });
    }
    assert.equal(await laneUsed("on_demand"), 4);
    const boundary = await instances[1].store.reserveQuota({
      idempotencyKey: "exact-boundary-key",
      pipeline: "on_demand",
      endpoint: "/v2/eod/latest",
      count: 1,
      jobId: "job:boundary",
    });
    assert.equal(boundary.status, "reserved");
    assert.equal(await laneUsed("on_demand"), 5);
  });

  it("rejects a reservation at the limit", async () => {
    await admin.query("update public.marketstack_quota_policy set on_demand_limit = 3 where id = 1");
    for (let index = 0; index < 3; index += 1) {
      await instances[0].store.reserveQuota({
        idempotencyKey: `at-limit-${index}-key`,
        pipeline: "on_demand",
        endpoint: "/v2/eod/latest",
        count: 1,
        jobId: `job:limit:${index}`,
      });
    }
    await assert.rejects(
      () =>
        instances[1].store.reserveQuota({
          idempotencyKey: "rejected-at-limit",
          pipeline: "on_demand",
          endpoint: "/v2/eod/latest",
          count: 1,
          jobId: "job:rejected",
        }),
      /quota-exhausted/,
    );
    assert.equal(await laneUsed("on_demand"), 3);
  });

  it("keeps curated and on-demand allocations isolated", async () => {
    await admin.query("update public.marketstack_quota_policy set on_demand_limit = 2, curated_limit = 4 where id = 1");
    await instances[0].store.reserveQuota({
      idempotencyKey: "ondemand-iso-1",
      pipeline: "on_demand",
      endpoint: "/v2/eod/latest",
      count: 2,
      jobId: "job:ondemand:iso",
    });
    await assert.rejects(
      () =>
        instances[1].store.reserveQuota({
          idempotencyKey: "ondemand-iso-2",
          pipeline: "on_demand",
          endpoint: "/v2/eod/latest",
          count: 1,
          jobId: "job:ondemand:iso2",
        }),
      /quota-exhausted/,
    );
    const curated = await instances[2].store.reserveQuota({
      idempotencyKey: "curated-iso-1",
      pipeline: "curated",
      endpoint: "/v2/eod/latest",
      count: 1,
      jobId: "job:curated:iso",
    });
    assert.equal(curated.status, "reserved");
    assert.equal(await laneUsed("curated"), 1);
    assert.equal(await laneUsed("on_demand"), 2);
  });

  it("protects the operational reserve from other pipelines", async () => {
    await admin.query("update public.marketstack_quota_policy set on_demand_limit = 1, reserved_limit = 2 where id = 1");
    await instances[0].store.reserveQuota({
      idempotencyKey: "reserve-protect-od",
      pipeline: "on_demand",
      endpoint: "/v2/eod/latest",
      count: 1,
      jobId: "job:reserve:od",
    });
    await assert.rejects(
      () =>
        instances[1].store.reserveQuota({
          idempotencyKey: "reserve-protect-od2",
          pipeline: "on_demand",
          endpoint: "/v2/eod",
          count: 1,
          jobId: "job:reserve:od2",
        }),
      /quota-exhausted/,
    );
    const reserved = await instances[2].store.reserveQuota({
      idempotencyKey: "reserve-protect-rs",
      pipeline: "reserved",
      endpoint: "/v2/eod/latest",
      count: 1,
      jobId: "job:reserve:rs",
    });
    assert.equal(reserved.status, "reserved");
    assert.equal(await laneUsed("reserved"), 1);
  });

  it("preserves the safety margin", async () => {
    await admin.query(`
      update public.marketstack_quota_policy
      set monthly_limit = 20, safety_margin = 5, curated_limit = 20, on_demand_limit = 20, reserved_limit = 20
      where id = 1
    `);
    await instances[0].store.reserveQuota({
      idempotencyKey: "safety-margin-fill",
      pipeline: "curated",
      endpoint: "/v2/eod/latest",
      count: 15,
      jobId: "job:safety:fill",
    });
    await assert.rejects(
      () =>
        instances[1].store.reserveQuota({
          idempotencyKey: "safety-margin-over",
          pipeline: "on_demand",
          endpoint: "/v2/eod/latest",
          count: 1,
          jobId: "job:safety:over",
        }),
      /quota-exhausted/,
    );
    assert.equal(await laneUsed("curated"), 15);
    assert.equal(await laneUsed("on_demand"), 0);
  });

  it("treats a duplicate reservation as idempotent", async () => {
    const first = await instances[0].store.reserveQuota({
      idempotencyKey: "duplicate-reserve-key",
      pipeline: "on_demand",
      endpoint: "/v2/eod/latest",
      count: 1,
      jobId: "job:duplicate",
    });
    const second = await instances[1].store.reserveQuota({
      idempotencyKey: "duplicate-reserve-key",
      pipeline: "on_demand",
      endpoint: "/v2/eod/latest",
      count: 1,
      jobId: "job:duplicate",
    });
    assert.equal(second.duplicate, true);
    assert.equal(second.id, first.id);
    assert.equal(await laneUsed("on_demand"), 1);
    assert.equal(await reservationCount(), 1);
    await assert.rejects(
      () =>
        instances[2].store.reserveQuota({
          idempotencyKey: "duplicate-reserve-key",
          pipeline: "on_demand",
          endpoint: "/v2/eod/latest",
          count: 2,
          jobId: "job:duplicate",
        }),
      /idempotency key conflict/,
    );
  });

  it("rejects double consumption of one reservation", async () => {
    const reserved = await instances[0].store.reserveQuota({
      idempotencyKey: "double-consume-key",
      pipeline: "on_demand",
      endpoint: "/v2/eod/latest",
      count: 1,
      jobId: "job:double",
    });
    await instances[0].store.finalizeQuota(reserved.id, "consumed");
    await assert.rejects(() => instances[1].store.finalizeQuota(reserved.id, "consumed"), /already finalized/);
    const usage = await instances[0].store.readUsage();
    const row = usage.pipelines.find((item) => item.pipeline === "on_demand");
    assert.equal(Number(row?.confirmed_consumed), 1);
    assert.equal(Number(row?.reserved_outstanding), 0);
  });

  it("keeps ambiguous requests charged", async () => {
    const reserved = await instances[0].store.reserveQuota({
      idempotencyKey: "ambiguous-request-key",
      pipeline: "on_demand",
      endpoint: "/v2/eod/latest",
      count: 1,
      jobId: "job:ambiguous",
    });
    await instances[0].store.finalizeQuota(reserved.id, "ambiguous");
    await assert.rejects(() => instances[0].store.finalizeQuota(reserved.id, "cancelled"), /already finalized/);
    const usage = await instances[0].store.readUsage();
    const row = usage.pipelines.find((item) => item.pipeline === "on_demand");
    assert.equal(Number(row?.ambiguous_count), 1);
    assert.equal(Number(row?.used), 1);
    const status = await admin.query("select status from public.marketstack_quota_reservations where id = $1", [reserved.id]);
    assert.equal(status.rows[0].status, "ambiguous");
  });

  it("keeps failed requests charged", async () => {
    const reserved = await instances[0].store.reserveQuota({
      idempotencyKey: "failed-request-key",
      pipeline: "on_demand",
      endpoint: "/v2/eod/latest",
      count: 1,
      jobId: "job:failed",
    });
    await instances[0].store.finalizeQuota(reserved.id, "failed");
    const usage = await instances[0].store.readUsage();
    const row = usage.pipelines.find((item) => item.pipeline === "on_demand");
    assert.equal(Number(row?.failed_count), 1);
    assert.equal(Number(row?.used), 1);
  });

  it("refunds only an unused cancelled reservation", async () => {
    const reserved = await instances[0].store.reserveQuota({
      idempotencyKey: "cancelled-request-key",
      pipeline: "on_demand",
      endpoint: "/v2/eod/latest",
      count: 1,
      jobId: "job:cancelled",
    });
    await instances[0].store.finalizeQuota(reserved.id, "cancelled");
    assert.equal(await laneUsed("on_demand"), 0);
  });

  it("reconciles a reservation against reliable actual usage", async () => {
    const reserved = await instances[0].store.reserveQuota({
      idempotencyKey: "reconcile-request-key",
      pipeline: "on_demand",
      endpoint: "/v2/eod",
      count: 2,
      jobId: "job:reconcile",
    });
    await instances[0].store.finalizeQuota(reserved.id, "consumed");
    const reconciled = await instances[0].store.reconcileQuota(reserved.id, 1);
    assert.equal(reconciled.status, "reconciled");
    assert.equal(await laneUsed("on_demand"), 1);
  });

  it("keeps monthly periods separate across the UTC boundary", async () => {
    const january = new Date("2026-01-31T23:30:00.000Z");
    const february = new Date("2026-02-01T00:30:00.000Z");
    await instances[0].store.reserveQuota({
      idempotencyKey: "period-january-key",
      pipeline: "on_demand",
      endpoint: "/v2/eod/latest",
      count: 1,
      jobId: "job:period:jan",
      now: january,
    });
    await instances[1].store.reserveQuota({
      idempotencyKey: "period-february-key",
      pipeline: "on_demand",
      endpoint: "/v2/eod/latest",
      count: 1,
      jobId: "job:period:feb",
      now: february,
    });
    assert.equal(await laneUsed("on_demand", january), 1);
    assert.equal(await laneUsed("on_demand", february), 1);
    const januaryUsage = await instances[0].store.readUsage(january);
    const februaryUsage = await instances[0].store.readUsage(february);
    assert.equal(januaryUsage.period_key, "2026-01");
    assert.equal(februaryUsage.period_key, "2026-02");
  });

  it("keeps usage after a simulated serverless restart", async () => {
    await instances[0].store.reserveQuota({
      idempotencyKey: "restart-persist-key",
      pipeline: "on_demand",
      endpoint: "/v2/eod/latest",
      count: 1,
      jobId: "job:restart",
    });
    const restartedClient = await connectClient();
    const restarted = new SharedCoordinationStore(sqlClient(restartedClient));
    assert.equal(Number((await restarted.readUsage()).pipelines.find((item) => item.pipeline === "on_demand")?.used ?? 0), 1);
    await restartedClient.end();
  });

  it("rolls back a reservation when the surrounding transaction rolls back", async () => {
    const client = instances[3].client;
    await client.query("begin");
    await client.query("select public.reserve_marketstack_quota($1, $2, $3, $4, $5, $6::timestamptz)", [
      "rollback-reserve-key",
      "on_demand",
      "/v2/eod/latest",
      1,
      "job:rollback",
      new Date().toISOString(),
    ]);
    await client.query("rollback");
    assert.equal(await reservationCount(), 0);
    assert.equal(await laneUsed("on_demand"), 0);
  });

  it("returns a fresh cache hit without a provider call or cache write", async () => {
    const mocks = providers();
    const shared = stats();
    await loadSharedOnDemandPage({
      ticker: "ZZOD",
      store: instances[0].store,
      providers: mocks,
      stats: shared,
      curated: CURATED,
      waitMs: 4000,
    });
    const before = await admin.query("select cache_generation, updated_at from public.on_demand_cache_state where ticker = 'ZZOD'");
    const hitStore = instances[1].store;
    hitStore.operations.db = 0;
    const calls = mocks.counters.latest + mocks.counters.history;
    const page = await loadSharedOnDemandPage({
      ticker: "ZZOD",
      store: hitStore,
      providers: mocks,
      stats: shared,
      curated: CURATED,
    });
    const afterRow = await admin.query("select cache_generation, updated_at from public.on_demand_cache_state where ticker = 'ZZOD'");
    assert.equal(page.message, "Shared cache hit.");
    assert.equal(page.operations, 1);
    assert.equal(mocks.counters.latest + mocks.counters.history, calls);
    assert.equal(page.marketstackCalls, 0);
    assert.equal(String(afterRow.rows[0].cache_generation), String(before.rows[0].cache_generation));
    assert.equal(new Date(afterRow.rows[0].updated_at).toISOString(), new Date(before.rows[0].updated_at).toISOString());
    measurements.freshCacheHit = {
      operations: page.operations,
      marketstackCalls: 0,
      note: "measured fresh shared cache hit",
    };
  });

  it("retrieves a missing cache entry and records the first on-demand cost", async () => {
    const mocks = providers();
    const shared = stats();
    instances[0].store.operations.db = 0;
    const page = await loadSharedOnDemandPage({
      ticker: "ZZNW",
      store: instances[0].store,
      providers: mocks,
      stats: shared,
      curated: CURATED,
    });
    assert.equal(page.snapshot?.price, 21);
    assert.equal(page.status === "ready" || page.status === "partial", true);
    assert.equal(mocks.counters.latest, 1);
    assert.equal(mocks.counters.history, 1);
    assert.equal(mocks.counters.sec, 1);
    assert.equal(shared.refreshes, 1);
    measurements.firstOnDemand = {
      operations: page.operations,
      marketstackCalls: mocks.counters.latest + mocks.counters.history,
      secCalls: mocks.counters.sec,
      note: "measured first on-demand retrieval",
    };
    const row = await admin.query("select availability_state, refresh_status, cache_generation, fundamentals_expires_at, price_expires_at from public.on_demand_cache_state where ticker = 'ZZNW'");
    assert.equal(row.rows[0].refresh_status, "succeeded");
    assert.ok(Number(row.rows[0].cache_generation) >= 1);
    assert.ok(row.rows[0].fundamentals_expires_at);
    assert.ok(row.rows[0].price_expires_at);
  });

  it("keeps SEC and price freshness separate", async () => {
    const mocks = providers();
    const shared = stats();
    await loadSharedOnDemandPage({
      ticker: "ZZFR",
      store: instances[0].store,
      providers: mocks,
      stats: shared,
      curated: CURATED,
    });
    await admin.query("update public.on_demand_cache_state set fundamentals_expires_at = timezone('utc', now()) - interval '1 hour' where ticker = 'ZZFR'");
    const secOnly = providers({ counters: mocks.counters });
    await loadSharedOnDemandPage({
      ticker: "ZZFR",
      store: instances[1].store,
      providers: secOnly,
      stats: shared,
      curated: CURATED,
    });
    assert.equal(mocks.counters.sec, 2);
    assert.equal(mocks.counters.latest, 1);
    assert.equal(mocks.counters.history, 1);

    await admin.query("update public.on_demand_cache_state set price_expires_at = timezone('utc', now()) - interval '1 hour', history_expires_at = timezone('utc', now()) - interval '1 hour' where ticker = 'ZZFR'");
    const beforeSec = mocks.counters.sec;
    instances[2].store.operations.db = 0;
    const stale = await loadSharedOnDemandPage({
      ticker: "ZZFR",
      store: instances[2].store,
      providers: mocks,
      stats: shared,
      curated: CURATED,
    });
    assert.equal(mocks.counters.latest, 2);
    assert.equal(mocks.counters.sec, beforeSec);
    assert.equal(stale.snapshot?.price, 21);
    measurements.staleCacheHit = {
      operations: stale.operations,
      marketstackCalls: 2,
      secCalls: 0,
      note: "measured stale price refresh with fresh fundamentals",
    };
  });

  it("serves stale cache when refresh fails and does not fabricate a missing price", async () => {
    const mocks = providers();
    const shared = stats();
    await loadSharedOnDemandPage({
      ticker: "ZZFL",
      store: instances[0].store,
      providers: mocks,
      stats: shared,
      curated: CURATED,
    });
    await admin.query("update public.on_demand_cache_state set price_expires_at = timezone('utc', now()) - interval '1 hour' where ticker = 'ZZFL'");
    instances[1].store.operations.db = 0;
    const failed = providers({ fail: true });
    const page = await loadSharedOnDemandPage({
      ticker: "ZZFL",
      store: instances[1].store,
      providers: failed,
      stats: shared,
      curated: CURATED,
    });
    assert.equal(page.stale, true);
    assert.equal(page.snapshot?.price, 21);
    assert.equal(page.status, "stale");
    measurements.failedRefresh = {
      operations: page.operations,
      marketstackCalls: failed.counters.latest + failed.counters.history,
      secCalls: failed.counters.sec,
      note: "measured failed refresh with stale cache",
    };

    const missing = await loadSharedOnDemandPage({
      ticker: "ZZMS",
      store: instances[2].store,
      providers: providers({ fail: true }),
      stats: shared,
      curated: CURATED,
    });
    assert.equal(missing.snapshot, null);
    assert.equal(missing.score, null);
    assert.equal(missing.status, "unavailable");

    const zero = await loadSharedOnDemandPage({
      ticker: "ZZZR",
      store: instances[3].store,
      providers: providers({ price: 0 }),
      stats: shared,
      curated: CURATED,
    });
    assert.equal(zero.snapshot, null);
    assert.equal(zero.status, "unavailable");
  });

  it("records ambiguous provider failure without refunding the reservation", async () => {
    const page = await loadSharedOnDemandPage({
      ticker: "ZZAM",
      store: instances[0].store,
      providers: providers({ timeout: true }),
      stats: stats(),
      curated: CURATED,
    });
    assert.equal(page.snapshot, null);
    const rows = await admin.query("select status, ambiguous_count from public.marketstack_quota_reservations where job_id = 'on_demand:ZZAM:bundle'");
    assert.ok(rows.rows.length >= 1);
    assert.equal(rows.rows.every((row) => row.status === "ambiguous"), true);
    assert.ok((await laneUsed("on_demand")) >= 1);
  });

  it("does not call Marketstack when the on-demand quota is exhausted", async () => {
    await admin.query("update public.marketstack_quota_policy set on_demand_limit = 0 where id = 1");
    const mocks = providers();
    instances[0].store.operations.db = 0;
    const page = await loadSharedOnDemandPage({
      ticker: "ZZQE",
      store: instances[0].store,
      providers: mocks,
      stats: stats(),
      curated: CURATED,
    });
    assert.equal(page.status, "quota-exhausted");
    assert.equal(page.snapshot, null);
    assert.equal(mocks.counters.latest, 0);
    assert.equal(mocks.counters.history, 0);
    measurements.quotaExhausted = {
      operations: page.operations,
      marketstackCalls: 0,
      note: "measured quota exhaustion before any Marketstack call",
    };

    await admin.query("update public.marketstack_quota_policy set on_demand_limit = 20000 where id = 1");
    await loadSharedOnDemandPage({
      ticker: "ZZQC",
      store: instances[1].store,
      providers: providers(),
      stats: stats(),
      curated: CURATED,
    });
    await admin.query("update public.on_demand_cache_state set price_expires_at = timezone('utc', now()) - interval '1 hour' where ticker = 'ZZQC'");
    await admin.query("update public.marketstack_quota_policy set on_demand_limit = 0 where id = 1");
    const blocked = providers();
    const stale = await loadSharedOnDemandPage({
      ticker: "ZZQC",
      store: instances[2].store,
      providers: blocked,
      stats: stats(),
      curated: CURATED,
    });
    assert.equal(stale.snapshot?.price, 21);
    assert.equal(stale.stale, true);
    assert.match(stale.message, /exhausted/);
    assert.equal(blocked.counters.latest, 0);
  });

  it("rejects curated tickers on the shared on-demand path", async () => {
    const mocks = providers();
    const page = await loadSharedOnDemandPage({
      ticker: "AAPL",
      store: instances[0].store,
      providers: mocks,
      stats: stats(),
      curated: CURATED,
    });
    assert.equal(page.status, "unsupported");
    assert.equal(mocks.counters.latest, 0);
  });

  it("deduplicates fifty concurrent requests for one ticker across five instances", async () => {
    const counters = { latest: 0, history: 0, sec: 0 };
    const mocks = providers({ delayMs: 40, counters });
    const shared = stats();
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, index) =>
        loadSharedOnDemandPage({
          ticker: "ZZOD",
          store: instances[index % 5].store,
          providers: mocks,
          stats: shared,
          curated: CURATED,
          waitMs: 15000,
          leaseTtlMs: 20000,
        }),
      ),
    );
    assert.equal(shared.refreshes, 1);
    assert.equal(counters.latest, 1);
    assert.equal(counters.history, 1);
    assert.equal(counters.sec, 1);
    assert.equal(await reservationCount("on_demand:ZZOD:bundle"), 2);
    for (const page of results) {
      assert.ok(page.snapshot, page.message);
      assert.equal(page.snapshot?.price, 21);
    }
    const leases = await admin.query("select count(*)::int as n from public.on_demand_refresh_leases where ticker = 'ZZOD'");
    assert.equal(Number(leases.rows[0].n), 1);
    const active = await admin.query("select count(*)::int as n from public.on_demand_refresh_leases where ticker = 'ZZOD' and status = 'active'");
    assert.equal(Number(active.rows[0].n), 0);
    const waiter = results.find((page) => !page.refreshOwner);
    measurements.duplicateConcurrent = {
      operations: waiter?.operations ?? 0,
      marketstackCalls: 0,
      note: "measured waiter operations for a duplicate concurrent request",
    };
  });

  it("refreshes fifty different tickers without a global lock", async () => {
    const counters = { latest: 0, history: 0, sec: 0 };
    const inflight = { current: 0, max: 0 };
    const mocks = providers({ delayMs: 30, counters, inflight });
    const shared = stats();
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, index) =>
        loadSharedOnDemandPage({
          ticker: `Q${String(index).padStart(2, "0")}`,
          store: instances[index % 5].store,
          providers: mocks,
          stats: shared,
          curated: CURATED,
          waitMs: 15000,
          leaseTtlMs: 20000,
        }),
      ),
    );
    assert.equal(results.every((page) => page.snapshot?.price === 21), true);
    assert.equal(shared.refreshes, 50);
    assert.equal(counters.latest, 50);
    assert.ok(inflight.max > 1, `expected concurrent ticker refreshes, saw ${inflight.max}`);
  });

  it("deduplicates concurrent stale-cache refreshes", async () => {
    const shared = stats();
    await loadSharedOnDemandPage({
      ticker: "ZZST",
      store: instances[0].store,
      providers: providers(),
      stats: shared,
      curated: CURATED,
    });
    await admin.query(`
      update public.on_demand_cache_state
      set price_expires_at = timezone('utc', now()) - interval '1 hour',
          history_expires_at = timezone('utc', now()) - interval '1 hour'
      where ticker = 'ZZST'
    `);
    const counters = { latest: 0, history: 0, sec: 0 };
    const mocks = providers({ delayMs: 30, counters });
    const before = shared.refreshes;
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        loadSharedOnDemandPage({
          ticker: "ZZST",
          store: instances[index % 5].store,
          providers: mocks,
          stats: shared,
          curated: CURATED,
          waitMs: 8000,
        }),
      ),
    );
    assert.equal(shared.refreshes - before, 1);
    assert.equal(counters.latest, 1);
    assert.equal(counters.history, 1);
    assert.equal(counters.sec, 0);
  });

  it("recovers an expired lease and renews an owned lease", async () => {
    const start = new Date();
    const first = await instances[0].store.acquireLease({
      ticker: "ZZLX",
      refreshType: "bundle",
      ownerToken: "owner-token-aaaa",
      jobId: "on_demand:ZZLX:bundle",
      ttlMs: 40,
      now: start,
    });
    assert.equal(first.acquired, true);
    const held = await instances[1].store.acquireLease({
      ticker: "ZZLX",
      refreshType: "bundle",
      ownerToken: "owner-token-bbbb",
      jobId: "on_demand:ZZLX:bundle",
      ttlMs: 40,
      now: start,
    });
    assert.equal(held.acquired, false);

    const renewed = await instances[0].store.renewLease({
      ticker: "ZZLX",
      refreshType: "bundle",
      ownerToken: "owner-token-aaaa",
      fencingToken: Number(first.fencing_token),
      ttlMs: 5000,
      now: start,
    });
    assert.equal(renewed.renewed, true);

    const later = new Date(start.getTime() + 6000);
    const recovered = await instances[2].store.acquireLease({
      ticker: "ZZLX",
      refreshType: "bundle",
      ownerToken: "owner-token-cccc",
      jobId: "on_demand:ZZLX:bundle",
      ttlMs: 5000,
      now: later,
    });
    assert.equal(recovered.acquired, true);
    assert.ok(Number(recovered.fencing_token) > Number(first.fencing_token));
  });

  it("rejects lease ownership violations", async () => {
    const lease = await instances[0].store.acquireLease({
      ticker: "ZZOW",
      refreshType: "price",
      ownerToken: "owner-token-dddd",
      jobId: "on_demand:ZZOW:price",
      ttlMs: 5000,
    });
    await assert.rejects(
      () =>
        instances[1].store.renewLease({
          ticker: "ZZOW",
          refreshType: "price",
          ownerToken: "owner-token-eeee",
          fencingToken: Number(lease.fencing_token),
          ttlMs: 5000,
        }),
      /ownership violation/,
    );
    await assert.rejects(
      () =>
        instances[1].store.releaseLease({
          ticker: "ZZOW",
          refreshType: "price",
          ownerToken: "owner-token-eeee",
          fencingToken: Number(lease.fencing_token),
        }),
      /ownership violation/,
    );
    await assert.rejects(
      () =>
        instances[1].store.commitCache({
          ticker: "ZZOW",
          refreshType: "price",
          ownerToken: "owner-token-eeee",
          fencingToken: Number(lease.fencing_token),
          snapshot: {
            symbol: "ZZOW",
            companyName: "Nope",
            exchange: "TEST",
            price: 9,
            change: 0,
            marketCap: null,
            pe: null,
            annualPe: null,
            revenue: null,
            revenueGrowth: null,
            netMargin: null,
            currentRatio: null,
            debtToEquity: null,
            operatingIncome: null,
            eps: null,
            shareholdersEquity: null,
            volume: null,
            yearLow: null,
            yearHigh: null,
            sector: null,
            industry: null,
            isEtf: false,
            statementDate: null,
            fetchedAt: new Date().toISOString(),
            history: [],
          },
          availability: "ready",
          priceTtlMs: 1000,
          fundamentalsTtlMs: 1000,
          metadata: {},
        }),
      /stale worker rejected/,
    );
  });

  it("rejects a stale worker write after lease expiry", async () => {
    const start = new Date();
    const first = await instances[0].store.acquireLease({
      ticker: "ZZSW",
      refreshType: "bundle",
      ownerToken: "owner-token-ffff",
      jobId: "on_demand:ZZSW:bundle",
      ttlMs: 40,
      now: start,
    });
    const later = new Date(start.getTime() + 80);
    const second = await instances[1].store.acquireLease({
      ticker: "ZZSW",
      refreshType: "bundle",
      ownerToken: "owner-token-gggg",
      jobId: "on_demand:ZZSW:bundle",
      ttlMs: 5000,
      now: later,
    });
    assert.equal(second.acquired, true);
    const snapshot = {
      symbol: "ZZSW",
      companyName: "Fresh",
      exchange: "TEST",
      price: 33,
      change: 0,
      marketCap: null,
      pe: null,
      annualPe: null,
      revenue: null,
      revenueGrowth: null,
      netMargin: null,
      currentRatio: null,
      debtToEquity: null,
      operatingIncome: null,
      eps: null,
      shareholdersEquity: null,
      volume: null,
      yearLow: null,
      yearHigh: null,
      sector: null,
      industry: null,
      isEtf: false,
      statementDate: null,
      fetchedAt: later.toISOString(),
      history: [],
    };
    await instances[1].store.commitCache({
      ticker: "ZZSW",
      refreshType: "bundle",
      ownerToken: "owner-token-gggg",
      fencingToken: Number(second.fencing_token),
      snapshot,
      availability: "ready",
      priceTtlMs: 60_000,
      fundamentalsTtlMs: 60_000,
      metadata: { refreshScope: "bundle" },
      now: later,
    });
    await assert.rejects(
      () =>
        instances[0].store.commitCache({
          ticker: "ZZSW",
          refreshType: "bundle",
          ownerToken: "owner-token-ffff",
          fencingToken: Number(first.fencing_token),
          snapshot: { ...snapshot, price: 11, companyName: "Stale" },
          availability: "ready",
          priceTtlMs: 60_000,
          fundamentalsTtlMs: 60_000,
          metadata: { refreshScope: "bundle" },
          now: later,
        }),
      /stale worker rejected/,
    );
    const cached = await instances[2].store.readCache("ZZSW");
    assert.equal(cached?.snapshot?.price, 33);
    assert.equal(cached?.snapshot?.companyName, "Fresh");
  });

  it("recovers after a worker crash leaves an expired lease", async () => {
    const start = new Date(Date.now() - 1000);
    await instances[0].store.acquireLease({
      ticker: "ZZCR",
      refreshType: "bundle",
      ownerToken: "owner-token-hhhh",
      jobId: "on_demand:ZZCR:bundle",
      ttlMs: 40,
      now: start,
    });
    const mocks = providers();
    const shared = stats();
    const page = await loadSharedOnDemandPage({
      ticker: "ZZCR",
      store: instances[4].store,
      providers: mocks,
      stats: shared,
      curated: CURATED,
      waitMs: 4000,
    });
    assert.equal(page.snapshot?.price, 21);
    assert.equal(shared.refreshes, 1);
    assert.equal(mocks.counters.latest, 1);
  });

  it("keeps SEC and price leases from overlapping a bundle lease", async () => {
    const bundle = await instances[0].store.acquireLease({
      ticker: "ZZBD",
      refreshType: "bundle",
      ownerToken: "owner-token-iiii",
      jobId: "on_demand:ZZBD:bundle",
      ttlMs: 5000,
    });
    assert.equal(bundle.acquired, true);
    const price = await instances[1].store.acquireLease({
      ticker: "ZZBD",
      refreshType: "price",
      ownerToken: "owner-token-jjjj",
      jobId: "on_demand:ZZBD:price",
      ttlMs: 5000,
    });
    assert.equal(price.acquired, false);
    const other = await instances[2].store.acquireLease({
      ticker: "ZZBE",
      refreshType: "price",
      ownerToken: "owner-token-kkkk",
      jobId: "on_demand:ZZBE:price",
      ttlMs: 5000,
    });
    assert.equal(other.acquired, true);
  });

  it("rejects unauthorized function calls and invalid state transitions", async () => {
    await admin.query("set role x527_denied");
    await assert.rejects(
      () => admin.query("select public.reserve_marketstack_quota($1, $2, $3, $4, $5, now())", ["denied-reserve-key", "on_demand", "/v2/eod/latest", 1, "job:denied"]),
      /permission denied/,
    );
    await assert.rejects(() => admin.query("select public.read_on_demand_cache('ZZOD')"), /permission denied/);
    await assert.rejects(
      () => admin.query("select public.acquire_on_demand_lease('ZZOD', 'bundle', 'owner-token-zzzz', 'on_demand:ZZOD:bundle', 1000, now())"),
      /permission denied/,
    );
    await assert.rejects(() => admin.query("select * from public.marketstack_quota_reservations"), /permission denied/);
    await admin.query("reset role");

    await admin.query("set role anon");
    await assert.rejects(
      () => admin.query("select public.reserve_marketstack_quota($1, $2, $3, $4, $5, now())", ["anon-reserve-key", "on_demand", "/v2/eod/latest", 1, "job:anon"]),
      /permission denied/,
    );
    await admin.query("reset role");

    await admin.query("set role authenticated");
    await assert.rejects(() => admin.query("select public.release_on_demand_lease('ZZOD', 'bundle', 'owner-token-zzzz', 1)"), /permission denied/);
    await admin.query("reset role");

    await admin.query("set role sec_ticker_ingest");
    await assert.rejects(
      () => admin.query("select public.reserve_marketstack_quota($1, $2, $3, $4, $5, now())", ["ingest-reserve-key", "curated", "/v2/eod/latest", 1, "job:ingest"]),
      /permission denied/,
    );
    await admin.query("reset role");

    await assert.rejects(
      () =>
        instances[0].store.reserveQuota({
          idempotencyKey: "short",
          pipeline: "on_demand",
          endpoint: "/v2/eod/latest",
          count: 1,
          jobId: "job:invalid",
        }),
      /invalid idempotency key/,
    );
    await assert.rejects(
      () =>
        instances[0].store.reserveQuota({
          idempotencyKey: "invalid-job-key",
          pipeline: "on_demand",
          endpoint: "/v2/eod/latest",
          count: 1,
          jobId: "bad job id",
        }),
      /invalid job identifier/,
    );
    await assert.rejects(() => instances[0].store.readCache("bad ticker"), /invalid ticker/);
    await assert.rejects(
      () =>
        instances[0].store.acquireLease({
          ticker: "ZZOD",
          refreshType: "bundle",
          ownerToken: "bad",
          jobId: "on_demand:ZZOD:bundle",
          ttlMs: 1000,
        }),
      /invalid owner token/,
    );
    await assert.rejects(() => instances[0].store.finalizeQuota("00000000-0000-0000-0000-000000000001", "consumed"), /reservation not found/);

    const lease = await instances[0].store.acquireLease({
      ticker: "ZZIV",
      refreshType: "bundle",
      ownerToken: "owner-token-llll",
      jobId: "on_demand:ZZIV:bundle",
      ttlMs: 5000,
    });
    await assert.rejects(
      () =>
        instances[0].store.commitCache({
          ticker: "ZZIV",
          refreshType: "bundle",
          ownerToken: "owner-token-llll",
          fencingToken: Number(lease.fencing_token),
          snapshot: {
            symbol: "ZZIV",
            companyName: "Zero",
            exchange: "TEST",
            price: 0,
            change: 0,
            marketCap: null,
            pe: null,
            annualPe: null,
            revenue: null,
            revenueGrowth: null,
            netMargin: null,
            currentRatio: null,
            debtToEquity: null,
            operatingIncome: null,
            eps: null,
            shareholdersEquity: null,
            volume: null,
            yearLow: null,
            yearHigh: null,
            sector: null,
            industry: null,
            isEtf: false,
            statementDate: null,
            fetchedAt: new Date().toISOString(),
            history: [],
          },
          availability: "ready",
          priceTtlMs: 1000,
          fundamentalsTtlMs: 1000,
          metadata: {},
        }),
      /missing price rejected/,
    );
  });

  it("preserves curated universe and disabled production batch controls", () => {
    const universe = loadCuratedUniverse();
    assert.equal(universe.length, 518);
    assert.equal(new Set(universe).size, 518);
    assert.equal(SEC_BATCH_PRODUCTION_ENABLED, false);
    assert.equal(productionBatchExecutionAllowed(), false);
    const migration = readFileSync(MIGRATION, "utf8");
    assert.match(migration, /search_path = ''/);
    assert.doesNotMatch(migration, /grant execute[\s\S]*to (anon|authenticated)/i);
    assert.doesNotMatch(migration, /sec_ticker_ingest/);
    const page = readFileSync(path.join(process.cwd(), "src/lib/on-demand-page.ts"), "utf8");
    assert.match(page, /loadSharedOnDemandPage/);
    assert.doesNotMatch(page, /getRuntimeMarketstackLedger/);
    assert.doesNotMatch(page, /IsolatedMarketStore/);
  });
});
