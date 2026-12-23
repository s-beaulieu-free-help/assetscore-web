import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { DROP_STAND_IN, migration, PREREQUISITES } from "./x5-35-definer-fixture";

const PRECHECK = readFileSync(path.join(process.cwd(), "supabase", "manual", "x535_migration_precheck.sql"), "utf8");
const FILES = readdirSync(path.join(process.cwd(), "supabase", "migrations")).filter((file) => file.endsWith(".sql")).sort();
const EARLIER = FILES.filter((file) => file < "20261222190000");
const METRIC = "20261222190000_x535_metric_write_authz.sql";
const EXPIRE = "20261222191000_x535_expire_on_demand_fundamentals.sql";
const SNAPSHOTS = "20261222192000_x535_score_snapshots_publication.sql";

type Finding = { migration: string; check_name: string; subject: string; status: string; detail: string };

// Reconciles the hosted SEC schema and refuses a fresh database by design.
const HOSTED_ONLY = new Set(["20261203175900_sec_fact_hosted_reconcile.sql"]);

/** Every migration before X5.35, applied in order and recorded as Supabase does. */
async function production(options: { history?: boolean } = {}) {
  const db = new PGlite();
  await db.exec(PREREQUISITES);
  for (const file of EARLIER) if (!HOSTED_ONLY.has(file)) await db.exec(migration(file));
  if (options.history ?? true) {
    await db.exec("create schema supabase_migrations; create table supabase_migrations.schema_migrations (version text primary key, name text)");
    for (const file of EARLIER) {
      await db.query("insert into supabase_migrations.schema_migrations values ($1, $2)", [file.slice(0, 14), file.slice(15, -4)]);
    }
  }
  return db;
}

/** Runs the precheck read-only and checks that the summary counts exactly the NO-GO rows. */
async function precheck(db: PGlite) {
  await db.exec("begin transaction read only");
  let rows: Finding[];
  try {
    rows = (await db.query<Finding>(PRECHECK)).rows;
  } finally {
    await db.exec("commit");
  }
  const summary = rows.at(-1);
  assert.deepEqual([summary?.check_name, summary?.subject], ["summary", "NO-GO findings"]);
  assert.equal(summary?.detail, String(rows.filter((row) => row.status === "NO-GO").length));
  assert.equal(rows.filter((row) => row.check_name === "summary").length, 1);
  return rows;
}

const noGo = (rows: Finding[]) =>
  rows.filter((row) => row.status === "NO-GO").map((row) => `${row.check_name}:${row.subject}`);
const find = (rows: Finding[], check: string, subject: string) =>
  rows.find((row) => row.check_name === check && row.subject === subject);

async function fingerprint(db: PGlite) {
  const result = await db.query<{ v: string }>(`
    select md5(string_agg(x, '|' order by x)) as v from (
      select c.oid::regclass::text || coalesce(c.relacl::text, '') || c.relowner::text as x from pg_class c where c.relnamespace = 'public'::regnamespace
      union all select p.oid::regprocedure::text || coalesce(p.proacl::text, '') || md5(p.prosrc) from pg_proc p where p.pronamespace = 'public'::regnamespace
      union all select rolname || rolsuper::text || rolcreaterole::text from pg_roles
      union all select version from supabase_migrations.schema_migrations
    ) as catalog`);
  return result.rows[0]?.v;
}

