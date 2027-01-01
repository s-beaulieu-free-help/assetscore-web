import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const ORIGINAL_INSTALL = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "market-data-scoring-read-role-proposal.sql"), "utf8");
const INSTALL = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "market-data-scoring-read-role-proposal-r2.sql"), "utf8");
const VERIFY = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "market-data-scoring-read-role-verify-r2.sql"), "utf8");
const ROLLBACK = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "market-data-scoring-read-role-rollback-r2.sql"), "utf8");

const BOOTSTRAP = `
  create role anon nologin noinherit;
  create role authenticated nologin noinherit;
  create role service_role nologin noinherit bypassrls;
  create role canonical_scoring_read nologin noinherit;
  create role sec_ticker_ingest nologin noinherit;
  create role writer nologin noinherit;
  grant usage on schema public to anon, authenticated, service_role, canonical_scoring_read, sec_ticker_ingest, writer;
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
    retrieved_at timestamptz not null default now(),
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
  grant select, insert, update on public.latest_prices, public.normalized_price_bars to writer;
  grant select on public.latest_prices, public.normalized_price_bars to authenticated;
  create policy writer_latest_all on public.latest_prices for all to writer using (true) with check (true);
  create policy writer_bars_all on public.normalized_price_bars for all to writer using (true) with check (true);
  create or replace function public.keep_validated_latest_price()
  returns trigger language plpgsql as $$
  begin
    if old.validation_status = 'valid' and old.retrieved_at >= new.retrieved_at then
      return old;
    end if;
    if new.close is null or new.close <= 0 then
      return old;
    end if;
    return new;
  end;
  $$;
  create trigger latest_prices_keep_validated
    before update on public.latest_prices
    for each row execute function public.keep_validated_latest_price();
  create or replace function public.keep_newer_normalized_price()
  returns trigger language plpgsql as $$
  begin
    if new.close is null or new.close <= 0 then
      return old;
    end if;
    if old.validation_status = 'valid' and old.retrieved_at > new.retrieved_at then
      return old;
    end if;
    return new;
  end;
  $$;
  create trigger normalized_price_bars_keep_newer
    before update on public.normalized_price_bars
    for each row execute function public.keep_newer_normalized_price();
  insert into public.latest_prices (ticker, trading_date, close, currency, exchange, retrieved_at, validation_status)
    values ('ORCL', '2026-12-31', 118.06, 'USD', 'XNYS', '2026-12-31T21:00:00.000Z', 'valid');
  insert into public.normalized_price_bars (ticker, trading_date, high, low, close, normalization_version, validation_status, retrieved_at)
    values ('ORCL', '2026-12-31', 119.00, 117.00, 118.06, '1', 'valid', '2026-12-31T21:00:00.000Z');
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

type Verification = {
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
  trigger_functions: Array<{
    name: string;
    security_definer: boolean;
    return_type: string;
    acl: string[] | null;
    public_execute: boolean;
    role_has_function_privilege_execute: boolean;
    explicit_role_execute: boolean;
  }>;
  explicit_function_grants: unknown[];
};

describe("market_data_scoring_read role installation proposal r2", { concurrency: false }, () => {
  let db: PGlite;

  before(async () => {
    db = new PGlite();
    await db.exec(BOOTSTRAP);
  });

  it("keeps revision r2 password-free, PUBLIC-ACL preserving, and limited to the four market tables", () => {
    assert.match(INSTALL, /nologin/);
    assert.match(INSTALL, /grant select on table public\.latest_prices to market_data_scoring_read/);
    assert.match(INSTALL, /grant select on table public\.normalized_price_bars to market_data_scoring_read/);
    assert.match(INSTALL, /grant select on table public\.corporate_actions to market_data_scoring_read/);
    assert.match(INSTALL, /grant select on table public\.normalization_decisions to market_data_scoring_read/);
    assert.doesNotMatch(INSTALL, /password\s+'/i);
    assert.doesNotMatch(INSTALL, /alter role[\s\S]*password/i);
    assert.doesNotMatch(INSTALL, /market_data_scoring_read login/);
    assert.doesNotMatch(INSTALL, /grant market_data_scoring_read to/);
    assert.doesNotMatch(INSTALL, /grant execute on function/i);
    assert.doesNotMatch(INSTALL, /revoke execute on function/i);
    assert.doesNotMatch(INSTALL, /revoke all on function/i);
    assert.doesNotMatch(INSTALL, /grant select on table public\.latest_prices to canonical_scoring_read/);
    assert.match(INSTALL, /explicit function EXECUTE grant/);
    assert.doesNotMatch(INSTALL, /has trigger-function EXECUTE privilege/);
    assert.match(VERIFY, /LOGIN is expected to remain disabled/);
    assert.doesNotMatch(VERIFY, /^\s*(insert|update|delete|alter|drop|grant|revoke|create)\b/im);
    assert.match(ROLLBACK, /drop role market_data_scoring_read/);
    assert.doesNotMatch(ROLLBACK, /revoke execute on function/i);
    assert.match(ORIGINAL_INSTALL, /has_function_privilege\('market_data_scoring_read', p\.oid, 'EXECUTE'\)/);
  });

  it("reproduces the original PUBLIC EXECUTE post-check failure and leaves no role behind", async () => {
    const isolated = new PGlite();
    await isolated.exec(BOOTSTRAP);
    await rejects(isolated.exec(ORIGINAL_INSTALL), /trigger-function EXECUTE privilege/);
    await isolated.exec("rollback");
    const created = await isolated.query<{ count: string }>("select count(*)::text as count from pg_roles where rolname = 'market_data_scoring_read'");
    assert.equal(created.rows[0]?.count, "0");
    const acl = await isolated.query<{ proacl: string[] | null }>(
      "select proacl from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'keep_validated_latest_price'",
    );
    assert.equal(acl.rows[0]?.proacl, null);
    await isolated.close();
  });

  it("treats trigger functions as non-callable and keeps PUBLIC EXECUTE from creating a write path", async () => {
    await rejects(db.query("select public.keep_validated_latest_price()"), /trigger functions can only be called as triggers/);
    await rejects(db.query("select public.keep_newer_normalized_price()"), /trigger functions can only be called as triggers/);
    const privileges = await db.query<{ public_execute: boolean; return_type: string; prosecdef: boolean }>(
      `select
         has_function_privilege('public', p.oid, 'EXECUTE') as public_execute,
         p.prorettype::regtype::text as return_type,
         p.prosecdef
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = 'keep_validated_latest_price'`,
    );
    assert.equal(privileges.rows[0]?.public_execute, true);
    assert.equal(privileges.rows[0]?.return_type, "trigger");
    assert.equal(privileges.rows[0]?.prosecdef, false);
  });

  it("installs the NOLOGIN role without changing PUBLIC function ACLs", async () => {
    await db.exec(INSTALL);
    const verification = await db.query<{ verification: string }>(VERIFY);
    const report = JSON.parse(verification.rows[0]?.verification ?? "{}") as Verification;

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
    assert.equal(report.forbidden_table_writes.latest_prices_update, false);
    assert.equal(report.forbidden_table_writes.latest_prices_trigger, false);
    assert.equal(report.unrelated_select.raw_price_bars, false);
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
    assert.equal(report.trigger_functions.length, 2);
    assert.equal(report.trigger_functions.every((row) => row.return_type === "trigger" && row.acl === null && row.public_execute && row.role_has_function_privilege_execute && !row.explicit_role_execute && !row.security_definer), true);
    assert.deepEqual(report.explicit_function_grants, []);

    const latest = await as(db, "market_data_scoring_read", "select close from public.latest_prices where ticker = $1 and validation_status = 'valid'", ["ORCL"]);
    assert.equal(latest.rows.length, 1);
    await rejects(as(db, "market_data_scoring_read", "select public.keep_validated_latest_price()"), /trigger functions can only be called as triggers/);
    await rejects(as(db, "market_data_scoring_read", "update public.latest_prices set close = 1 where ticker = 'ORCL'"), /permission denied|read-only|cannot execute UPDATE/i);
    await rejects(as(db, "canonical_scoring_read", "select close from public.latest_prices"), /permission denied/);

    await as(db, "writer", "update public.latest_prices set close = 200, retrieved_at = '2026-12-30T21:00:00.000Z' where ticker = 'ORCL'");
    const preserved = await db.query<{ close: string }>("select close::text as close from public.latest_prices where ticker = 'ORCL'");
    assert.equal(preserved.rows[0]?.close, "118.06");
  });

  it("fails closed on an explicit function EXECUTE grant and still rolls back cleanly", async () => {
    await db.exec(INSTALL);
    await db.exec("grant execute on function public.keep_validated_latest_price() to market_data_scoring_read");
    await rejects(db.exec(INSTALL), /explicit function EXECUTE grant/);
    await db.exec("rollback");
    await db.exec("revoke execute on function public.keep_validated_latest_price() from market_data_scoring_read");

    const verification = await db.query<{ verification: string }>(VERIFY);
    const report = JSON.parse(verification.rows[0]?.verification ?? "{}") as Verification;
    assert.deepEqual(report.explicit_function_grants, []);
    assert.equal(report.trigger_functions.every((row) => row.public_execute && !row.explicit_role_execute), true);

    await db.exec(ROLLBACK);
    const role = await db.query<{ count: string }>("select count(*)::text as count from pg_roles where rolname = 'market_data_scoring_read'");
    assert.equal(role.rows[0]?.count, "0");
    const acl = await db.query<{ proacl: string[] | null; public_execute: boolean }>(
      `select p.proacl, has_function_privilege('public', p.oid, 'EXECUTE') as public_execute
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname in ('keep_validated_latest_price', 'keep_newer_normalized_price')`,
    );
    assert.equal(acl.rows.every((row) => row.public_execute), true);
    await db.exec(ROLLBACK);
  });
});
