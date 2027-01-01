import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const INSTALL = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "market-data-scoring-read-role-proposal.sql"), "utf8");
const VERIFY = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "market-data-scoring-read-role-verify.sql"), "utf8");
const ROLLBACK = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "market-data-scoring-read-role-rollback.sql"), "utf8");
const ACTIVATION = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "market-data-scoring-read-credential-activation.md"), "utf8");
const RUNNER = readFileSync(path.join(process.cwd(), "scripts", "run-market-data-scoring-read-verification.ts"), "utf8");
const OWNER = readFileSync(path.join(process.cwd(), "scripts", "owner-market-data-scoring-read-verification.ps1"), "utf8");

const BOOTSTRAP = `
  create role anon nologin noinherit;
  create role authenticated nologin noinherit;
  create role service_role nologin noinherit bypassrls;
  create role canonical_scoring_read nologin noinherit;
  create role sec_ticker_ingest nologin noinherit;
  grant usage on schema public to anon, authenticated, service_role, canonical_scoring_read, sec_ticker_ingest;
  create table public.latest_prices (
    ticker text primary key,
    trading_date date not null,
    close numeric not null check (close > 0),
    currency text,
    exchange text,
    retrieved_at timestamptz not null,
    validation_status text not null
  );
  create table public.normalized_price_bars (
    ticker text not null,
    trading_date date not null,
    high numeric,
    low numeric,
    close numeric check (close > 0),
    normalization_version text not null,
    validation_status text not null,
    primary key (ticker, trading_date, normalization_version)
  );
  create table public.corporate_actions (
    ticker text not null,
    action_date date not null,
    factor numeric,
    source text not null,
    retrieved_at timestamptz not null,
    primary key (ticker, action_date, source)
  );
  create table public.normalization_decisions (
    id bigint generated always as identity primary key,
    ticker text not null,
    published_date date not null,
    action text not null,
    normalization_version text not null
  );
  create table public.raw_price_bars (ticker text primary key);
  create table public.sec_statement_facts (ticker text primary key);
  create table public.sec_companyfacts_raw (issuer_cik text primary key);
  create table public.sec_canonical_derived_metrics (ticker text primary key);
  create table public.sec_canonical_snapshot_integrity (ticker text primary key);
  create table public.ingestion_runs (id integer primary key);
  alter table public.latest_prices enable row level security;
  alter table public.normalized_price_bars enable row level security;
  alter table public.corporate_actions enable row level security;
  alter table public.normalization_decisions enable row level security;
  grant select, insert, update on public.latest_prices, public.normalized_price_bars, public.corporate_actions, public.normalization_decisions to service_role;
  grant select on public.latest_prices, public.normalized_price_bars to authenticated;
  insert into public.latest_prices (ticker, trading_date, close, currency, exchange, retrieved_at, validation_status)
    values ('ORCL', '2026-12-31', 118.06, 'USD', 'XNYS', '2026-12-31T21:00:00.000Z', 'valid');
  insert into public.normalized_price_bars (ticker, trading_date, high, low, close, normalization_version, validation_status)
    values ('ORCL', '2026-12-31', 119.00, 117.00, 118.06, '1', 'valid');
  insert into public.corporate_actions (ticker, action_date, factor, source, retrieved_at)
    values ('ORCL', '2026-12-01', 1.0, 'marketstack', '2026-12-31T21:00:00.000Z');
  insert into public.normalization_decisions (ticker, published_date, action, normalization_version)
    values ('ORCL', '2026-12-01', 'already-reflected', '1');
`;

async function as(db: PGlite, role: string, sql: string, params: unknown[] = []) {
  await db.exec("begin");
  try {
    await db.exec(`set local role ${role}`);
    const result = await db.query(sql, params);
    await db.exec("commit");
    return result;
  } catch (error) {
    await db.exec("rollback");
    throw error;
  }
}

async function rejects(promise: Promise<unknown>, pattern: RegExp) {
  await assert.rejects(promise, (error: unknown) => {
    assert.match(error instanceof Error ? error.message : String(error), pattern);
    return true;
  });
}

