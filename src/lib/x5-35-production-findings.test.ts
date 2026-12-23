import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { accountDatabase, migration, PREREQUISITES, PRODUCTION_DEFINERS, withStandInPins } from "./x5-35-definer-fixture";

const MANUAL = path.join(process.cwd(), "supabase", "manual");
const EVIDENCE = readFileSync(path.join(MANUAL, "x535_migration_state_evidence.sql"), "utf8");
const ROLES = readFileSync(path.join(MANUAL, "x535_platform_role_review.sql"), "utf8");
const FUNCTIONS = readFileSync(path.join(MANUAL, "x535_function_review.sql"), "utf8");
const METRICS = readFileSync(path.join(MANUAL, "x535_metric_reconciliation.sql"), "utf8");
const DEPENDENCY_REVIEW = readFileSync(path.join(MANUAL, "x535_definer_dependency_review.sql"), "utf8");
const BACKFILL_REPORT = path.join(process.cwd(), "shadow", "sec", "cache", "x535-revenue-backfill-report.json");
const FILES = readdirSync(path.join(process.cwd(), "supabase", "migrations")).filter((file) => file.endsWith(".sql")).sort();
const EARLIER = FILES.filter((file) => file < "20261222190000" && file !== "20261203175900_sec_fact_hosted_reconcile.sql");
const VERIFY = readFileSync(path.join(MANUAL, "x535_sec_statement_facts_lockdown_verify.sql"), "utf8");
const METRIC = "20261222190000_x535_metric_write_authz.sql";
const LOCKDOWN = "20261222193000_x535_sec_statement_facts_write_lockdown.sql";
const X535 = FILES.filter((file) => file >= "20261222190000");

type Row = Record<string, string | null>;

/** Every migration before X5.35 applied in order, without a Supabase migration history, as in production. */
async function production() {
  const db = new PGlite();
  await db.exec(PREREQUISITES);
  for (const file of EARLIER) await db.exec(migration(file));
  return db;
}

async function readOnly(db: PGlite, sql: string) {
  await db.exec("begin transaction read only");
  try {
    return (await db.query<Row>(sql)).rows;
  } finally {
    await db.exec("commit");
  }
}

const pick = (rows: Row[], match: Row) =>
  rows.filter((row) => Object.entries(match).every(([key, value]) => row[key] === value));
const one = (rows: Row[], match: Row) => {
  const found = pick(rows, match);
  assert.equal(found.length, 1, `expected one row for ${JSON.stringify(match)}, found ${found.length}`);
  return found[0];
};

/** Trigger functions and triggers exactly as the production dependency review returned them. */
const PRODUCTION_TRIGGERS = `
  alter table public.portfolios add column if not exists updated_at timestamptz;
  alter table public.profiles add column if not exists updated_at timestamptz;
  alter table public.stock_reviews add column if not exists updated_at timestamptz;
  alter table public.stock_reviews add column if not exists rating integer;
  create function public.normalize_ticker() returns trigger language plpgsql as $$
BEGIN
  NEW.ticker := UPPER(TRIM(NEW.ticker));
  IF NEW.ticker = '' THEN
    RAISE EXCEPTION 'Ticker cannot be empty';
  END IF;
  RETURN NEW;
END;
$$;
  create function public.update_updated_at() returns trigger language plpgsql as $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;
  create function public.reset_review_moderation() returns trigger language plpgsql as $$
BEGIN
  IF NEW.rating IS DISTINCT FROM OLD.rating OR NEW.review_text IS DISTINCT FROM OLD.review_text THEN
    NEW.moderation_status := 'pending';
  END IF;
  RETURN NEW;
END;
$$;
  create trigger normalize_favorite_ticker before insert or update on public.favorite_stocks for each row execute function public.normalize_ticker();
  create trigger normalize_portfolio_ticker before insert or update on public.portfolio_stocks for each row execute function public.normalize_ticker();
  create trigger normalize_review_ticker before insert or update on public.stock_reviews for each row execute function public.normalize_ticker();
  create trigger portfolios_updated_at before update on public.portfolios for each row execute function public.update_updated_at();
  create trigger profiles_updated_at before update on public.profiles for each row execute function public.update_updated_at();
  create trigger reviews_updated_at before update on public.stock_reviews for each row execute function public.update_updated_at();
  create trigger review_edit_requires_moderation before update on public.stock_reviews for each row execute function public.reset_review_moderation();
`;

const U1 = "11111111-1111-4111-8111-111111111111";
const U3 = "33333333-3333-4333-8333-333333333333";

/** Runs sql as role with a JWT subject inside one transaction and returns how often each trigger function ran. */
async function callsDuring(db: PGlite, role: string, sub: string, sql: string, params: unknown[] = []) {
  // PGlite does not flush pending function statistics between transactions, so count from a baseline.
  const counts = async () => (await db.query<{ normalize: number; updated: number; reset: number }>(`
    select coalesce(pg_stat_get_xact_function_calls('public.normalize_ticker'::regproc), 0)::int as normalize,
           coalesce(pg_stat_get_xact_function_calls('public.update_updated_at'::regproc), 0)::int as updated,
           coalesce(pg_stat_get_xact_function_calls('public.reset_review_moderation'::regproc), 0)::int as reset`)).rows[0];
  await db.exec("begin");
  try {
    await db.exec("set local track_functions = 'all'");
    const before = await counts();
    await db.exec(`set local role ${role}`);
    await db.query("select pg_catalog.set_config('request.jwt.claim.sub', $1, true)", [sub]);
    await db.query(sql, params);
    await db.exec("reset role");
    const after = await counts();
    await db.exec("commit");
    return { normalize: after.normalize - before.normalize, updated: after.updated - before.updated, reset: after.reset - before.reset };
  } catch (error) {
    await db.exec("rollback");
    throw error;
  }
}

