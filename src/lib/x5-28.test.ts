import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import pg from "pg";
import { auditFmpDependencies, productionRuntimeImportsFmpNetwork } from "./fmp-dependency-audit";
import {
  DEFAULT_QUOTA_PERIOD_CONFIG,
  loadQuotaPeriodConfig,
  reconcileQuotaReport,
  resolveQuotaPeriod,
  sameQuotaPeriodConfig,
} from "./marketstack-billing-period";
import { MARKETSTACK_QUOTA_POLICY } from "./marketstack-quota";
import { SEC_BATCH_PRODUCTION_ENABLED, productionBatchExecutionAllowed } from "./sec-batch-authorization";
import { loadCuratedUniverse } from "./universe-population";
import { selectStockSnapshot } from "./stock-snapshot-select";
import { marketstackAccountedCount } from "./marketstack-accounted";

const EVIDENCE = "F:\\sec-fact-archive-bench\\stage-x5-28-production-readiness-fmp-cancellation";
const X527 = path.join(process.cwd(), "supabase", "migrations", "20261219200000_x527_distributed_coordination.sql");
const X528 = path.join(process.cwd(), "supabase", "migrations", "20261219210000_x528_billing_period.sql");

const PRIOR_SCHEMA = `
create table if not exists public.sec_statement_facts (
  ticker text not null,
  concept text not null,
  period_end date not null,
  value numeric,
  unit text,
  form text,
  accession text,
  filed date,
  method text not null,
  retrieved_at timestamptz not null,
  validation_status text not null,
  limitation text,
  primary key (ticker, concept, period_end, method)
);
create table if not exists public.latest_prices (
  ticker text primary key,
  trading_date date not null,
  close numeric not null check (close > 0),
  currency text,
  exchange text,
  retrieved_at timestamptz not null,
  validation_status text not null
);
`;

let db: PGlite;
let server: PGLiteSocketServer;
let port = 0;
let admin: pg.Client;
const clients: pg.Client[] = [];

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

async function applyPackage(client: pg.Client) {
  await client.query(readFileSync(X527, "utf8"));
  await client.query(readFileSync(X528, "utf8"));
}

async function jsonResult(client: pg.Client, sql: string, params: unknown[] = []) {
  const result = await client.query(sql, params);
  const value = result.rows[0]?.result ?? result.rows[0]?.configure_marketstack_quota_period ?? Object.values(result.rows[0] ?? {})[0];
  if (typeof value === "string") return JSON.parse(value);
  return value;
}

