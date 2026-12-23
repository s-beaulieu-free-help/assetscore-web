import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { accountDatabase, DEFINER_FIX, DROP_STAND_IN, migration, SEVEN_DEFINERS } from "./x5-35-definer-fixture";

const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";
const U3 = "33333333-3333-4333-8333-333333333333";

const SEC_CHAIN = [
  "20261202210000_validated_market_data.sql",
  "20261202220000_ingestion_guards.sql",
  "20261218120000_keep_newer_sec_fact_equal_filed.sql",
  "20261219010000_sec_ticker_ingest_identity.sql",
  "20261222190000_x535_metric_write_authz.sql",
];
const LOCKDOWN = "20261222193000_x535_sec_statement_facts_write_lockdown.sql";
const VERIFY = path.join(process.cwd(), "supabase", "manual", "x535_sec_statement_facts_lockdown_verify.sql");
const DEPENDENCY_REVIEW = path.join(process.cwd(), "supabase", "manual", "x535_definer_dependency_review.sql");

/**
 * Overloads an ordinary role with CREATE on public can plant. Each records the role it
 * ran as, then returns what the built-in would, so only the log shows a hijack.
 * The first two outrank the pg_catalog functions record_stock_evaluation calls when
 * public is on the search_path. The rest are plausible lures for the other bodies.
 */
const PLANTS = `
  create function public.jsonb_build_object(a text, b boolean, c text, d boolean) returns jsonb language sql as $$
    insert into public.x535_hijack_log values ('jsonb_build_object/4', current_user::text);
    select pg_catalog.jsonb_build_object(a, b, c, d) $$;
  create function public.jsonb_build_object(a text, b boolean, c text, d boolean, e text, f integer, g text, h integer) returns jsonb language sql as $$
    insert into public.x535_hijack_log values ('jsonb_build_object/8', current_user::text);
    select pg_catalog.jsonb_build_object(a, b, c, d, e, f, g, h) $$;
  create function public.jsonb_build_object(a text, b boolean, c text, d boolean, e text, f boolean, g text, h integer) returns jsonb language sql as $$
    insert into public.x535_hijack_log values ('jsonb_build_object/8r', current_user::text);
    select pg_catalog.jsonb_build_object(a, b, c, d, e, f, g, h) $$;
  create function public.pg_advisory_xact_lock(k integer) returns void language sql as $$
    insert into public.x535_hijack_log values ('pg_advisory_xact_lock', current_user::text);
    select pg_catalog.pg_advisory_xact_lock(k::bigint) $$;
  create function public.set_config(a varchar, b varchar, c boolean) returns text language sql as $$
    insert into public.x535_hijack_log values ('set_config', current_user::text);
    select pg_catalog.set_config(a::text, b::text, c) $$;
  create function public.current_setting(a varchar, b boolean) returns text language sql as $$
    insert into public.x535_hijack_log values ('current_setting', current_user::text);
    select pg_catalog.current_setting(a::text, b) $$;
  create function public.upper(a varchar) returns text language sql as $$
    insert into public.x535_hijack_log values ('upper', current_user::text);
    select pg_catalog.upper(a::text) $$;
  create function public.timezone(a varchar, b timestamptz) returns timestamp language sql as $$
    insert into public.x535_hijack_log values ('timezone', current_user::text);
    select pg_catalog.timezone(a::text, b) $$;
  create function public.date_trunc(a varchar, b timestamp) returns timestamp language sql as $$
    insert into public.x535_hijack_log values ('date_trunc', current_user::text);
    select pg_catalog.date_trunc(a::text, b) $$;
  create function public.hashtext(a varchar) returns integer language sql as $$
    insert into public.x535_hijack_log values ('hashtext', current_user::text);
    select pg_catalog.hashtext(a::text) $$;
  create function public.now(a integer default 0) returns timestamptz language sql as $$
    insert into public.x535_hijack_log values ('now', current_user::text);
    select pg_catalog.now() $$;
`;

async function withLog(db: PGlite) {
  await db.exec(`
    create table public.x535_hijack_log (name text, ran_as text);
    grant insert, select on public.x535_hijack_log to public;`);
}

async function plant(db: PGlite) {
  await db.exec(`begin; set local role authenticated; ${PLANTS} commit;`);
}

async function hijacks(db: PGlite) {
  const result = await db.query<{ name: string; ran_as: string }>("select name, ran_as from public.x535_hijack_log order by 1, 2");
  return result.rows;
}