describe("X5.35 migration precheck", { concurrency: false }, () => {
  it("embeds exactly the migrations in supabase/migrations", () => {
    const embedded = [...PRECHECK.matchAll(/'(\d{14})'/g)].map((match) => match[1]);
    const listStart = embedded.indexOf("20261125010000");
    assert.deepEqual(embedded.slice(listStart, listStart + FILES.length), FILES.map((file) => file.slice(0, 14)));
  });

  it("1-3: passes a clean prerequisite schema without requiring objects the migrations create, then they apply", async () => {
    const db = await production();
    const before = await fingerprint(db);
    const rows = await precheck(db);
    assert.equal(await fingerprint(db), before);
    assert.deepEqual(noGo(rows), []);
    assert.deepEqual(rows.at(-1), { migration: "all", check_name: "summary", subject: "NO-GO findings", status: "", detail: "0" });
    for (const table of ["public.sec_ticker_metric_authz", "public.sec_ticker_metric_keys"]) {
      assert.deepEqual(find(rows, "created table", table)?.detail, "not yet created; the migration creates it");
    }
    assert.equal(find(rows, "replaced function", "public.upsert_sec_ticker_metrics(text, jsonb)")?.detail, "absent; the migration creates it");
    assert.equal(find(rows, "replaced function", "public.expire_on_demand_fundamentals(text)")?.detail, "absent; the migration creates it");
    assert.equal(find(rows, "score_snapshots methodology", "outside 1-4")?.status, "PASS");
    assert.ok(rows.every((row) => ["PASS", "INFO", "MATCH", "NO-GO", ""].includes(row.status)));
    assert.equal(rows.filter((row) => row.check_name === "baseline object" && row.status === "MATCH").length, BASELINE_OBJECTS);
    for (const file of [METRIC, EXPIRE, SNAPSHOTS]) await db.exec(migration(file));
  });

  it("3: reports score_snapshots as not yet created, or as inconsistent when history says it exists", async () => {
    const db = await production();
    await db.exec("drop table public.score_snapshots cascade");
    assert.deepEqual(find(await precheck(db), "score_snapshots", "public.score_snapshots"), {
      migration: "20261222192000", check_name: "score_snapshots", subject: "public.score_snapshots", status: "NO-GO",
      detail: "missing although 20261126090000, which creates it, is recorded as applied",
    });
    await db.exec("delete from supabase_migrations.schema_migrations where version = '20261126090000'");
    const rows = await precheck(db);
    assert.equal(find(rows, "score_snapshots", "public.score_snapshots")?.status, "INFO");
    assert.equal(find(rows, "score_snapshots", "public.score_snapshots")?.detail, "not yet created; the migration creates it");
    assert.deepEqual(noGo(rows), ["baseline migration:20261126090000", "earlier migrations:before 20261222190000"]);
    await db.exec(migration(SNAPSHOTS));
  });

  it("4-6: counts methodology versions; only values outside 1-4 block 192000", async () => {
    const valid = await production();
    await valid.exec(`insert into public.score_snapshots (symbol, as_of, methodology_version, industry_group, score)
      values ('A', '2026-12-01', '1', 'general', 50), ('A', '2026-12-02', '3', 'general', 50)`);
    const validRows = await precheck(valid);
    assert.deepEqual(find(validRows, "score_snapshots methodology", "outside 1-4")?.status, "PASS");
    assert.equal(find(validRows, "score_snapshots methodology", "NULL"), undefined);

    const nullable = await production();
    await nullable.exec(`
      alter table public.score_snapshots drop constraint score_snapshots_pkey;
      alter table public.score_snapshots alter column methodology_version drop not null;
      insert into public.score_snapshots (symbol, as_of, methodology_version, industry_group, score) values ('A', '2026-12-01', null, 'general', 50);`);
    const nullRows = await precheck(nullable);
    assert.equal(find(nullRows, "score_snapshots methodology", "NULL")?.status, "INFO");
    assert.match(find(nullRows, "score_snapshots methodology", "NULL")?.detail ?? "", /^1 rows; the check constraint accepts NULL/);
    assert.deepEqual(noGo(nullRows), []);
    await nullable.exec(migration(SNAPSHOTS));

    const outside = await production();
    await outside.exec(`
      alter table public.score_snapshots drop constraint score_snapshots_methodology_version_check;
      insert into public.score_snapshots (symbol, as_of, methodology_version, industry_group, score) values ('A', '2026-12-01', '5', 'general', 50);`);
    const outsideRows = await precheck(outside);
    assert.deepEqual(noGo(outsideRows), ["score_snapshots methodology:outside 1-4"]);
    assert.match(find(outsideRows, "score_snapshots methodology", "outside 1-4")?.detail ?? "", /^1 rows/);
    await assert.rejects(outside.exec(migration(SNAPSHOTS)), /violated by some row/);
  });

  it("7: a missing pre-existing table is a blocker, and the migration aborts", async () => {
    const db = await production();
    await db.exec("drop table public.on_demand_cache_state cascade");
    // X5.27 creates it, so it is also a missing baseline object.
    assert.deepEqual(noGo(await precheck(db)), [
      "baseline object:table public.on_demand_cache_state",
      "required table:public.on_demand_cache_state",
      "baseline migration:20261219200000",
    ]);
    await assert.rejects(db.exec(migration(EXPIRE)), /relation "public\.on_demand_cache_state" does not exist/);
  });

  it("8: a missing role is a blocker, and the migration aborts", async () => {
    const db = await production();
    await db.exec("drop owned by sec_ticker_ingest; drop role sec_ticker_ingest");
    // DROP OWNED also removes its grants and policy, so 20261219010000 no longer matches either.
    assert.deepEqual(noGo(await precheck(db)), [
      "baseline object:function public.sec_ticker_ingest_approved_ticker()",
      "baseline object:function public.upsert_sec_ticker_facts(text,jsonb)",
      "baseline object:grant sec_ticker_ingest SELECT on public.sec_statement_facts",
      "baseline object:policy sec_statement_facts_ticker_ingest_select",
      "baseline object:role sec_ticker_ingest",
      "required role:sec_ticker_ingest",
      "baseline migration:20261219010000",
    ]);
    await assert.rejects(db.exec(migration(METRIC)), /role "sec_ticker_ingest" does not exist/);
  });

  it("9: existing objects with the reviewed definition pass", async () => {
    const db = await production();
    for (const file of [METRIC, EXPIRE, SNAPSHOTS]) await db.exec(migration(file));
    const rows = await precheck(db);
    assert.deepEqual(noGo(rows), []);
    assert.equal(find(rows, "replaced function", "public.upsert_sec_ticker_metrics(text, jsonb)")?.detail,
      "present with the expected signature; the migration replaces its body");
    assert.equal(find(rows, "replaced function", "public.expire_on_demand_fundamentals(text)")?.status, "PASS");
    assert.equal(find(rows, "created table", "public.sec_ticker_metric_keys")?.detail, "already present with the reviewed columns; the migration keeps it");
    for (const file of [METRIC, EXPIRE, SNAPSHOTS]) await db.exec(migration(file));
  });

  it("10: an incompatible existing function or table is a blocker, and the migration aborts", async () => {
    const cases: [string, string, string, RegExp][] = [
      ["create function public.expire_on_demand_fundamentals(ticker text) returns jsonb language sql as 'select null::jsonb'",
        "replaced function:public.expire_on_demand_fundamentals(text)", EXPIRE, /cannot change name of input parameter "ticker"/],
      ["create function public.expire_on_demand_fundamentals(p_ticker text default null) returns jsonb language sql as 'select null::jsonb'",
        "replaced function:public.expire_on_demand_fundamentals(text)", EXPIRE, /cannot remove parameter defaults/],
      ["create function public.upsert_sec_ticker_metrics(p_manifest_hash text, p_rows jsonb) returns jsonb language sql as 'select null::jsonb'",
        "replaced function:public.upsert_sec_ticker_metrics(text, jsonb)", METRIC, /cannot change return type of existing function/],
      ["create role x535_other; create function public.expire_on_demand_fundamentals(p_ticker text) returns jsonb language sql as 'select null::jsonb'; alter function public.expire_on_demand_fundamentals(text) owner to x535_other",
        "replaced function:public.expire_on_demand_fundamentals(text)", EXPIRE, /must be owner of function/],
      ["create table public.sec_ticker_metric_authz (ticker text primary key, enabled boolean)",
        "created table:public.sec_ticker_metric_authz", METRIC, /column "manifest_hash" does not exist|record "authz" has no field/],
    ];
    for (const [setup, finding, file, abort] of cases) {
      const db = await production();
      await db.exec(setup);
      const otherOwner = /owner to/.test(setup);
      if (otherOwner) {
        // A non-superuser deployer that does not own the existing function.
        await db.exec(`create role x535_deployer login;
          grant create, usage on schema public to x535_deployer;
          grant usage on schema supabase_migrations to x535_deployer;
          grant select on supabase_migrations.schema_migrations, public.score_snapshots to x535_deployer;
          set role x535_deployer;`);
      }
      const rows = await precheck(db);
      assert.ok(noGo(rows).includes(finding), `${finding} missing from ${JSON.stringify(rows.filter((row) => row.status === "NO-GO"))}`);
      if (otherOwner) {
        await assert.rejects(db.exec(migration(file)), abort);
        await db.exec("reset role");
      } else if (file === METRIC && /sec_ticker_metric_authz \(/.test(setup)) {
        await db.exec(migration(file));
        await db.exec("insert into public.sec_ticker_metric_authz values ('MRNA', true)");
        await assert.rejects(db.query("select * from public.upsert_sec_ticker_metrics('x', '[]'::jsonb)"), abort);
      } else {
        await assert.rejects(db.exec(migration(file)), abort);
      }
    }
  });

  it("11-12: missing, out-of-order and unknown migration history entries are blockers", async () => {
    const missing = await production();
    await missing.exec("delete from supabase_migrations.schema_migrations where version = '20261219210000'");
    assert.deepEqual(noGo(await precheck(missing)), ["baseline migration:20261219210000", "earlier migrations:before 20261222190000"]);

    const partial = await production();
    await partial.exec(`delete from supabase_migrations.schema_migrations where version = '20261203120000';
      insert into supabase_migrations.schema_migrations values ('20261222192000', 'x535_score_snapshots_publication'), ('20261230000000', 'unreviewed')`);
    assert.deepEqual(noGo(await precheck(partial)).sort(), [
      "X5.35 migration:20261222192000",
      "earlier migration:20261203120000",
      "earlier migrations:before 20261222190000",
      "unknown migration:20261230000000",
    ]);

  });

  it("13: without a migration history, matching objects form the accepted baseline and the history stays unverified", async () => {
    const untracked = await production({ history: false });
    const rows = await precheck(untracked);
    assert.deepEqual(noGo(rows), []);
    assert.equal(rows.at(-1)?.detail, "0");
    assert.equal(find(rows, "history", "supabase_migrations.schema_migrations")?.status, "UNVERIFIED");
    assert.match(find(rows, "history", "supabase_migrations.schema_migrations")?.detail ?? "",
      /^not found; when, how and in which order earlier migrations were applied cannot be established\. The release baseline is the documented object-level baseline$/);
    for (const version of EXACT_BASELINE) {
      assert.equal(find(rows, "baseline migration", version)?.status, "BASELINE", version);
      assert.match(find(rows, "baseline migration", version)?.detail ?? "",
        /; all \d+ objects match the repository, so it is part of the accepted baseline\. Its application history is unverified$/);
    }
    for (const version of ["20261126090000", "20261202210000"]) {
      assert.equal(find(rows, "baseline migration", version)?.status, "UNVERIFIED", version);
    }
    assert.equal(rows.filter((row) => row.check_name === "baseline object" && row.status === "MATCH").length, BASELINE_OBJECTS);
    // Object comparisons never claim a file was applied.
    assert.equal(rows.some((row) => row.status !== "PASS" && /^applied/.test(row.detail)), false);
    assert.equal(find(rows, "earlier migrations", "before 20261222190000"), undefined);
    assert.equal(rows.some((row) => /\b0 of 0\b/.test(row.detail)), false);
    assert.equal(find(rows, "required table", "public.sec_statement_facts")?.status, "PASS");
  });

  it("13b: without a history, a missing or changed baseline object is a genuine NO-GO, and the summary counts every NO-GO row", async () => {
    const db = await production({ history: false });
    await db.exec(`
      create or replace function public.x527_lane_limit(p_pipeline text) returns integer
        language sql security definer set search_path = '' as 'select 1';
      grant select on public.sec_ticker_ingest_keys to anon;
      alter table public.marketstack_quota_policy disable row level security;
      alter role sec_ticker_ingest inherit;
      drop policy sec_statement_facts_ticker_ingest_select on public.sec_statement_facts;
      drop function public.x528_period_key(timestamptz) cascade;
      grant execute on function public.upsert_sec_ticker_facts(text, jsonb) to service_role;`);
    const rows = await precheck(db);
    const objects = rows.filter((row) => row.check_name === "baseline object" && row.status === "NO-GO");
    const detail = (subject: string) => objects.find((row) => row.subject === subject)?.detail ?? "";
    assert.match(detail("function public.x527_lane_limit(text)"), /^body differs from the repository; owner postgres/);
    assert.match(detail("table public.sec_ticker_ingest_keys"), /^privileges held by anon;/);
    assert.match(detail("table public.marketstack_quota_policy"), /^row level security is off;/);
    assert.match(detail("role sec_ticker_ingest"), /^attributes differ/);
    assert.match(detail("policy sec_statement_facts_ticker_ingest_select"), /^missing$/);
    assert.match(detail("function public.x528_period_key(timestamp with time zone)"), /^missing$/);
    assert.match(detail("function public.upsert_sec_ticker_facts(text,jsonb)"), /^EXECUTE is held by sec_ticker_ingest, service_role, expected sec_ticker_ingest;/);
    assert.equal(objects.length, 7);
    assert.deepEqual(noGo(rows).filter((row) => row.startsWith("baseline migration:")).sort(),
      ["baseline migration:20261219010000", "baseline migration:20261219200000", "baseline migration:20261219210000"]);
    assert.equal(noGo(rows).length, 10);
    assert.equal(rows.at(-1)?.detail, "10");
  });

  it("13c: objects the X5.35 migrations create cause no blocker once they are applied", async () => {
    const db = await production({ history: false });
    await db.exec(`revoke create on schema public from anon, authenticated, service_role; ${DROP_STAND_IN}`);
    for (const file of FILES.filter((name) => name >= "20261222190000")) await db.exec(migration(file));
    const rows = await precheck(db);
    assert.deepEqual(noGo(rows), []);
    assert.equal(find(rows, "created table", "public.sec_ticker_metric_authz")?.detail, "already present with the reviewed columns; the migration keeps it");
    assert.equal(rows.filter((row) => row.check_name === "baseline object" && row.status === "MATCH").length, BASELINE_OBJECTS);
  });

  it("14: reports the X5.28 ledger as INFO only, so it cannot satisfy a prerequisite", async () => {
    const untracked = await production({ history: false });
    const rows = await precheck(untracked);
    for (const id of ["20261219200000_x527_distributed_coordination", "20261219210000_x528_billing_period"]) {
      const row = find(rows, "x528 ledger", id);
      assert.equal(row?.status, "INFO");
      assert.match(row?.detail ?? "", /^recorded by 20261219210000 at .+; written by the migration itself/);
    }
    // The ledger is evidence only; the baseline status comes from the object comparison.
    assert.equal(find(rows, "baseline migration", "20261219200000")?.status, "BASELINE");

    await untracked.exec("drop table public.x528_migration_ledger");
    const withoutLedger = await precheck(untracked);
    assert.equal(withoutLedger.some((row) => row.check_name === "x528 ledger"), false);
    assert.equal(find(withoutLedger, "baseline object", "table public.x528_migration_ledger")?.status, "NO-GO");
  });

  it("15: the restored X5.32 file is part of the baseline; a changed body, setting, EXECUTE holder or missing function is a genuine mismatch", async () => {
    const clean = await precheck(await production({ history: false }));
    assert.equal(find(clean, "baseline migration", "20261220100000")?.status, "BASELINE");
    assert.equal(clean.filter((row) => row.migration === "20261220100000" && row.status === "MATCH").length, 3);

    const cases: [string, string, RegExp][] = [
      [`create or replace function public.portfolio_history_job_portfolios() returns table (id uuid)
          language sql stable security definer set search_path = pg_catalog as 'select portfolios.id from public.portfolios'`,
        "function public.portfolio_history_job_portfolios()", /^body differs from the repository/],
      ["alter function public.publish_portfolio_history_snapshot(jsonb, jsonb) set search_path = public",
        "function public.publish_portfolio_history_snapshot(jsonb,jsonb)", /^settings differ/],
      ["grant execute on function public.portfolio_history_job_holdings() to authenticated",
        "function public.portfolio_history_job_holdings()", /^EXECUTE is held by authenticated, service_role, expected service_role/],
      ["alter function public.portfolio_history_job_holdings() security invoker",
        "function public.portfolio_history_job_holdings()", /^not SECURITY DEFINER/],
      ["drop function public.portfolio_history_job_portfolios()",
        "function public.portfolio_history_job_portfolios()", /^missing$/],
    ];
    for (const [mutation, subject, problem] of cases) {
      const db = await production({ history: false });
      await db.exec(mutation);
      const rows = await precheck(db);
      assert.deepEqual(noGo(rows), [`baseline object:${subject}`, "baseline migration:20261220100000"], mutation);
      assert.match(find(rows, "baseline object", subject)?.detail ?? "", problem);
      assert.equal(rows.at(-1)?.detail, "2");
    }
  });
});

// 24 functions, 11 tables, the ingest role, its policy and its SELECT grant.
const BASELINE_OBJECTS = 38;
const EXACT_BASELINE = ["20261219010000", "20261219200000", "20261219210000", "20261220100000"];