describe("market_data_scoring_read role installation proposal", { concurrency: false }, () => {
  let db: PGlite;

  before(async () => {
    db = new PGlite();
    await db.exec(BOOTSTRAP);
  });

  it("keeps the proposal unapplied, password-free, and limited to the four market tables", () => {
    assert.match(INSTALL, /nologin/);
    assert.match(INSTALL, /grant select on table public\.latest_prices to market_data_scoring_read/);
    assert.match(INSTALL, /grant select on table public\.normalized_price_bars to market_data_scoring_read/);
    assert.match(INSTALL, /grant select on table public\.corporate_actions to market_data_scoring_read/);
    assert.match(INSTALL, /grant select on table public\.normalization_decisions to market_data_scoring_read/);
    assert.doesNotMatch(INSTALL, /password\s+'/i);
    assert.doesNotMatch(INSTALL, /alter role[\s\S]*password/i);
    assert.doesNotMatch(INSTALL, /market_data_scoring_read login/);
    assert.doesNotMatch(INSTALL, /grant market_data_scoring_read to/);
    assert.doesNotMatch(INSTALL, /grant select on table public\.latest_prices to canonical_scoring_read/);
    assert.match(VERIFY, /LOGIN is expected to remain disabled/);
    assert.doesNotMatch(VERIFY, /^\s*(insert|update|delete|alter|drop|grant|revoke|create)\b/im);
    assert.match(ROLLBACK, /drop role market_data_scoring_read/);
    assert.match(ACTIVATION, /\\password market_data_scoring_read/);
    assert.doesNotMatch(ACTIVATION, /alter role market_data_scoring_read password/i);
    assert.match(RUNNER, /rejectUnauthorized: true/);
    assert.match(RUNNER, /statement_timeout: TIMEOUT_MS/);
    assert.match(RUNNER, /transaction read only/);
    assert.doesNotMatch(RUNNER, /SUPABASE_SERVICE_ROLE_KEY|canonical_scoring_read\.egmjrygfanjnsfldzmsy/);
    assert.match(OWNER, /Read-Host 'Enter the existing market_data_scoring_read password' -AsSecureString/);
    assert.doesNotMatch(OWNER, /PGPASSWORD\s*=/);
  });

  it("installs the NOLOGIN role, exact grants, and role-scoped SELECT policies", async () => {
    await db.exec(INSTALL);
    const verification = await db.query<{ verification: string }>(VERIFY);
    const report = JSON.parse(verification.rows[0]?.verification ?? "{}") as {
      role: {
        rolcanlogin: boolean;
        rolinherit: boolean;
        rolsuper: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolbypassrls: boolean;
        rolreplication: boolean;
        default_transaction_read_only: string;
        statement_timeout: string;
      };
      memberships: unknown[];
      table_grants: Array<{ table_name: string; privilege_type: string }>;
      required_select: Record<string, boolean>;
      forbidden_table_writes: Record<string, boolean>;
      unrelated_select: Record<string, boolean | null>;
      canonical_scoring_read_market_select: Record<string, boolean>;
      tables: Array<{ table_name: string; rls_enabled: boolean; rls_forced: boolean }>;
      policies: Array<{ table_name: string; policy_name: string; command: string; roles: string[]; using: string }>;
    };

    assert.equal(report.role.rolcanlogin, false);
    assert.equal(report.role.rolinherit, false);
    assert.equal(report.role.rolsuper, false);
    assert.equal(report.role.rolcreatedb, false);
    assert.equal(report.role.rolcreaterole, false);
    assert.equal(report.role.rolbypassrls, false);
    assert.equal(report.role.rolreplication, false);
    assert.equal(report.role.default_transaction_read_only, "on");
    assert.equal(report.role.statement_timeout, "5s");
    assert.deepEqual(report.memberships, []);
    assert.deepEqual(
      report.table_grants.map((row) => `${row.table_name}:${row.privilege_type}`).sort(),
      [
        "corporate_actions:SELECT",
        "latest_prices:SELECT",
        "normalization_decisions:SELECT",
        "normalized_price_bars:SELECT",
      ],
    );
    assert.equal(report.required_select.latest_prices, true);
    assert.equal(report.forbidden_table_writes.latest_prices_insert, false);
    assert.equal(report.unrelated_select.raw_price_bars, false);
    assert.equal(report.unrelated_select.sec_companyfacts_raw, false);
    assert.equal(report.canonical_scoring_read_market_select.latest_prices, false);
    assert.equal(report.tables.every((row) => row.rls_enabled && !row.rls_forced), true);
    assert.deepEqual(
      report.policies.map((row) => `${row.table_name}:${row.policy_name}:${row.command}:${row.roles.join(",")}:${row.using}`).sort(),
      [
        "corporate_actions:market_data_scoring_read_corporate_actions_select:r:market_data_scoring_read:true",
        "latest_prices:market_data_scoring_read_latest_prices_select:r:market_data_scoring_read:true",
        "normalization_decisions:market_data_scoring_read_normalization_decisions_select:r:market_data_scoring_read:true",
        "normalized_price_bars:market_data_scoring_read_normalized_price_bars_select:r:market_data_scoring_read:true",
      ],
    );

    const latest = await as(db, "market_data_scoring_read", "select close from public.latest_prices where ticker = $1 and validation_status = 'valid'", ["ORCL"]);
    const bars = await as(db, "market_data_scoring_read", "select trading_date, high, low, close from public.normalized_price_bars where ticker = $1 and validation_status = 'valid' and normalization_version = '1'", ["ORCL"]);
    assert.equal(latest.rows.length, 1);
    assert.equal(bars.rows.length, 1);
    await rejects(as(db, "market_data_scoring_read", "insert into public.latest_prices (ticker, trading_date, close, retrieved_at, validation_status) values ('X', '2026-12-31', 1, now(), 'valid')"), /permission denied|read-only|cannot execute INSERT/i);
    await rejects(as(db, "market_data_scoring_read", "select ticker from public.raw_price_bars"), /permission denied/);
    await rejects(as(db, "canonical_scoring_read", "select close from public.latest_prices"), /permission denied/);
  });

  it("can be rerun, rolled back, and refuses a broadened canonical_scoring_read", async () => {
    await db.exec(INSTALL);
    const grants = await db.query<{ count: string }>(
      "select count(*)::text as count from information_schema.role_table_grants where grantee = 'market_data_scoring_read'",
    );
    assert.equal(grants.rows[0]?.count, "4");
    await db.exec(ROLLBACK);
    const role = await db.query<{ count: string }>("select count(*)::text as count from pg_roles where rolname = 'market_data_scoring_read'");
    assert.equal(role.rows[0]?.count, "0");
    await db.exec(ROLLBACK);

    const isolated = new PGlite();
    await isolated.exec(BOOTSTRAP);
    await isolated.exec("grant select on public.latest_prices to canonical_scoring_read");
    await rejects(isolated.exec(INSTALL), /canonical_scoring_read already has market-table SELECT/);
    await isolated.exec("rollback");
    const created = await isolated.query<{ count: string }>("select count(*)::text as count from pg_roles where rolname = 'market_data_scoring_read'");
    assert.equal(created.rows[0]?.count, "0");
    await isolated.close();
  });
});