/** Runs sql as role with the Supabase JWT subject set, like a PostgREST request. */
async function as(db: PGlite, role: string, sub: string | null, sql: string, params: unknown[] = []) {
  await db.exec("begin");
  try {
    await db.exec(`set local role ${role}`);
    await db.query("select pg_catalog.set_config('request.jwt.claim.sub', $1, true)", [sub ?? ""]);
    const result = await db.query<Record<string, unknown>>(sql, params);
    await db.exec("commit");
    return result.rows;
  } catch (error) {
    await db.exec("rollback");
    throw error;
  }
}

async function outcome(promise: Promise<unknown>) {
  try {
    return { ok: await promise };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** Exercises all seven functions through their normal entry points and returns what each produced. */
async function scenario(db: PGlite) {
  const steps: Record<string, unknown> = {};
  // start_trial_on_email_confirm: confirmed at insert, and confirmed later by update.
  await db.query(`insert into auth.users (id, email, email_confirmed_at) values
    ($1, 'u1@example.test', now()), ($2, 'u2@example.test', null), ($3, 'u3@example.test', null)`, [U1, U2, U3]);
  await db.query("update auth.users set email_confirmed_at = now() where id = $1", [U2]);
  steps.trials = (await db.query("select user_id::text, plan, status from public.subscriptions order by 1")).rows;
  // has_pro_access
  steps.pro = (await db.query(
    "select public.has_pro_access($1) as u1, public.has_pro_access($2) as u2, public.has_pro_access($3) as u3",
    [U1, U2, U3],
  )).rows;
  // record_stock_evaluation, free account U3.
  steps.evaluations = [];
  for (const ticker of ["aapl", "aapl", "msft", ""]) {
    (steps.evaluations as unknown[]).push(
      await outcome(as(db, "authenticated", U3, "select public.record_stock_evaluation($1) as r", [ticker])),
    );
  }
  (steps.evaluations as unknown[]).push(await outcome(as(db, "authenticated", U1, "select public.record_stock_evaluation('nvda') as r")));
  (steps.evaluations as unknown[]).push(await outcome(as(db, "authenticated", null, "select public.record_stock_evaluation('nvda') as r")));
  // reject_without_pro
  steps.favorites = [
    await outcome(as(db, "authenticated", U3, "insert into public.favorite_stocks (user_id, ticker) values ($1, 'AAPL') returning ticker", [U3])),
    await outcome(as(db, "authenticated", U1, "insert into public.favorite_stocks (user_id, ticker) values ($1, 'AAPL') returning ticker", [U1])),
    await outcome(as(db, "authenticated", null, "insert into public.favorite_stocks (user_id, ticker) values ($1, 'MSFT') returning ticker", [U1])),
  ];
  await as(db, "authenticated", U1, "insert into public.portfolios (id, user_id, name, is_public) values ('44444444-4444-4444-8444-444444444444', $1, 'p', true)", [U1]);
  await as(db, "authenticated", U1, "insert into public.portfolio_stocks (portfolio_id, ticker) values ('44444444-4444-4444-8444-444444444444', 'AAPL')");
  // stock_reviews_apply_moderation
  await as(db, "authenticated", U1, "insert into public.stock_reviews (user_id, ticker, review_text) values ($1, 'AAPL', 'Margins look durable.')", [U1]);
  await as(db, "authenticated", U1, "insert into public.stock_reviews (user_id, ticker, review_text) values ($1, 'MSFT', 'This is shit.')", [U1]);
  steps.reviews = (await db.query("select ticker, moderation_status from public.stock_reviews order by 1")).rows;
  // increment_daily_count
  for (let i = 0; i < 2; i++) {
    await as(db, "service_role", null, "select public.increment_daily_count('2026-12-22', 'site_view')");
  }
  steps.counts = (await db.query("select day::text, event_name, total from public.product_daily_counts")).rows;
  steps.privatePortfolio = (await db.query("select is_public from public.portfolios")).rows;
  // delete_own_account
  steps.deleteAnonymous = await outcome(as(db, "authenticated", null, "select public.delete_own_account()"));
  steps.deleteU1 = await outcome(as(db, "authenticated", U1, "select public.delete_own_account()"));
  steps.remaining = (await db.query(`
    select (select count(*)::int from auth.users where id = $1) as users,
           (select count(*)::int from public.subscriptions where user_id = $1) as subscriptions,
           (select count(*)::int from public.stock_evaluations where user_id = $1) as evaluations,
           (select count(*)::int from public.favorite_stocks where user_id = $1) as favorites,
           (select count(*)::int from public.portfolios where user_id = $1) as portfolios,
           (select count(*)::int from public.portfolio_stocks) as holdings,
           (select count(*)::int from public.stock_reviews where user_id = $1) as reviews,
           (select count(*)::int from auth.users) as all_users`, [U1])).rows;
  return steps;
}

async function catalog(db: PGlite) {
  const result = await db.query<Record<string, unknown>>(`
    select p.oid::regprocedure::text as fn, p.proowner::regrole::text as owner, p.proacl::text as acl,
           p.prorettype::regtype::text as returns, p.proretset as set, p.provolatile as volatility,
           p.prosecdef as definer, p.prolang, p.prosrc as body, p.proconfig as config
    from pg_proc p where p.oid = any ($1::regprocedure[]) order by 1`, [SEVEN_DEFINERS]);
  return result.rows;
}

describe("X5.35 SECURITY DEFINER search_path correction", { concurrency: false }, () => {
  it("changes only the search_path of the seven functions", async () => {
    const db = await accountDatabase({ fix: false });
    const before = await catalog(db);
    assert.equal(before.length, 7);
    await db.exec(migration(DEFINER_FIX));
    const after = await catalog(db);
    for (const [index, row] of before.entries()) {
      const { config: beforeConfig, ...rest } = row;
      const { config: afterConfig, ...restAfter } = after[index] ?? {};
      assert.deepEqual(restAfter, rest);
      assert.ok(String(beforeConfig).startsWith("search_path=public"), String(beforeConfig));
      assert.deepEqual(afterConfig, ['search_path=""']);
    }
  });

  it("before the fix, an overload planted in public runs as the owner inside record_stock_evaluation", async () => {
    const db = await accountDatabase({ fix: false });
    await withLog(db);
    await plant(db);
    await db.query("insert into auth.users (id, email) values ($1, 'u3@example.test')", [U3]);
    await as(db, "authenticated", U3, "select public.record_stock_evaluation('aapl')");
    const log = await hijacks(db);
    assert.deepEqual(log, [
      { name: "jsonb_build_object/8", ran_as: "postgres" },
      { name: "pg_advisory_xact_lock", ran_as: "postgres" },
    ]);
  });

  it("after the fix, no planted overload runs in any of the seven and every result matches the unfixed baseline", async () => {
    const baseline = await scenario(await accountDatabase({ fix: false }));
    const db = await accountDatabase({ fix: true });
    await withLog(db);
    await plant(db);
    const fixed = await scenario(db);
    assert.deepEqual(await hijacks(db), []);
    assert.deepEqual(fixed, baseline);
    // Spot-check that the scenario really exercised each function.
    assert.deepEqual(fixed.trials, [
      { user_id: U1, plan: "trial", status: "trialing" },
      { user_id: U2, plan: "trial", status: "trialing" },
    ]);
    assert.deepEqual(fixed.pro, [{ u1: true, u2: true, u3: false }]);
    assert.deepEqual(fixed.reviews, [
      { ticker: "AAPL", moderation_status: "approved" },
      { ticker: "MSFT", moderation_status: "rejected" },
    ]);
    assert.deepEqual(fixed.counts, [{ day: "2026-12-22", event_name: "site_view", total: 2 }]);
    assert.match(JSON.stringify(fixed.favorites), /included with AssetScore Pro.*AAPL.*You need to be logged in/);
    assert.match(JSON.stringify(fixed.evaluations), /"used":1,"limit":10.*"repeat":true.*"used":2.*"allowed":false.*"unlimited":true/);
    assert.deepEqual(fixed.remaining, [
      { users: 0, subscriptions: 0, evaluations: 0, favorites: 0, portfolios: 0, holdings: 0, reviews: 0, all_users: 2 },
    ]);
  });

  it("temporary tables cannot shadow the tables these functions use", async () => {
    const db = await accountDatabase({ fix: true });
    await db.query("insert into auth.users (id, email) values ($1, 'u3@example.test')", [U3]);
    await db.exec(`begin;
      set local role authenticated;
      select pg_catalog.set_config('request.jwt.claim.sub', '${U3}', true);
      create temp table subscriptions (user_id uuid, plan text, status text, current_period_end timestamptz, trial_ends_at timestamptz);
      create temp table plan_limits (id text, stock_evaluations_per_month integer);
      create temp table stock_evaluations (user_id uuid, ticker text, period_start date);
      insert into pg_temp.plan_limits values ('free', 0);`);
    const shadowed = await db.query<{ r: unknown }>("select public.record_stock_evaluation('aapl') as r");
    await db.exec("commit");
    assert.deepEqual(shadowed.rows[0]?.r, { allowed: true, unlimited: false, used: 1, limit: 10 });
    const stored = await db.query<{ n: number }>("select count(*)::int as n from public.stock_evaluations where user_id = $1", [U3]);
    assert.equal(stored.rows[0]?.n, 1);
  });

  it("is idempotent and fails closed on a missing function or a body that differs from the reviewed one", async () => {
    const db = await accountDatabase({ fix: true });
    const fixed = await catalog(db);
    await db.exec(migration(DEFINER_FIX));
    assert.deepEqual(await catalog(db), fixed);

    const edited = await accountDatabase({ fix: false });
    await edited.exec(`create or replace function public.has_pro_access(uid uuid) returns boolean
      language sql stable security definer set search_path = public as $$ select true $$`);
    const before = await catalog(edited);
    await assert.rejects(edited.exec(migration(DEFINER_FIX)), /the body of public\.has_pro_access\(uuid\) differs from the reviewed version/);
    assert.deepEqual(await catalog(edited), before);

    const missing = await accountDatabase({ fix: false });
    await missing.exec("drop function public.increment_daily_count(date, text)");
    await assert.rejects(missing.exec(migration(DEFINER_FIX)), /public\.increment_daily_count\(date, text\) is missing/);
    const configs = await missing.query<{ config: string[] }>(
      "select proconfig as config from pg_proc where oid = 'public.record_stock_evaluation(text)'::regprocedure",
    );
    assert.deepEqual(configs.rows[0]?.config, ["search_path=public"]);
  });

  it("the read-only verification query gates the fix, then the lockdown", async () => {
    type Finding = { check_name: string; subject: string; detail: string; before_lockdown: string; after_lockdown: string };
    const verify = async (db: PGlite) => {
      await db.exec("begin transaction read only");
      try {
        return (await db.query<Finding>(readFileSync(VERIFY, "utf8"))).rows;
      } finally {
        await db.exec("commit");
      }
    };
    const noGo = (rows: Finding[], column: "before_lockdown" | "after_lockdown") =>
      rows.filter((row) => row.check_name !== "summary" && row[column] === "NO-GO").map((row) => `${row.check_name}:${row.subject}`);
    const db = await accountDatabase({ fix: false });
    for (const file of SEC_CHAIN) await db.exec(migration(file));
    await db.exec(DROP_STAND_IN);

    const initial = await verify(db);
    const fixRows = initial.filter((row) => row.check_name === "definer fix");
    assert.equal(fixRows.length, 7);
    assert.ok(fixRows.every((row) => row.before_lockdown === "info" && /^reviewed body; search_path=public/.test(row.detail)), JSON.stringify(fixRows));
    // No ordinary role can execute has_pro_access, so only the other six are reachable lockdown findings.
    assert.deepEqual(
      noGo(initial, "before_lockdown").sort(),
      SEVEN_DEFINERS.filter((fn) => fn !== "public.has_pro_access(uuid)")
        .map((fn) => `definer in public:${fn.replace("public.", "").replace(", ", ",")}`).sort(),
    );

    await db.exec(migration(DEFINER_FIX));
    const fixed = await verify(db);
    assert.deepEqual(noGo(fixed, "before_lockdown"), []);
    assert.ok(noGo(fixed, "after_lockdown").includes("facts write:service_role"));

    await db.exec(migration(LOCKDOWN));
    const locked = await verify(db);
    assert.deepEqual(noGo(locked, "after_lockdown"), []);
    assert.deepEqual(locked.filter((row) => row.check_name === "summary").map((row) => row.detail), ["0", "0"]);

    const edited = await accountDatabase({ fix: false });
    await edited.exec(`create or replace function public.has_pro_access(uid uuid) returns boolean
      language sql stable security definer set search_path = public as $$ select true $$`);
    const editedRows = (await verify(edited)).filter((row) => row.subject === "public.has_pro_access(uuid)");
    assert.deepEqual(editedRows.map((row) => [row.detail, row.before_lockdown]), [
      ["body differs from the reviewed version; 20261222192500 would abort", "NO-GO"],
    ]);

    const unowned = await accountDatabase({ fix: false });
    await unowned.exec("create role x535_deployer login; grant usage on schema auth to x535_deployer; set role x535_deployer");
    const asDeployer = await verify(unowned);
    await unowned.exec("reset role");
    assert.deepEqual(
      asDeployer.filter((row) => row.check_name === "definer fix owner").map((row) => [row.subject, row.before_lockdown]),
      SEVEN_DEFINERS.map((fn) => [fn, "NO-GO"]),
    );
    await assert.rejects(unowned.exec(`set role x535_deployer; ${migration(DEFINER_FIX)}`), /must be owner of function/);
    await unowned.exec("reset role");
  });

  it("the dependency review flags inherited-path code on cascaded tables, which fails only after the fix", async () => {
    type Row = { check_name: string; subject: string; detail: string; status: string; body_excerpt: string | null };
    const review = async (db: PGlite) => {
      await db.exec("begin transaction read only");
      try {
        return (await db.query<Row>(readFileSync(DEPENDENCY_REVIEW, "utf8"))).rows;
      } finally {
        await db.exec("commit");
      }
    };
    const flagged = (rows: Row[]) => rows.filter((row) => row.status === "REVIEW").map((row) => `${row.check_name}:${row.subject}`);
    const auditTrigger = `
      create table public.x535_audit (user_id uuid, at timestamptz default now());
      create function public.x535_audit_event_delete() returns trigger language plpgsql as $$
      begin
        insert into x535_audit (user_id) values (old.user_id);
        return old;
      end $$;
      create trigger x535_audit_event_delete after delete on public.product_events
        for each row execute function public.x535_audit_event_delete();`;
    const deleteAccount = (db: PGlite) =>
      as(db, "authenticated", U1, "select public.delete_own_account()");
    const seed = async (db: PGlite) => {
      await db.query("insert into auth.users (id, email) values ($1, 'u1@example.test')", [U1]);
      await db.query("insert into public.product_events (user_id, event_name) values ($1, 'registration_completed')", [U1]);
    };

    const repository = await accountDatabase({ fix: true });
    await repository.exec(migration("20261125060000_portfolios_private.sql"));
    const rows = await review(repository);
    assert.ok(rows.some((row) => row.check_name === "table" && row.subject === "product_events" && /cascaded DELETE/.test(row.detail)));
    assert.ok(rows.filter((row) => row.check_name === "trigger").every((row) => row.status.startsWith("ok:")), JSON.stringify(rows));
    // The fixture's auth.uid() is the Supabase definition, whose md5 the review pins.
    assert.equal(rows.find((row) => row.subject === "auth.uid()")?.status, "ok: reviewed production version, built-ins only");
    assert.deepEqual(flagged(rows), []);
    assert.equal(rows.at(-1)?.detail, "0");

    const before = await accountDatabase({ fix: false });
    await before.exec(auditTrigger);
    await seed(before);
    await deleteAccount(before);

    const after = await accountDatabase({ fix: true });
    await after.exec(auditTrigger);
    assert.deepEqual(flagged(await review(after)), ["trigger:product_events: x535_audit_event_delete"]);
    await seed(after);
    await assert.rejects(deleteAccount(after), /relation "x535_audit" does not exist/);

    await after.exec("alter function public.x535_audit_event_delete() set search_path = public");
    assert.deepEqual(flagged(await review(after)), []);

    // A changed auth.uid() is no longer the reviewed version.
    await after.exec(`create or replace function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$`);
    assert.deepEqual(flagged(await review(after)), ["called function:auth.uid()"]);
    await deleteAccount(after);
    const audited = await after.query<{ n: number }>("select count(*)::int as n from public.x535_audit");
    assert.equal(audited.rows[0]?.n, 1);
  });

  it("lets the lockdown pass where an ordinary role can create in public, which it refuses without the fix", async () => {
    for (const fix of [false, true]) {
      const db = await accountDatabase({ fix });
      for (const file of SEC_CHAIN) await db.exec(migration(file));
      await db.exec(DROP_STAND_IN);
      const lockdown = db.exec(migration(LOCKDOWN));
      if (fix) {
        await lockdown;
        const writes = await db.query<{ v: boolean }>(
          "select has_table_privilege('service_role', 'public.sec_statement_facts', 'INSERT') as v",
        );
        assert.equal(writes.rows[0]?.v, false);
      } else {
        await assert.rejects(lockdown, /SECURITY DEFINER function public\.\w+\(.*\) is owned by postgres, .* resolves names through schema public, where an ordinary role can create objects/);
      }
    }
  });
});