describe("X5.35 production findings", { concurrency: false }, () => {
  it("migration evidence: matching objects are reported per migration, never as applied", async () => {
    const db = await production();
    const rows = await readOnly(db, EVIDENCE);
    assert.equal(one(rows, { section: "history candidate", subject: "supabase_migrations.schema_migrations" }).status, "MISSING");
    assert.equal(one(rows, { section: "history candidate", subject: "public.x528_migration_ledger" }).status, "INFO");
    assert.deepEqual(pick(rows, { section: "x528 ledger" }).map((row) => row.subject).sort(),
      ["20261219200000_x527_distributed_coordination", "20261219210000_x528_billing_period"]);
    assert.equal(one(rows, { section: "role", subject: "sec_ticker_ingest" }).status, "MATCH");
    for (const version of ["20261219010000", "20261219200000", "20261219210000", "20261220100000"]) {
      const functions = pick(rows, { section: "function", version });
      assert.ok(functions.length > 0);
      assert.deepEqual(functions.filter((row) => row.status !== "MATCH"), [], version);
      assert.equal(one(rows, { section: "summary", version }).status, "MATCH");
    }
    // The restored X5.32 file produces the md5 values production returned.
    assert.equal(pick(rows, { section: "function", version: "20261220100000", status: "MATCH" }).length, 3);
    assert.equal(rows.some((row) => /\bapplied\b/i.test(row.status ?? "")), false);
    for (const row of pick(rows, { section: "summary" })) assert.match(row.detail ?? "", /not proof of how the file was applied/);
  });

  it("migration evidence: a changed body, attribute, or missing object is reported", async () => {
    const db = await production();
    await db.exec(`
      create or replace function public.x527_lane_limit(p_pipeline text) returns integer language sql as 'select 1';
      alter function public.upsert_sec_ticker_facts(text, jsonb) security invoker;
      alter role sec_ticker_ingest inherit;
      drop table public.marketstack_quota_period_transitions cascade;
      drop policy sec_statement_facts_ticker_ingest_select on public.sec_statement_facts;`);
    const rows = await readOnly(db, EVIDENCE);
    assert.equal(one(rows, { section: "function", subject: "public.x527_lane_limit(text)" }).status, "DIFFERS");
    assert.match(one(rows, { section: "function", subject: "public.x527_lane_limit(text)" }).detail ?? "", /, repository db10ba06/);
    assert.equal(one(rows, { section: "function", subject: "public.upsert_sec_ticker_facts(text,jsonb)" }).status, "DIFFERS");
    assert.equal(one(rows, { section: "role", subject: "sec_ticker_ingest" }).status, "DIFFERS");
    assert.equal(one(rows, { section: "table", subject: "public.marketstack_quota_period_transitions" }).status, "MISSING");
    assert.equal(one(rows, { section: "policy" }).status, "MISSING");
    for (const version of ["20261219010000", "20261219200000", "20261219210000"]) {
      assert.equal(one(rows, { section: "summary", version }).status, "DIFFERS");
    }
  });

  it("platform roles with pg_read_all_data: read access is reported, row level security and SET-only membership are distinguished", async () => {
    const db = await production();
    await db.exec(migration(METRIC));
    await db.exec(`
      create role supabase_read_only_user login;
      grant pg_read_all_data to supabase_read_only_user;
      create role supabase_etl_admin login replication bypassrls;
      grant pg_read_all_data to supabase_etl_admin;
      create role x535_set_only login;
      grant pg_read_all_data to x535_set_only with inherit false;
      create role sec_facts_readonly login noinherit nobypassrls connection limit 2;
      grant usage on schema public to sec_facts_readonly;
      grant select on table public.sec_statement_facts to sec_facts_readonly;
      create policy sec_statement_facts_readonly_select on public.sec_statement_facts for select to sec_facts_readonly using (true);`);
    const rows = await readOnly(db, ROLES);
    const privilege = (subject: string, object: string) => one(rows, { section: "privilege", subject, object }).status;

    for (const table of ["public.sec_ticker_ingest_authz", "public.sec_ticker_ingest_keys", "public.sec_ticker_metric_authz", "public.sec_ticker_metric_keys"]) {
      assert.equal(privilege("supabase_read_only_user", table), "NO ROWS", table);
      assert.equal(privilege("supabase_etl_admin", table), "READ", table);
      assert.equal(privilege("x535_set_only", table), "none", table);
    }
    for (const fn of ["public.upsert_sec_ticker_facts(text, jsonb)", "public.upsert_sec_ticker_metrics(text, jsonb)", "public.sec_ticker_ingest_approved_ticker()"]) {
      for (const subject of ["supabase_read_only_user", "supabase_etl_admin", "x535_set_only", "sec_facts_readonly"]) {
        assert.equal(privilege(subject, fn), "none", `${subject} ${fn}`);
      }
    }
    assert.equal(pick(rows, { status: "WRITE" }).length, 0);
    assert.equal(privilege("sec_facts_readonly", "public.sec_statement_facts"), "READ");
    assert.equal(privilege("sec_facts_readonly", "public.sec_ticker_ingest_authz"), "none");
    assert.equal(one(rows, { section: "privilege", subject: "x535_set_only", object: "SET ROLE pg_read_all_data" }).status, "INFO");
    assert.match(one(rows, { section: "membership path", subject: "x535_set_only", object: "pg_read_all_data" }).detail ?? "",
      /not inherited; SET ROLE allowed/);
    assert.match(one(rows, { section: "membership", subject: "supabase_read_only_user", object: "pg_read_all_data" }).detail ?? "",
      /admin f, inherit t, set t/);
    assert.match(one(rows, { section: "attributes", subject: "supabase_etl_admin" }).detail ?? "", /bypassrls t, replication t/);
    assert.equal(one(rows, { section: "summary", subject: "READ findings on authorization tables" }).detail, "4");
  });

  it("additional unexpected roles are listed, and known roles carry their origin", async () => {
    const db = await production();
    await db.exec("create role x535_mystery login; create role sec_facts_readonly login noinherit; create role supabase_read_only_user login");
    const rows = await readOnly(db, ROLES);
    assert.equal(one(rows, { section: "inventory", subject: "x535_mystery" }).status, "UNEXPECTED");
    assert.match(one(rows, { section: "inventory", subject: "sec_facts_readonly" }).detail ?? "", /Stage X4\.1/);
    assert.equal(one(rows, { section: "inventory", subject: "supabase_read_only_user" }).detail, "Supabase platform role");
    assert.equal(one(rows, { section: "inventory", subject: "sec_ticker_ingest" }).status, "INFO");
    assert.equal(one(rows, { section: "summary", subject: "UNEXPECTED roles" }).detail, "1");
    assert.ok(pick(rows, { section: "attributes", subject: "x535_mystery" }).length === 1);
  });

  it("production shape: the X5.35 migrations and the lockdown apply with both platform readers and the five definers, and the verification query reads zero", async () => {
    const db = await production();
    // As in production: only postgres can create in public; the platform roles keep pg_read_all_data.
    await db.exec(`
      revoke create on schema public from anon, authenticated, service_role;
      ${PRODUCTION_DEFINERS}
      create role supabase_read_only_user login bypassrls;
      alter role supabase_read_only_user set default_transaction_read_only = on;
      grant pg_read_all_data, pg_monitor to supabase_read_only_user;
      create role supabase_etl_admin login replication bypassrls;
      grant pg_read_all_data, pg_monitor to supabase_etl_admin;`);
    for (const file of X535) await db.exec(file === LOCKDOWN ? withStandInPins(migration(file)) : migration(file));

    const verify = await readOnly(db, withStandInPins(VERIFY));
    const noGo = verify.filter((row) => row.check_name !== "summary" && row.after_lockdown === "NO-GO");
    assert.deepEqual(noGo, []);
    for (const role of ["supabase_etl_admin", "supabase_read_only_user"]) {
      assert.match(one(verify, { check_name: "platform read", subject: role }).detail ?? "",
        /reads sec_statement_facts and public\.sec_ticker_ingest_authz, public\.sec_ticker_ingest_keys, public\.sec_ticker_metric_authz, public\.sec_ticker_metric_keys\. The authorization configuration is not confidential from it$/);
    }
    for (const fn of ["public.complete_portfolio(uuid)", "public.handle_new_user()", "public.portfolio_history_job_holdings()",
      "public.portfolio_history_job_portfolios()", "public.publish_portfolio_history_snapshot(jsonb, jsonb)", "auth.uid()"]) {
      assert.match(one(verify, { check_name: "reviewed definer", subject: fn }).detail ?? "", /^matches its review/, fn);
    }
    // The X5.32 functions match with the file's own pins; only the two stand-in md5 values were substituted.
    const real = await readOnly(db, VERIFY);
    assert.deepEqual(real.filter((row) => row.after_lockdown === "NO-GO" && row.check_name !== "summary").map((row) => row.subject).sort(),
      ["public.complete_portfolio(uuid)", "public.handle_new_user()"]);
    assert.match(one(real, { check_name: "reviewed definer", subject: "public.portfolio_history_job_holdings()" }).detail ?? "", /^matches its review/);
  });

  it("pinned definers: every body, owner, language, setting, EXECUTE or callee change aborts the lockdown before any revocation", async () => {
    const pinned = async () => {
      const db = await production();
      await db.exec(`revoke create on schema public from anon, authenticated, service_role; ${PRODUCTION_DEFINERS}`);
      for (const file of X535) if (file !== LOCKDOWN) await db.exec(migration(file));
      return db;
    };
    const writable = async (db: PGlite) => (await db.query<{ v: boolean }>(
      "select has_table_privilege('service_role', 'public.sec_statement_facts', 'INSERT') as v")).rows[0].v;

    const clean = await pinned();
    // The file's own pins reject the stand-in bodies: only production's exact text matches.
    await assert.rejects(clean.exec(migration(LOCKDOWN)),
      /precondition failed: reviewed SECURITY DEFINER function public\.complete_portfolio\(uuid\) differs from its review: the body changed$/);
    assert.equal(await writable(clean), true);
    await clean.exec(withStandInPins(migration(LOCKDOWN)));
    await clean.exec(withStandInPins(migration(LOCKDOWN)));
    assert.equal(await writable(clean), false);

    const cases: [string, RegExp][] = [
      [`create or replace function public.portfolio_history_job_holdings() returns table (portfolio_id uuid, ticker text, shares numeric)
          language sql stable security definer set search_path = pg_catalog
          as $$ select s.portfolio_id, s.ticker, s.shares from public.portfolio_stocks as s $$`,
        /portfolio_history_job_holdings\(\) differs from its review: the body changed$/],
      ["alter function public.publish_portfolio_history_snapshot(jsonb, jsonb) set search_path = public",
        /publish_portfolio_history_snapshot\(jsonb,jsonb\) differs from its review: its settings are \{search_path=public\}$/],
      ["alter function public.portfolio_history_job_portfolios() security invoker",
        /portfolio_history_job_portfolios\(\) differs from its review: it is no longer SECURITY DEFINER$/],
      ["alter function public.complete_portfolio(uuid) reset search_path",
        /complete_portfolio\(uuid\) differs from its review: its settings are empty$/],
      ["grant execute on function public.portfolio_history_job_holdings() to authenticated",
        /portfolio_history_job_holdings\(\) differs from its review: EXECUTE is held by (authenticated, service_role|service_role, authenticated)$/],
      ["grant execute on function public.complete_portfolio(uuid) to anon",
        /complete_portfolio\(uuid\) differs from its review: EXECUTE is held by (anon, authenticated|authenticated, anon)$/],
      ["revoke all on function public.handle_new_user() from public",
        /handle_new_user\(\) differs from its review: EXECUTE is held by the owner only$/],
      ["grant execute on function public.portfolio_history_job_portfolios() to service_role with grant option",
        /portfolio_history_job_portfolios\(\) differs from its review: EXECUTE is held with grant option$/],
      ["create role x535_other; alter function public.publish_portfolio_history_snapshot(jsonb, jsonb) owner to x535_other",
        /publish_portfolio_history_snapshot\(jsonb,jsonb\) differs from its review: it is owned by x535_other/],
      [`drop function public.complete_portfolio(uuid);
        create function public.complete_portfolio(p_portfolio_id uuid) returns void language sql security definer set search_path = public as 'select null';
        revoke all on function public.complete_portfolio(uuid) from public;
        grant execute on function public.complete_portfolio(uuid) to authenticated;`,
        /complete_portfolio\(uuid\) differs from its review: the body changed; its language is sql$/],
      [`create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$`,
        /auth\.uid\(\), which complete_portfolio\(uuid\) calls as postgres, differs from its review: the body changed$/],
      ["alter function auth.uid() security definer",
        /auth\.uid\(\), which complete_portfolio\(uuid\) calls as postgres, differs from its review: it is SECURITY DEFINER$/],
      ["alter function auth.uid() set search_path = public",
        /auth\.uid\(\), which complete_portfolio\(uuid\) calls as postgres, differs from its review: its settings are \{search_path=public\}$/],
      // A matching definition is still rejected when an ordinary role can create objects on its search_path.
      ["grant create on schema public to authenticated",
        /post-check failed: SECURITY DEFINER function public\.complete_portfolio\(uuid\) is owned by postgres, is executable by an ordinary role, and resolves names through schema public, where an ordinary role can create objects/],
    ];
    for (const [mutation, abort] of cases) {
      const db = await pinned();
      await db.exec(mutation);
      await assert.rejects(db.exec(withStandInPins(migration(LOCKDOWN))), abort, mutation);
      assert.equal(await writable(db), true, mutation);
    }
  });

  it("five unreviewed definers: definition, callers, unqualified names, shadowing, dynamic SQL and search_path schemas", async () => {
    const db = await accountDatabase({ fix: true });
    await db.exec(`
      alter table public.portfolio_stocks add column if not exists shares numeric;
      create or replace function public.complete_portfolio(p_portfolio uuid) returns boolean language sql security definer set search_path = public
        as $$ select exists (select 1 from portfolios where id = p_portfolio) $$;
      create function public.handle_new_user() returns trigger language plpgsql security definer set search_path = public as $$
      begin
        insert into public.profiles (id) values (new.id);
        return new;
      end $$;
      create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();
      create function public.portfolio_history_job_portfolios() returns table (id uuid) language sql stable security definer set search_path = pg_catalog
        as $$ select portfolios.id from public.portfolios order by portfolios.id $$;
      create function public.portfolio_history_job_holdings() returns table (portfolio_id uuid, ticker text) language sql stable security definer set search_path = pg_catalog
        as $$ select s.portfolio_id, s.ticker from public.portfolio_stocks as s order by 1, 2 $$;
      create function public.publish_portfolio_history_snapshot(p_days jsonb, p_holdings jsonb) returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
      begin
        execute format('select %L::jsonb', p_days);
        return pg_catalog.jsonb_build_object('days', pg_catalog.jsonb_array_length(p_days));
      end $$;
      revoke all on function public.portfolio_history_job_portfolios(), public.portfolio_history_job_holdings(), public.publish_portfolio_history_snapshot(jsonb, jsonb) from public, anon, authenticated;
      grant execute on function public.portfolio_history_job_portfolios(), public.portfolio_history_job_holdings(), public.publish_portfolio_history_snapshot(jsonb, jsonb) to service_role;
      ${PRODUCTION_TRIGGERS}`);
    let rows = await readOnly(db, FUNCTIONS);
    const definition = (subject: string) => one(rows, { subject, check_name: "definition" });

    for (const subject of ["public.complete_portfolio(uuid)", "public.handle_new_user()", "public.portfolio_history_job_holdings()",
      "public.portfolio_history_job_portfolios()", "public.publish_portfolio_history_snapshot(jsonb,jsonb)"]) {
      assert.match(definition(subject).detail ?? "", /^unreviewed SECURITY DEFINER; owner postgres; language (sql|plpgsql); SECURITY DEFINER/, subject);
      assert.match(definition(subject).definition ?? "", /CREATE OR REPLACE FUNCTION/);
    }
    // The fixture bodies are not the X5.32 file, so the repository md5 differs.
    assert.match(definition("public.portfolio_history_job_portfolios()").detail ?? "", /; repository 08f38e27/);
    assert.match(definition("public.complete_portfolio(uuid)").detail ?? "", /no repository definition/);

    assert.equal(one(rows, { subject: "public.complete_portfolio(uuid)", check_name: "relation" }).status, "REVIEW");
    assert.match(one(rows, { subject: "public.complete_portfolio(uuid)", check_name: "relation" }).detail ?? "", /^portfolios is not schema-qualified/);
    assert.equal(pick(rows, { subject: "public.handle_new_user()", check_name: "relation" }).length, 0);
    assert.equal(one(rows, { subject: "public.publish_portfolio_history_snapshot(jsonb,jsonb)", check_name: "dynamic SQL" }).status, "REVIEW");
    assert.equal(one(rows, { subject: "public.portfolio_history_job_holdings()", check_name: "dynamic SQL" }).status, "ok");
    assert.equal(one(rows, { subject: "public.portfolio_history_job_holdings()", check_name: "search path" }).status, "ok");
    // The fixture lets the API roles create in public, so a definer on search_path public must be read.
    assert.equal(one(rows, { subject: "public.handle_new_user()", check_name: "search path" }).status, "REVIEW");
    assert.match(one(rows, { subject: "public.handle_new_user()", check_name: "search path" }).detail ?? "", /^public: CREATE held by .*authenticated/);
    assert.match(one(rows, { subject: "public.handle_new_user()", check_name: "trigger" }).detail ?? "", /^on_auth_user_created on auth\.users: AFTER INSERT FOR EACH ROW; enabled/);
    assert.equal(one(rows, { subject: "public.portfolio_history_job_portfolios()", check_name: "executable" }).detail, "service_role");

    await db.exec("revoke create on schema public from anon, authenticated, service_role");
    rows = await readOnly(db, FUNCTIONS);
    assert.equal(one(rows, { subject: "public.handle_new_user()", check_name: "search path" }).status, "ok");

    // As on Supabase, where postgres owns these functions and is the only other role with CREATE on public.
    await db.exec(`
      create role x535_project_owner;
      grant create, usage on schema public to x535_project_owner;
      grant insert on public.profiles to x535_project_owner;
      alter function public.handle_new_user() owner to x535_project_owner;`);
    rows = await readOnly(db, FUNCTIONS);
    assert.equal(one(rows, { subject: "public.handle_new_user()", check_name: "search path" }).status, "ok");
    assert.equal(one(rows, { subject: "public.complete_portfolio(uuid)", check_name: "search path" }).status, "REVIEW");
    assert.match(one(rows, { subject: "public.complete_portfolio(uuid)", check_name: "search path" }).detail ?? "", /^public: CREATE held by x535_project_owner$/);
    await db.exec("alter function public.handle_new_user() owner to postgres; drop owned by x535_project_owner; drop role x535_project_owner");

    await db.exec("create function public.upper(text) returns text language sql as 'select pg_catalog.upper($1)'");
    rows = await readOnly(db, FUNCTIONS);
    assert.equal(one(rows, { subject: "public.normalize_ticker()", check_name: "call", detail: "upper: pg_catalog, public" }).status, "SHADOWED");
    const summary = one(rows, { subject: "summary" });
    assert.equal(summary.detail, String(rows.filter((row) => ["REVIEW", "SHADOWED", "MISSING"].includes(row.status ?? "")).length));
  });

  it("each dependency REVIEW finding: built-ins only, and the triggers either cannot fire or behave the same under search_path ''", async () => {
    const db = await accountDatabase({ fix: true });
    await db.exec(`${PRODUCTION_TRIGGERS}
      revoke create on schema public from anon, authenticated, service_role;`);

    const functions = await readOnly(db, FUNCTIONS);
    for (const subject of ["auth.uid()", "public.normalize_ticker()", "public.update_updated_at()", "public.reset_review_moderation()"]) {
      const findings = functions.filter((row) => row.subject === subject && row.check_name !== "definition" && row.check_name !== "executable" && row.check_name !== "trigger");
      assert.deepEqual(findings.filter((row) => row.status !== "ok"), [], subject);
      assert.match(one(functions, { subject, check_name: "definition" }).detail ?? "", /SECURITY INVOKER; (STABLE|VOLATILE); search_path not set/, subject);
    }
    assert.deepEqual(pick(functions, { subject: "public.normalize_ticker()", check_name: "call" }).map((row) => row.detail), ["upper: pg_catalog"]);
    assert.deepEqual(pick(functions, { subject: "public.update_updated_at()", check_name: "call" }).map((row) => row.detail), ["now: pg_catalog"]);
    assert.deepEqual(pick(functions, { subject: "public.reset_review_moderation()", check_name: "call" }), []);
    assert.deepEqual(pick(functions, { subject: "auth.uid()", check_name: "call" }).map((row) => row.detail), ["current_setting: pg_catalog"]);
    assert.match(one(functions, { subject: "public.review_rejection_reason(text)", check_name: "definition" }).detail ?? "", /\(repository\)/);

    // The eight production REVIEW findings are now pinned to the bodies production returned.
    const dependencies = await readOnly(db, DEPENDENCY_REVIEW);
    assert.deepEqual(dependencies.filter((row) => row.status === "REVIEW"), []);
    assert.deepEqual(dependencies.filter((row) => row.status === "ok: reviewed production version, built-ins only").map((row) => row.subject).sort(), [
      "auth.uid()",
      "favorite_stocks: normalize_favorite_ticker",
      "portfolio_stocks: normalize_portfolio_ticker",
      "portfolios: portfolios_updated_at",
      "profiles: profiles_updated_at",
      "stock_reviews: normalize_review_ticker",
      "stock_reviews: review_edit_requires_moderation",
      "stock_reviews: reviews_updated_at",
    ]);

    await db.query(`insert into auth.users (id, email, email_confirmed_at) values ($1, 'u1@example.test', now()), ($2, 'u3@example.test', now())`, [U1, U3]);
    await db.exec(`insert into public.profiles (id) values ('${U1}') on conflict do nothing`);
    // Moderation: the AFTER INSERT definer updates the review, firing the BEFORE UPDATE triggers under search_path ''.
    const moderation = await callsDuring(db, "authenticated", U3,
      "insert into public.stock_reviews (user_id, ticker, review_text) values ($1, ' aapl ', 'Margins look durable.')", [U3]);
    assert.ok(moderation.normalize >= 2, "normalize_review_ticker ran on insert and on the moderation update");
    assert.ok(moderation.updated >= 1 && moderation.reset >= 1, "reviews_updated_at and review_edit_requires_moderation ran");
    const review3 = (await db.query<{ ticker: string; moderation_status: string; updated: boolean }>(
      "select ticker, moderation_status, updated_at is not null as updated from public.stock_reviews where user_id = $1", [U3])).rows;
    assert.deepEqual(review3, [{ ticker: "AAPL", moderation_status: "approved", updated: true }]);

    // Account deletion: only DELETEs, so no INSERT or UPDATE trigger on the reached tables runs.
    await db.exec(`begin;
      select pg_catalog.set_config('request.jwt.claim.sub', '${U1}', true);
      insert into public.portfolios (id, user_id, name) values ('44444444-4444-4444-8444-444444444444', '${U1}', 'p');
      insert into public.portfolio_stocks (portfolio_id, ticker) values ('44444444-4444-4444-8444-444444444444', 'msft');
      insert into public.favorite_stocks (user_id, ticker) values ('${U1}', 'nvda');
      commit;`);
    assert.deepEqual((await db.query("select ticker from public.portfolio_stocks union all select ticker from public.favorite_stocks order by 1")).rows,
      [{ ticker: "MSFT" }, { ticker: "NVDA" }]);
    const deletion = await callsDuring(db, "authenticated", U1, "select public.delete_own_account()");
    assert.deepEqual(deletion, { normalize: 0, updated: 0, reset: 0 });
    assert.equal((await db.query<{ n: number }>("select count(*)::int as n from auth.users where id = $1", [U1])).rows[0].n, 0);
    assert.equal((await db.query<{ n: number }>("select count(*)::int as n from public.portfolio_stocks")).rows[0].n, 0);
  });

  it("metric reconciliation: the embedded manifest is exactly the 23 approved inserts and the 2 reviewed unchanged rows", async () => {
    const report = JSON.parse(readFileSync(BACKFILL_REPORT, "utf8")) as {
      plannedMetricWrites: number;
      report: Array<{ ticker: string; plannedMetricWrites: number; storedMetricRows: number; metricChanges: Array<Record<string, unknown>> }>;
    };
    const db = await production();
    const rows = await readOnly(db, METRICS);
    const key = (row: Record<string, unknown>) => [row.ticker, row.concept, String(row.period_end).slice(0, 10), row.method,
      Number(row.value ?? row.corrected), row.accession, String(row.filed).slice(0, 10), row.validation_status ?? row.correctedStatus].join("|");
    const fromReport = (outcome: string) => report.report.flatMap((company) =>
      company.metricChanges.filter((change) => change.outcome === outcome).map((change) => key({ ticker: company.ticker, ...change }))).sort();
    const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : String(value));
    const toKey = (row: Row) => key({ ...row, period_end: iso(row.period_end), filed: iso(row.filed) });
    assert.equal(report.plannedMetricWrites, 23);
    assert.deepEqual(pick(rows, { section: "proposed" }).map(toKey).sort(), fromReport("insert"));
    assert.deepEqual(pick(rows, { section: "reference" }).map(toKey).sort(), fromReport("unchanged"));
    assert.deepEqual(Object.fromEntries(report.report.map((company) => [company.ticker, company.plannedMetricWrites])), { MRNA: 9, DD: 7, CPT: 7 });
    assert.equal(report.report.reduce((sum, company) => sum + company.storedMetricRows, 0), 36);
  });

  it("metric repair boundary: the 23 manifest rows apply only as inserts, nothing stored changes, and nothing outside the manifest is accepted", async () => {
    const db = await production();
    await db.exec(migration(METRIC));
    await db.exec(`
      insert into public.sec_statement_facts (ticker, concept, period_end, value, unit, form, accession, filed, method, retrieved_at, validation_status)
      select t.ticker, 'metric:history_' || g, date '2015-12-31' + g, g, 'USD', '10-K', 'acc-' || t.ticker || g, date '2020-01-01', 'filler', now(), 'valid'
      from (values ('MRNA', 11), ('DD', 13), ('CPT', 10)) as t(ticker, n) cross join lateral generate_series(1, t.n) as g;
      insert into public.sec_statement_facts (ticker, concept, period_end, value, unit, form, accession, filed, method, retrieved_at, validation_status) values
        ('MRNA', 'metric:operating_cash_flow', '2025-12-31', -1873000000, 'USD', '10-K', '0001682852-26-000033', '2026-02-20', 'same_period_as_revenue', now(), 'valid'),
        ('CPT', 'metric:operating_cash_flow', '2025-12-31', 826621000, 'USD', '10-K', '0001628280-26-007697', '2026-02-12', 'same_period_as_revenue', now(), 'valid'),
        ('DD', 'NetCashProvidedByUsedInOperatingActivities', '2022-12-31', 588000000, 'USD', '10-K', '0001666700-23-000008', '2023-02-15', 'annual_fact', now(), 'valid'),
        ('MRNA', 'Revenues', '2025-12-31', 1944000000, 'USD', '10-K', '0001682852-26-000033', '2026-02-20', 'annual_fact', now(), 'valid'),
        ('AAPL', 'metric:annual_revenue', '2025-09-27', 416161000000, 'USD', '10-K', '0000320193-25-000079', '2025-10-31', 'annual_duration', now(), 'valid');`);
    const snapshot = async () => (await db.query<{ v: string }>(
      "select string_agg(row(f.*)::text, '|' order by ticker, concept, period_end, method) as v from public.sec_statement_facts as f")).rows[0].v;
    const before = await snapshot();
    const total = async () => (await db.query<{ n: number }>("select count(*)::int as n from public.sec_statement_facts")).rows[0].n;
    const startCount = await total();

    const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10);
    const manifest = pick(await readOnly(db, METRICS), { section: "proposed" }).map((row) => ({
      ticker: row.ticker, concept: row.concept, period_end: iso(row.period_end), method: row.method,
      value: Number(row.value), accession: row.accession, filed: iso(row.filed), validation_status: row.validation_status,
    }));
    assert.equal(manifest.length, 23);

    const write = async (manifestHash: string, rows: unknown[]) => {
      await db.exec("begin; set local role sec_ticker_ingest;");
      try {
        const result = await db.query("select * from public.upsert_sec_ticker_metrics($1, $2::jsonb)", [manifestHash, JSON.stringify(rows)]);
        await db.exec("commit");
        return result.rows.length;
      } catch (error) {
        await db.exec("rollback");
        throw error;
      }
    };
    const authorize = async (ticker: string) => {
      const rows = manifest.filter((row) => row.ticker === ticker);
      await db.exec("update public.sec_ticker_metric_authz set enabled = false");
      await db.query(`insert into public.sec_ticker_metric_authz values ($1, 'cik', '2026-12-01', '2024-01-01', '2026-12-31', $2, true)
        on conflict (ticker) do update set enabled = true`, [ticker, `x535-${ticker}`]);
      for (const row of rows) {
        await db.query("insert into public.sec_ticker_metric_keys values ($1, $2, $3, $4, $5, null, null, $6, $7, $8) on conflict do nothing",
          [row.ticker, row.concept, row.period_end, row.method, row.value, row.accession, row.filed, row.validation_status]);
      }
      return rows;
    };

    const inserted: Record<string, number> = {};
    for (const ticker of ["MRNA", "DD", "CPT"]) {
      const rows = await authorize(ticker);
      inserted[ticker] = await write(`x535-${ticker}`, rows);
      // A rerun returns the identical stored rows and inserts nothing.
      const countBefore = await total();
      assert.equal(await write(`x535-${ticker}`, rows), rows.length);
      assert.equal(await total(), countBefore);
      await assert.rejects(write(`x535-${ticker}`, [{ ...rows[0], value: rows[0].value + 1 }]), /candidate row differs from approved evidence/);
      await assert.rejects(write("another-manifest", rows), /manifest hash rejected/);
    }
    assert.deepEqual(inserted, { MRNA: 9, DD: 7, CPT: 7 });
    assert.equal(await total(), startCount + 23);

    // Every row that existed before, raw facts and other tickers included, is byte-for-byte unchanged.
    const after = await db.query<{ v: string }>(`
      select string_agg(row(f.*)::text, '|' order by ticker, concept, period_end, method) as v
      from public.sec_statement_facts as f
      where not exists (select 1 from pg_catalog.jsonb_to_recordset($1::jsonb) as m(ticker text, concept text, period_end date, method text)
                        where m.ticker = f.ticker and m.concept = f.concept and m.period_end = f.period_end and m.method = f.method)`,
      [JSON.stringify(manifest)]);
    assert.equal(after.rows[0].v, before);

    // Outside the manifest: DD operating cash flow, a raw fact, and another ticker.
    await authorize("DD");
    await assert.rejects(write("x535-DD", [{ ticker: "DD", concept: "metric:operating_cash_flow", period_end: "2025-12-31",
      method: "same_period_as_revenue", value: 1, accession: "0001666700-26-000013", filed: "2026-02-17", validation_status: "valid" }]),
    /candidate row differs from approved evidence/);
    await assert.rejects(write("x535-DD", [{ ticker: "DD", concept: "NetCashProvidedByUsedInOperatingActivities", period_end: "2025-12-31",
      method: "annual_fact", value: 1, accession: "0001666700-26-000013", filed: "2026-02-17" }]), /non-metric write rejected/);
    await assert.rejects(write("x535-DD", [{ ...manifest.find((row) => row.ticker === "MRNA") }]), /ticker rejected/);
    await assert.rejects(db.exec("insert into public.sec_ticker_metric_authz values ('AAPL', 'cik', '2026-12-01', '2024-01-01', '2026-12-31', 'x', false)"),
      /sec_ticker_metric_authz_ticker_check/);
    assert.equal(await total(), startCount + 23);
  });

  it("metric reconciliation: 36 stored rows against the 23 proposed inserts, in every classification", async () => {
    const db = await production();
    // 36 stored rows as the dry run counted them: MRNA 12, DD 13, CPT 11, including the two reference rows.
    await db.exec(`
      insert into public.sec_statement_facts (ticker, concept, period_end, value, unit, form, accession, filed, method, retrieved_at, validation_status)
      select t.ticker, 'metric:history_' || g, date '2015-12-31' + g, g, 'USD', '10-K', 'acc-' || t.ticker || g, date '2020-01-01', 'filler', now(), 'valid'
      from (values ('MRNA', 11), ('DD', 13), ('CPT', 10)) as t(ticker, n) cross join lateral generate_series(1, t.n) as g;
      insert into public.sec_statement_facts (ticker, concept, period_end, value, unit, form, accession, filed, method, retrieved_at, validation_status) values
        ('MRNA', 'metric:operating_cash_flow', '2025-12-31', -1873000000, 'USD', '10-K', '0001682852-26-000033', '2026-02-20', 'same_period_as_revenue', now(), 'valid'),
        ('CPT', 'metric:operating_cash_flow', '2025-12-31', 826621000, 'USD', '10-K', '0001628280-26-007697', '2026-02-12', 'same_period_as_revenue', now(), 'valid'),
        ('MRNA', 'Revenues', '2025-12-31', 1944000000, 'USD', '10-K', '0001682852-26-000033', '2026-02-20', 'annual_fact', now(), 'valid');`);
    let rows = await readOnly(db, METRICS);
    const count = (subject: string) => Number(one(rows, { section: "summary", concept: subject }).value);
    assert.equal(pick(rows, { section: "existing" }).length, 36);
    assert.deepEqual(["MRNA", "DD", "CPT"].map((ticker) => Number(one(rows, { section: "summary", ticker, concept: "existing metric rows" }).value)), [12, 13, 11]);
    assert.equal(count("MISSING"), 23);
    assert.deepEqual(pick(rows, { section: "reference" }).map((row) => row.classification), ["UNCHANGED AS REVIEWED", "UNCHANGED AS REVIEWED"]);
    assert.equal(pick(rows, { section: "existing", manifest: "reference row" }).length, 2);
    assert.equal(pick(rows, { section: "existing", manifest: "not in the manifest" }).length, 34);
    assert.match(one(rows, { section: "proposed", ticker: "MRNA", concept: "metric:annual_revenue" }).detail ?? "", /^1 stored raw fact rows cite accession 0001682852-26-000033$/);

    await db.exec(`
      insert into public.sec_statement_facts (ticker, concept, period_end, value, unit, form, accession, filed, method, retrieved_at, validation_status) values
        ('DD', 'metric:net_income', '2025-12-31', -779000000, 'USD', '10-K', '0001666700-26-000013', '2026-02-17', 'same_period_as_revenue', now(), 'valid'),
        ('MRNA', 'metric:annual_revenue', '2025-12-31', 1945000000, 'USD', '10-K', '0001682852-26-000033', '2026-02-20', 'annual_duration', now(), 'valid'),
        ('CPT', 'metric:quarterly_revenue', '2026-12-31', 390000000, 'USD', '10-Q', '0001628280-27-000001', '2027-02-01', 'reported_quarter', now(), 'valid');
      alter table public.sec_statement_facts disable trigger user;
      update public.sec_statement_facts set value = 826621001 where ticker = 'CPT' and concept = 'metric:operating_cash_flow';
      alter table public.sec_statement_facts enable trigger user;`);
    rows = await readOnly(db, METRICS);
    const proposed = (ticker: string, concept: string) => one(rows, { section: "proposed", ticker, concept });
    assert.equal(proposed("DD", "metric:net_income").classification, "ALREADY PRESENT AND IDENTICAL");
    assert.equal(proposed("MRNA", "metric:annual_revenue").classification, "CONFLICT");
    assert.match(proposed("MRNA", "metric:annual_revenue").detail ?? "", /^value 1945000000, approved 1944000000/);
    assert.equal(proposed("CPT", "metric:quarterly_revenue").classification, "INVALID OR STALE");
    assert.match(proposed("CPT", "metric:quarterly_revenue").detail ?? "", /production already holds this metric for 2026-12-31/);
    assert.equal(one(rows, { section: "reference", ticker: "CPT" }).classification, "REFERENCE DIFFERS");
    assert.deepEqual(["MISSING", "ALREADY PRESENT AND IDENTICAL", "CONFLICT", "INVALID OR STALE"].map(count), [20, 1, 1, 1]);
    assert.equal(pick(rows, { section: "proposed" }).length, 23);
  });
});