describe("X5.28 production migration readiness", { concurrency: false }, () => {
  before(async () => {
    db = new PGlite();
    port = await freePort();
    server = new PGLiteSocketServer({ db, port, host: "127.0.0.1", maxConnections: 12 });
    await server.start();
    admin = await connectClient();
    await admin.query(`
      do $$ begin
        if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
        if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
        if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
        if not exists (select 1 from pg_roles where rolname = 'sec_ticker_ingest') then create role sec_ticker_ingest nologin; end if;
        if not exists (select 1 from pg_roles where rolname = 'x528_denied') then create role x528_denied nologin; end if;
      end $$;
    `);
    await admin.query(PRIOR_SCHEMA);
    await admin.query(
      `insert into public.sec_statement_facts (
         ticker, concept, period_end, value, unit, form, accession, filed, method, retrieved_at, validation_status, limitation
       ) values ('IBM', 'metric:net_margin', '2025-12-31', 0.15, 'ratio', '10-K', '0001', '2026-02-01', 'annual_fact', now(), 'valid', null)`,
    );
    await admin.query(
      `insert into public.latest_prices (ticker, trading_date, close, currency, exchange, retrieved_at, validation_status)
       values ('IBM', '2026-12-01', 100, 'USD', 'XNYS', now(), 'valid')`,
    );
    await applyPackage(admin);
    for (let index = 0; index < 6; index += 1) clients.push(await connectClient());
  });

  after(async () => {
    for (const client of clients) await client.end();
    await admin?.end();
    await server?.stop();
    await db?.close();
  });

  it("migrates a representative pre-X5.27 schema and preserves existing rows", async () => {
    const facts = await admin.query("select ticker, concept, value::float8 as value from public.sec_statement_facts where ticker = 'IBM'");
    assert.equal(facts.rows.length, 1);
    assert.equal(facts.rows[0].concept, "metric:net_margin");
    assert.equal(Number(facts.rows[0].value), 0.15);
    const prices = await admin.query("select close::float8 as close from public.latest_prices where ticker = 'IBM'");
    assert.equal(Number(prices.rows[0].close), 100);
    const tables = await admin.query(`
      select tablename from pg_tables
      where schemaname = 'public'
        and tablename in (
          'marketstack_quota_policy',
          'marketstack_quota_period_usage',
          'marketstack_quota_reservations',
          'on_demand_cache_state',
          'on_demand_refresh_leases',
          'marketstack_quota_accounting_config',
          'marketstack_quota_periods',
          'marketstack_quota_period_transitions',
          'x528_migration_ledger'
        )
      order by tablename
    `);
    assert.equal(tables.rows.length, 9);
    const policy = await admin.query(
      "select monthly_limit, curated_limit, on_demand_limit, reserved_limit, safety_margin from public.marketstack_quota_policy where id = 1",
    );
    assert.equal(Number(policy.rows[0].monthly_limit), 100000);
    assert.equal(Number(policy.rows[0].curated_limit), MARKETSTACK_QUOTA_POLICY.curatedMonthly);
    assert.equal(Number(policy.rows[0].on_demand_limit), MARKETSTACK_QUOTA_POLICY.onDemandMonthly);
    assert.equal(Number(policy.rows[0].reserved_limit), MARKETSTACK_QUOTA_POLICY.operationalReserveMonthly);
    assert.equal(Number(policy.rows[0].safety_margin), MARKETSTACK_QUOTA_POLICY.safetyMarginMonthly);
  });

  it("supports fresh installation of the ordered package", async () => {
    const fresh = new PGlite();
    await fresh.exec(`
      do $$ begin
        if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
        if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
        if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
      end $$;
    `);
    await fresh.exec(readFileSync(X527, "utf8"));
    await fresh.exec(readFileSync(X528, "utf8"));
    const tables = await fresh.query<{ tablename: string }>(
      "select tablename from pg_tables where schemaname = 'public' and tablename = 'marketstack_quota_accounting_config'",
    );
    assert.equal(tables.rows.length, 1);
    const mode = await fresh.query<{ mode: string }>("select mode from public.marketstack_quota_accounting_config where id = 1");
    assert.equal(mode.rows[0].mode, "utc_calendar_month");
    await fresh.close();
  });

  it("records migration identity and does not reset data on repeated execution", async () => {
    const reserved = await admin.query(
      "select public.reserve_marketstack_quota($1, $2, $3, $4, $5, $6::timestamptz) as result",
      ["repeat-preserve-key", "on_demand", "/v2/eod/latest", 1, "job:repeat", "2026-12-19T12:00:00Z"],
    );
    const reservation = typeof reserved.rows[0].result === "string" ? JSON.parse(reserved.rows[0].result) : reserved.rows[0].result;
    assert.equal(reservation.period_key, "2026-12");
    await admin.query("select public.finalize_marketstack_quota($1::uuid, $2)", [reservation.id, "consumed"]);
    const before = await admin.query(
      "select confirmed_consumed from public.marketstack_quota_period_usage where period_key = '2026-12' and pipeline = 'on_demand'",
    );
    await applyPackage(admin);
    const afterUsage = await admin.query(
      "select confirmed_consumed from public.marketstack_quota_period_usage where period_key = '2026-12' and pipeline = 'on_demand'",
    );
    assert.equal(Number(afterUsage.rows[0].confirmed_consumed), Number(before.rows[0].confirmed_consumed));
    const ledger = await admin.query("select migration_id from public.x528_migration_ledger order by migration_id");
    assert.equal(ledger.rows.length, 2);
    const facts = await admin.query("select count(*)::int as n from public.sec_statement_facts where ticker = 'IBM'");
    assert.equal(Number(facts.rows[0].n), 1);
  });

  it("keeps quota reservations atomic after migration", async () => {
    await admin.query("update public.marketstack_quota_policy set on_demand_limit = 5 where id = 1");
    const attempts = await Promise.allSettled(
      Array.from({ length: 12 }, (_, index) =>
        clients[index % clients.length].query(
          "select public.reserve_marketstack_quota($1, $2, $3, $4, $5, $6::timestamptz) as result",
          [`atomic-${index}-key`, "on_demand", "/v2/eod/latest", 1, `job:atomic:${index}`, "2026-11-15T00:00:00Z"],
        ),
      ),
    );
    const granted = attempts.filter((item) => item.status === "fulfilled").length;
    const rejected = attempts.filter((item) => item.status === "rejected").length;
    assert.equal(granted, 5);
    assert.equal(rejected, 7);
    const used = await admin.query(
      "select reserved_outstanding from public.marketstack_quota_period_usage where period_key = '2026-11' and pipeline = 'on_demand'",
    );
    assert.equal(Number(used.rows[0].reserved_outstanding), 5);
    await admin.query("update public.marketstack_quota_policy set on_demand_limit = 20000 where id = 1");
  });

  it("preserves lease ownership and fencing after migration", async () => {
    const acquired = await admin.query(
      "select public.acquire_on_demand_lease($1, $2, $3, $4, $5, $6::timestamptz) as result",
      ["ZZAA", "bundle", "owner-token-aaaa", "on_demand:ZZAA:bundle", 5000, "2026-12-19T12:00:00Z"],
    );
    const lease = typeof acquired.rows[0].result === "string" ? JSON.parse(acquired.rows[0].result) : acquired.rows[0].result;
    assert.equal(lease.acquired, true);
    const held = await admin.query(
      "select public.acquire_on_demand_lease($1, $2, $3, $4, $5, $6::timestamptz) as result",
      ["ZZAA", "bundle", "owner-token-bbbb", "on_demand:ZZAA:bundle", 5000, "2026-12-19T12:00:00Z"],
    );
    const other = typeof held.rows[0].result === "string" ? JSON.parse(held.rows[0].result) : held.rows[0].result;
    assert.equal(other.acquired, false);
    await assert.rejects(
      () =>
        admin.query(
          "select public.commit_on_demand_cache($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::jsonb, $10::timestamptz)",
          [
            "ZZAA",
            "bundle",
            "owner-token-aaaa",
            Number(lease.fencing_token) + 1,
            JSON.stringify({ price: 12 }),
            "ready",
            1000,
            1000,
            JSON.stringify({ refreshScope: "bundle" }),
            "2026-12-19T12:00:00Z",
          ],
        ),
      /stale worker rejected/,
    );
    const committed = await admin.query(
      "select public.commit_on_demand_cache($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::jsonb, $10::timestamptz) as result",
      [
        "ZZAA",
        "bundle",
        "owner-token-aaaa",
        Number(lease.fencing_token),
        JSON.stringify({ price: 12, symbol: "ZZAA" }),
        "ready",
        1000,
        1000,
        JSON.stringify({ refreshScope: "bundle" }),
        "2026-12-19T12:00:00Z",
      ],
    );
    const commit = typeof committed.rows[0].result === "string" ? JSON.parse(committed.rows[0].result) : committed.rows[0].result;
    assert.equal(commit.committed, true);
    const cache = await admin.query("select public.read_on_demand_cache($1) as result", ["ZZAA"]);
    const row = typeof cache.rows[0].result === "string" ? JSON.parse(cache.rows[0].result) : cache.rows[0].result;
    assert.equal(row.ticker, "ZZAA");
    const missing = await admin.query("select public.read_on_demand_cache($1) as result", ["ZZMISS"]);
    assert.equal(missing.rows[0].result, null);
  });

  it("denies unauthorized database operations after migration", async () => {
    await admin.query("set role x528_denied");
    await assert.rejects(
      () => admin.query("select public.reserve_marketstack_quota($1, $2, $3, $4, $5, now())", ["denied-key-xx", "on_demand", "/v2/eod/latest", 1, "job:denied"]),
      /permission denied/,
    );
    await assert.rejects(() => admin.query("select public.configure_marketstack_quota_period('utc_calendar_month')"), /permission denied/);
    await assert.rejects(() => admin.query("select * from public.marketstack_quota_accounting_config"), /permission denied/);
    await assert.rejects(() => admin.query("select * from public.on_demand_cache_state"), /permission denied/);
    await admin.query("reset role");

    await admin.query("set role anon");
    await assert.rejects(() => admin.query("select public.read_marketstack_quota_period(now())"), /permission denied/);
    await admin.query("reset role");

    await admin.query("set role authenticated");
    await assert.rejects(() => admin.query("select public.read_on_demand_cache('ZZAA')"), /permission denied/);
    await admin.query("reset role");

    await admin.query("set role sec_ticker_ingest");
    await assert.rejects(
      () => admin.query("select public.reserve_marketstack_quota($1, $2, $3, $4, $5, now())", ["ingest-key-xx", "curated", "/v2/eod/latest", 1, "job:ingest"]),
      /permission denied/,
    );
    await admin.query("reset role");

    await admin.query("set role service_role");
    await assert.rejects(() => admin.query("select * from public.marketstack_quota_reservations"), /permission denied/);
    await assert.rejects(() => admin.query("select public.configure_marketstack_quota_period('utc_calendar_month')"), /permission denied/);
    const allowed = await admin.query("select public.read_marketstack_quota_period(now()) as result");
    assert.ok(allowed.rows[0].result);
    await admin.query("reset role");
  });

  it("rolls back an interrupted migration and recovers by reapplying", async () => {
    const isolated = new PGlite();
    await isolated.exec(PRIOR_SCHEMA);
    await isolated.exec(
      `insert into public.latest_prices (ticker, trading_date, close, currency, exchange, retrieved_at, validation_status)
       values ('ORCL', '2026-12-01', 50, 'USD', 'XNYS', now(), 'valid')`,
    );
    await isolated.exec(readFileSync(X527, "utf8"));
    await isolated.exec("begin");
    await isolated.exec(readFileSync(X528, "utf8"));
    const during = await isolated.query<{ n: number }>(
      "select count(*)::int as n from pg_tables where schemaname = 'public' and tablename = 'marketstack_quota_accounting_config'",
    );
    assert.equal(Number(during.rows[0].n), 1);
    await isolated.exec("rollback");
    const rolled = await isolated.query<{ n: number }>(
      "select count(*)::int as n from pg_tables where schemaname = 'public' and tablename = 'marketstack_quota_accounting_config'",
    );
    assert.equal(Number(rolled.rows[0].n), 0);
    const preserved = await isolated.query<{ close: number }>("select close::float8 as close from public.latest_prices where ticker = 'ORCL'");
    assert.equal(Number(preserved.rows[0].close), 50);
    await isolated.exec(readFileSync(X528, "utf8"));
    const recovered = await isolated.query<{ n: number }>(
      "select count(*)::int as n from pg_tables where schemaname = 'public' and tablename = 'marketstack_quota_accounting_config'",
    );
    assert.equal(Number(recovered.rows[0].n), 1);
    await isolated.close();
  });

  it("exposes configurable accounting-period start and end", async () => {
    const period = await jsonResult(admin, "select public.read_marketstack_quota_period($1::timestamptz) as result", [
      "2026-12-19T15:00:00Z",
    ]);
    assert.equal(period.mode, "utc_calendar_month");
    assert.equal(period.period_key, "2026-12");
    assert.equal(new Date(period.starts_at).toISOString(), "2026-12-01T00:00:00.000Z");
    assert.equal(new Date(period.ends_at).toISOString(), "2027-01-01T00:00:00.000Z");

    const configured = await jsonResult(
      admin,
      "select public.configure_marketstack_quota_period($1, $2, $3::timestamptz, $4::timestamptz) as result",
      ["billing_anniversary", 15, null, null],
    );
    assert.equal(configured.status, "configured");
    assert.equal(configured.usage_reset, false);
    const anniversary = await jsonResult(admin, "select public.read_marketstack_quota_period($1::timestamptz) as result", [
      "2026-12-19T15:00:00Z",
    ]);
    assert.equal(anniversary.period_key, "ANN-2026-12-15");
    assert.equal(new Date(anniversary.starts_at).toISOString(), "2026-12-15T00:00:00.000Z");
    assert.equal(new Date(anniversary.ends_at).toISOString(), "2027-01-15T00:00:00.000Z");

    const early = await jsonResult(admin, "select public.read_marketstack_quota_period($1::timestamptz) as result", [
      "2026-12-10T15:00:00Z",
    ]);
    assert.equal(early.period_key, "ANN-2026-11-15");

    await assert.rejects(
      () => admin.query("select public.configure_marketstack_quota_period($1, $2)", ["billing_anniversary", null]),
      /billing anniversary is not configured/,
    );
  });

  it("preserves historical usage across an accounting-period transition", async () => {
    await admin.query("select public.configure_marketstack_quota_period($1)", ["utc_calendar_month"]);
    const reserved = await admin.query(
      "select public.reserve_marketstack_quota($1, $2, $3, $4, $5, $6::timestamptz) as result",
      ["history-keep-key", "curated", "/v2/eod/latest", 2, "job:history", "2026-10-04T00:00:00Z"],
    );
    const reservation = typeof reserved.rows[0].result === "string" ? JSON.parse(reserved.rows[0].result) : reserved.rows[0].result;
    assert.equal(reservation.period_key, "2026-10");
    await admin.query("select public.finalize_marketstack_quota($1::uuid, $2)", [reservation.id, "consumed"]);
    const before = await admin.query(
      "select confirmed_consumed from public.marketstack_quota_period_usage where period_key = '2026-10' and pipeline = 'curated'",
    );
    await admin.query("select public.configure_marketstack_quota_period($1, $2)", ["billing_anniversary", 8]);
    const historical = await jsonResult(admin, "select public.read_marketstack_quota_usage_for_period($1) as result", ["2026-10"]);
    const curated = historical.pipelines.find((item: { pipeline: string }) => item.pipeline === "curated");
    assert.equal(Number(curated.confirmed_consumed), Number(before.rows[0].confirmed_consumed));
    const next = await admin.query(
      "select public.reserve_marketstack_quota($1, $2, $3, $4, $5, $6::timestamptz) as result",
      ["history-next-key", "curated", "/v2/eod/latest", 1, "job:history2", "2026-10-04T00:00:00Z"],
    );
    const moved = typeof next.rows[0].result === "string" ? JSON.parse(next.rows[0].result) : next.rows[0].result;
    assert.equal(moved.period_key, "ANN-2026-09-08");
    const still = await admin.query(
      "select confirmed_consumed from public.marketstack_quota_period_usage where period_key = '2026-10' and pipeline = 'curated'",
    );
    assert.equal(Number(still.rows[0].confirmed_consumed), Number(before.rows[0].confirmed_consumed));
  });

  it("keeps active reservations on their original period during transition", async () => {
    await admin.query("select public.configure_marketstack_quota_period($1)", ["utc_calendar_month"]);
    const reserved = await admin.query(
      "select public.reserve_marketstack_quota($1, $2, $3, $4, $5, $6::timestamptz) as result",
      ["active-keep-key", "reserved", "/v2/eod/latest", 1, "job:active", "2026-09-20T00:00:00Z"],
    );
    const reservation = typeof reserved.rows[0].result === "string" ? JSON.parse(reserved.rows[0].result) : reserved.rows[0].result;
    assert.equal(reservation.period_key, "2026-09");
    assert.equal(reservation.status, "reserved");
    await admin.query("select public.configure_marketstack_quota_period($1, $2)", ["billing_anniversary", 12]);
    const stored = await admin.query(
      "select period_key, status, reserved_count from public.marketstack_quota_reservations where idempotency_key = 'active-keep-key'",
    );
    assert.equal(stored.rows[0].period_key, "2026-09");
    assert.equal(stored.rows[0].status, "reserved");
    await admin.query("select public.finalize_marketstack_quota($1::uuid, $2)", [reservation.id, "consumed"]);
    const original = await admin.query(
      "select reserved_outstanding, confirmed_consumed from public.marketstack_quota_period_usage where period_key = '2026-09' and pipeline = 'reserved'",
    );
    assert.equal(Number(original.rows[0].reserved_outstanding), 0);
    assert.equal(Number(original.rows[0].confirmed_consumed), 1);
    const anniversaryUsage = await admin.query(
      "select coalesce(sum(confirmed_consumed), 0)::int as n from public.marketstack_quota_period_usage where period_key like 'ANN-%' and pipeline = 'reserved'",
    );
    assert.equal(Number(anniversaryUsage.rows[0].n), 0);
  });

  it("does not reset usage when the same accounting configuration is applied again", async () => {
    await admin.query("select public.configure_marketstack_quota_period($1)", ["utc_calendar_month"]);
    const reserved = await admin.query(
      "select public.reserve_marketstack_quota($1, $2, $3, $4, $5, $6::timestamptz) as result",
      ["idempotent-period-key", "on_demand", "/v2/eod/latest", 1, "job:same", "2026-08-02T00:00:00Z"],
    );
    const reservation = typeof reserved.rows[0].result === "string" ? JSON.parse(reserved.rows[0].result) : reserved.rows[0].result;
    await admin.query("select public.finalize_marketstack_quota($1::uuid, $2)", [reservation.id, "failed"]);
    const before = await admin.query(
      "select failed_count from public.marketstack_quota_period_usage where period_key = '2026-08' and pipeline = 'on_demand'",
    );
    const again = await jsonResult(admin, "select public.configure_marketstack_quota_period($1) as result", ["utc_calendar_month"]);
    assert.equal(again.status, "already_configured");
    assert.equal(again.usage_reset, false);
    const afterUsage = await admin.query(
      "select failed_count from public.marketstack_quota_period_usage where period_key = '2026-08' and pipeline = 'on_demand'",
    );
    assert.equal(Number(afterUsage.rows[0].failed_count), Number(before.rows[0].failed_count));
    const duplicate = await admin.query(
      "select public.reserve_marketstack_quota($1, $2, $3, $4, $5, $6::timestamptz) as result",
      ["idempotent-period-key", "on_demand", "/v2/eod/latest", 1, "job:same", "2026-08-02T00:00:00Z"],
    );
    const repeated = typeof duplicate.rows[0].result === "string" ? JSON.parse(duplicate.rows[0].result) : duplicate.rows[0].result;
    assert.equal(repeated.duplicate, true);
    const afterDuplicate = await admin.query(
      "select failed_count from public.marketstack_quota_period_usage where period_key = '2026-08' and pipeline = 'on_demand'",
    );
    assert.equal(Number(afterDuplicate.rows[0].failed_count), Number(before.rows[0].failed_count));
  });

  it("compares internal charged usage with provider-reported usage", async () => {
    await admin.query("select public.configure_marketstack_quota_period($1)", ["utc_calendar_month"]);
    const reserved = await admin.query(
      "select public.reserve_marketstack_quota($1, $2, $3, $4, $5, $6::timestamptz) as result",
      ["reconcile-period-key", "on_demand", "/v2/eod", 1, "job:recon", "2026-07-03T00:00:00Z"],
    );
    const reservation = typeof reserved.rows[0].result === "string" ? JSON.parse(reserved.rows[0].result) : reserved.rows[0].result;
    await admin.query("select public.finalize_marketstack_quota($1::uuid, $2)", [reservation.id, "failed"]);
    const compared = await jsonResult(admin, "select public.reconcile_marketstack_provider_usage($1, $2) as result", ["2026-07", 0]);
    assert.equal(compared.status, "compared");
    assert.equal(Number(compared.internal_failed) >= 1, true);
    assert.equal(compared.failed_requests_remain_charged_internally, true);
    assert.equal(Number(compared.difference), Number(compared.internal_charged) - 0);
    const unavailable = await jsonResult(admin, "select public.reconcile_marketstack_provider_usage($1, $2) as result", ["2026-07", null]);
    assert.equal(unavailable.status, "provider_usage_unavailable");
    const report = reconcileQuotaReport({
      periodKey: "2026-07",
      confirmed: 2,
      failed: 1,
      ambiguous: 1,
      reservedOutstanding: 1,
      providerReported: 2,
    });
    assert.equal(report.internalCharged, 5);
    assert.equal(report.difference, 3);
    assert.equal(report.failedRequestsRemainChargedInternally, true);
  });

  it("validates billing-period configuration without guessing an anniversary", () => {
    const calendar = resolveQuotaPeriod(new Date("2026-12-19T15:00:00Z"), DEFAULT_QUOTA_PERIOD_CONFIG);
    assert.equal(calendar.periodKey, "2026-12");
    assert.equal(calendar.startsAt.toISOString(), "2026-12-01T00:00:00.000Z");
    assert.equal(calendar.endsAt.toISOString(), "2027-01-01T00:00:00.000Z");
    assert.throws(() => resolveQuotaPeriod(new Date("2026-12-19T15:00:00Z"), { mode: "billing_anniversary" }), /billing anniversary is not configured/);
    const anniversary = resolveQuotaPeriod(new Date("2026-12-19T15:00:00Z"), { mode: "billing_anniversary", anniversaryDay: 15 });
    assert.equal(anniversary.periodKey, "ANN-2026-12-15");
    const loaded = loadQuotaPeriodConfig({});
    assert.equal(loaded.mode, "utc_calendar_month");
    assert.throws(() => loadQuotaPeriodConfig({ MARKETSTACK_QUOTA_PERIOD_MODE: "billing_anniversary" }), /billing anniversary is not configured/);
    assert.equal(sameQuotaPeriodConfig(loaded, DEFAULT_QUOTA_PERIOD_CONFIG), true);
    const window = resolveQuotaPeriod(new Date("2026-12-19T00:00:00Z"), {
      mode: "explicit_window",
      startsAt: "2026-12-10T00:00:00Z",
      endsAt: "2027-01-10T00:00:00Z",
    });
    assert.match(window.periodKey, /^EXP-/);
  });

  it("records function ownership and SECURITY DEFINER settings in isolation", async () => {
    const functions = await admin.query(`
      select p.proname, r.rolname as owner, p.prosecdef, p.proconfig
      from pg_proc p
      join pg_roles r on r.oid = p.proowner
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname in (
          'reserve_marketstack_quota',
          'configure_marketstack_quota_period',
          'read_marketstack_quota_period',
          'reconcile_marketstack_provider_usage',
          'x528_period_bounds'
        )
      order by p.proname
    `);
    assert.equal(functions.rows.length, 5);
    for (const row of functions.rows) {
      assert.equal(row.prosecdef, true);
      assert.equal(row.owner, "postgres");
      assert.ok(Array.isArray(row.proconfig) ? row.proconfig.some((item: string) => item.includes("search_path")) : String(row.proconfig).includes("search_path"));
    }
    const migration = readFileSync(X528, "utf8");
    assert.doesNotMatch(migration, /drop table/i);
    assert.doesNotMatch(migration, /truncate /i);
    assert.doesNotMatch(migration, /delete from/i);
    assert.doesNotMatch(migration, /sec_ticker_ingest_identity|upsert_sec_ticker_facts|keep_newer_sec_fact/);
    assert.match(migration, /search_path = ''/);
  });

  it("classifies every FMP reference and finds no active runtime network import", async () => {
    const records = auditFmpDependencies(process.cwd());
    assert.ok(records.length > 10);
    for (const record of records) {
      assert.ok(record.category >= 1 && record.category <= 8, record.file);
      assert.ok(record.categoryName.length > 0);
    }
    const activeRuntime = records.filter((record) => record.category === 1);
    const activeScheduled = records.filter((record) => record.category === 2);
    assert.deepEqual(activeRuntime, []);
    assert.deepEqual(activeScheduled, []);
    assert.deepEqual(productionRuntimeImportsFmpNetwork(process.cwd()), []);
    const selector = readFileSync(path.join(process.cwd(), "src/lib/stock-snapshot-select.ts"), "utf8");
    assert.match(selector, /void loaders\.loadFmp/);
    assert.doesNotMatch(selector, /return loaders\.loadFmp/);
    const snapshot = await selectStockSnapshot("AAPL", {
      source: "fmp",
      loadFmp: async () => {
        throw new Error("FMP fallback must not run");
      },
      loadValidated: async () =>
        ({
          symbol: "AAPL",
          companyName: "Apple",
          exchange: "XNAS",
          price: 10,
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
          fetchedAt: "2026-12-19T00:00:00.000Z",
          history: [],
        }),
    });
    assert.equal(snapshot.price, 10);
    const workflows = [
      ".github/workflows/publish-rankings.yml",
      ".github/workflows/publish-portfolio-history.yml",
      ".github/workflows/ingest-marketstack-latest.yml",
      ".github/workflows/publish-financial-news.yml",
    ];
    for (const file of workflows) {
      const source = readFileSync(path.join(process.cwd(), file), "utf8");
      assert.equal(source.includes("FMP_API_KEY"), false, file);
      assert.equal(source.includes("financialmodelingprep"), false, file);
    }
    mkdirSync(EVIDENCE, { recursive: true });
    writeFileSync(path.join(EVIDENCE, "fmp-audit-scan.json"), JSON.stringify(records, null, 2));
  });

  it("accounts one Marketstack unit per requested symbol", () => {
    assert.equal(marketstackAccountedCount({ symbols: "AAPL" }), 1);
    assert.equal(marketstackAccountedCount({ symbols: "AAPL,MSFT,IBM" }), 3);
    assert.equal(marketstackAccountedCount({ symbols: Array.from({ length: 100 }, (_, index) => `T${index}`).join(",") }), 100);
    assert.equal(marketstackAccountedCount({ limit: 1000 }), 1);
  });

  it("preserves curated universe and disabled production batch controls", () => {
    const universe = loadCuratedUniverse();
    assert.equal(universe.length, 518);
    assert.equal(new Set(universe).size, 518);
    assert.equal(SEC_BATCH_PRODUCTION_ENABLED, false);
    assert.equal(productionBatchExecutionAllowed(), false);
  });
});
