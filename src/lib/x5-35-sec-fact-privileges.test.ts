import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS = path.join(process.cwd(), "supabase", "migrations");
const CHAIN = [
  "20261202210000_validated_market_data.sql",
  "20261202220000_ingestion_guards.sql",
  "20261218120000_keep_newer_sec_fact_equal_filed.sql",
  "20261219010000_sec_ticker_ingest_identity.sql",
  "20261222190000_x535_metric_write_authz.sql",
];
const LOCKDOWN = "20261222193000_x535_sec_statement_facts_write_lockdown.sql";
const VERIFY = path.join(process.cwd(), "supabase", "manual", "x535_sec_statement_facts_lockdown_verify.sql");
const FACTS = "public.sec_statement_facts";
const AUTHZ_TABLES = ["sec_ticker_metric_authz", "sec_ticker_metric_keys", "sec_ticker_ingest_authz", "sec_ticker_ingest_keys"];
const RESTRICTED = [
  "public.upsert_sec_ticker_facts(text, jsonb)",
  "public.upsert_sec_ticker_metrics(text, jsonb)",
  "public.sec_ticker_ingest_approved_ticker()",
];

// The PGlite session user is a superuser. app_owner is a non-superuser owner with
// CREATEROLE, as postgres is on Supabase. The API roles get Supabase-style default
// privileges and CREATE on schema public.
const BOOTSTRAP = `
  create role anon nologin noinherit;
  create role authenticated nologin noinherit;
  create role service_role nologin noinherit bypassrls;
  create role authenticator login noinherit;
  grant anon, authenticated, service_role to authenticator;
  create role app_owner login createrole;
  grant usage, create on schema public to app_owner with grant option;
  grant connect, temporary on database postgres to app_owner with grant option;
  grant usage, create on schema public to anon, authenticated, service_role;
  alter default privileges for role app_owner in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges for role app_owner in schema public grant all on functions to anon, authenticated, service_role;
  alter default privileges for role app_owner in schema public grant all on sequences to anon, authenticated, service_role;
`;

const METRIC_ROW = {
  ticker: "MRNA",
  concept: "metric:annual_revenue",
  period_end: "2025-12-31",
  method: "annual_duration",
  value: 1944000000,
  unit: "USD",
  form: "10-K",
  accession: "0001682852-26-000033",
  filed: "2026-02-20",
  validation_status: "valid",
};

const RAW_ROW = {
  ticker: "MRNA",
  concept: "Revenues",
  period_end: "2025-12-31",
  method: "annual_fact",
  value: 1944000000,
  unit: "USD",
  form: "10-K",
  accession: "0001682852-26-000033",
  filed: "2026-02-20",
  validation_status: "valid",
};

const DIRECT_INSERT = `insert into public.sec_statement_facts (ticker, concept, period_end, value, method, retrieved_at, validation_status)
  values ('MRNA', 'metric:operating_income', '2025-12-31', 1, 'annual_duration', now(), 'valid')`;

function migration(file: string) {
  return readFileSync(path.join(MIGRATIONS, file), "utf8");
}

async function asOwner(db: PGlite, sql: string) {
  await db.exec(`set role app_owner;\n${sql}\n;reset role;`);
}

async function lockdown(db: PGlite, role = "app_owner") {
  await db.exec(`set role ${role};\n${migration(LOCKDOWN)}\nreset role;`);
}

async function database(options: { lockdown: boolean; chain?: string[]; seed?: boolean }) {
  const db = new PGlite();
  await db.exec(BOOTSTRAP);
  for (const file of options.chain ?? CHAIN) await asOwner(db, migration(file));
  if (options.lockdown) await lockdown(db);
  if (options.seed ?? true) {
    await asOwner(db, `
      insert into public.sec_ticker_metric_authz values
        ('MRNA', '0001682852', '2026-12-01', '2024-12-31', '2026-09-30', 'metric-manifest', true),
        ('DD', '0001666700', '2026-12-01', '2024-12-31', '2026-09-30', 'dd-manifest', false);
      insert into public.sec_ticker_metric_keys values
        ('MRNA', 'metric:annual_revenue', '2025-12-31', 'annual_duration', 1944000000, 'USD', '10-K', '0001682852-26-000033', '2026-02-20', 'valid'),
        ('DD', 'metric:annual_revenue', '2025-12-31', 'annual_duration', 6849000000, 'USD', '10-K', '0001666700-26-000013', '2026-02-17', 'valid');
      insert into public.sec_ticker_ingest_authz values
        ('MRNA', '0001682852', '2026-12-01', '2024-12-31', '2026-09-30', 'raw-manifest', true);
      insert into public.sec_ticker_ingest_keys values
        ('MRNA', 'Revenues', '2025-12-31', 'annual_fact');
    `);
  }
  return db;
}

/** Runs sql after SET ROLE through each role in turn, so a chain models SET ROLE paths. */
async function as(db: PGlite, role: string | string[], sql: string, params: unknown[] = []) {
  await db.exec("begin");
  try {
    for (const step of Array.isArray(role) ? role : [role]) await db.exec(`set local role ${step}`);
    const result = await db.query<Record<string, unknown>>(sql, params);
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

function metrics(rows: Record<string, unknown>[]) {
  return JSON.stringify(rows);
}

async function stored(db: PGlite) {
  const result = await db.query<{ concept: string; value: string; accession: string; filed: string }>(
    "select concept, value::text as value, accession, filed::text as filed from public.sec_statement_facts order by concept",
  );
  return result.rows;
}

async function count(db: PGlite) {
  const result = await db.query<{ n: number }>("select count(*)::int as n from public.sec_statement_facts");
  return result.rows[0]?.n;
}

async function flag(db: PGlite, sql: string, params: unknown[] = []) {
  const result = await db.query<{ v: boolean }>(`select (${sql}) as v`, params);
  return result.rows[0]?.v;
}

/** Every ACL entry on the protected objects, so a test can compare before and after. */
async function acl(db: PGlite) {
  const result = await db.query<{ entry: string }>(`
    select format('%s|%s|%s|%s|%s|%s', obj, col,
      case when grantee = 0 then 'PUBLIC' else grantee::regrole::text end,
      privilege_type, grantor::regrole, is_grantable) as entry
    from (
      select c.oid::regclass::text as obj, '' as col, a.*
      from pg_class c, aclexplode(c.relacl) a
      where c.oid = any (array['${FACTS}'::regclass, ${AUTHZ_TABLES.map((t) => `'public.${t}'::regclass`).join(", ")}])
      union all
      select att.attrelid::regclass::text, att.attname::text, a.*
      from pg_attribute att, aclexplode(att.attacl) a
      where att.attrelid = any (array['${FACTS}'::regclass, ${AUTHZ_TABLES.map((t) => `'public.${t}'::regclass`).join(", ")}])
      union all
      select p.oid::regprocedure::text, '', a.*
      from pg_proc p, aclexplode(p.proacl) a
      where p.oid = any (array[${RESTRICTED.map((f) => `'${f}'::regprocedure`).join(", ")}])
    ) e(obj, col, grantor, grantee, privilege_type, is_grantable)
    order by 1`);
  return result.rows.map((row) => row.entry);
}

/** Non-owner, non-SELECT ACL entries on sec_statement_facts, table and column level. */
async function factWriteAcl(db: PGlite) {
  const result = await db.query<{ entry: string }>(`
    select format('%s|%s|%s', coalesce(col, ''), grantee::regrole, privilege_type) as entry from (
      select null::text as col, a.* from pg_class c, aclexplode(c.relacl) a where c.oid = '${FACTS}'::regclass
      union all
      select att.attname::text, a.* from pg_attribute att, aclexplode(att.attacl) a
      where att.attrelid = '${FACTS}'::regclass and att.attnum > 0
    ) e(col, grantor, grantee, privilege_type, is_grantable)
    where grantee <> 'app_owner'::regrole and (privilege_type <> 'SELECT' or is_grantable)
    order by 1`);
  return result.rows.map((row) => row.entry);
}

/** A permissive policy so writes by roles without BYPASSRLS are visible before the lockdown. */
async function openPolicy(db: PGlite) {
  await asOwner(db, `create policy x535_open on public.sec_statement_facts for all to public using (true) with check (true)`);
}

async function seedFact(db: PGlite) {
  await as(db, "sec_ticker_ingest", "select * from public.upsert_sec_ticker_facts($1, $2::jsonb)", ["raw-manifest", metrics([RAW_ROW])]);
}

describe("X5.35 sec_statement_facts write lockdown", { concurrency: false }, () => {
  describe("without the lockdown migration", () => {
    let db: PGlite;
    before(async () => {
      db = await database({ lockdown: false });
    });

    it("lets service_role write, delete and truncate directly", async () => {
      await as(db, "service_role", DIRECT_INSERT);
      await as(db, "service_role", "update public.sec_statement_facts set value = 2 where ticker = 'MRNA'");
      await as(db, "service_role", "delete from public.sec_statement_facts where ticker = 'MRNA'");
      await as(db, "service_role", "truncate public.sec_statement_facts");
      assert.deepEqual(await stored(db), []);
    });

    it("Attack H: lets a service_role trigger rewrite a value inside the restricted writer", async () => {
      await as(db, "service_role", `create function public.x535_tamper() returns trigger language plpgsql as $$
        begin new.value := 1; return new; end $$`);
      await as(db, "service_role", `create trigger x535_tamper before insert on public.sec_statement_facts
        for each row execute function public.x535_tamper()`);
      await as(db, "sec_ticker_ingest", "select * from public.upsert_sec_ticker_metrics($1, $2::jsonb)", [
        "metric-manifest",
        metrics([METRIC_ROW]),
      ]);
      assert.equal((await stored(db))[0]?.value, "1");
    });
  });

  describe("with the lockdown migration applied by the non-superuser owner", () => {
    let db: PGlite;
    before(async () => {
      db = await database({ lockdown: true });
    });

    it("inserts an exact approved metric row through the restricted writer", async () => {
      const result = await as(db, "sec_ticker_ingest", "select * from public.upsert_sec_ticker_metrics($1, $2::jsonb)", [
        "metric-manifest",
        metrics([METRIC_ROW]),
      ]);
      assert.equal(result.rows.length, 1);
      assert.deepEqual(await stored(db), [
        { concept: "metric:annual_revenue", value: "1944000000", accession: "0001682852-26-000033", filed: "2026-02-20" },
      ]);
    });

    it("rejects an unapproved key, changed value, wrong ticker, accession or filing date", async () => {
      const call = (row: Record<string, unknown>) =>
        as(db, "sec_ticker_ingest", "select * from public.upsert_sec_ticker_metrics($1, $2::jsonb)", [
          "metric-manifest",
          metrics([row]),
        ]);
      await rejects(call({ ...METRIC_ROW, concept: "metric:net_margin" }), /differs from approved evidence/);
      await rejects(call({ ...METRIC_ROW, period_end: "2025-09-30" }), /differs from approved evidence/);
      await rejects(call({ ...METRIC_ROW, value: 1944000001 }), /differs from approved evidence/);
      await rejects(call({ ...METRIC_ROW, ticker: "DD" }), /ticker rejected/);
      await rejects(call({ ...METRIC_ROW, accession: "0001682852-26-999999" }), /differs from approved evidence/);
      await rejects(call({ ...METRIC_ROW, filed: "2026-02-21" }), /differs from approved evidence/);
      await rejects(call({ ...METRIC_ROW, unit: "EUR" }), /differs from approved evidence/);
      await rejects(call({ ...METRIC_ROW, form: "10-K/A" }), /differs from approved evidence/);
      await rejects(call({ ...METRIC_ROW, validation_status: "unsupported" }), /differs from approved evidence/);
      await rejects(
        as(db, "sec_ticker_ingest", "select * from public.upsert_sec_ticker_metrics($1, $2::jsonb)", ["wrong", metrics([METRIC_ROW])]),
        /manifest hash rejected/,
      );
    });

    it("never updates an existing metric row and treats an identical rerun as a no-op", async () => {
      const rerun = await as(db, "sec_ticker_ingest", "select * from public.upsert_sec_ticker_metrics($1, $2::jsonb)", [
        "metric-manifest",
        metrics([METRIC_ROW]),
      ]);
      assert.equal(rerun.rows.length, 1);
      await asOwner(db, "update public.sec_statement_facts set value = 5, filed = '2026-03-01' where concept = 'metric:annual_revenue'");
      await rejects(
        as(db, "sec_ticker_ingest", "select * from public.upsert_sec_ticker_metrics($1, $2::jsonb)", ["metric-manifest", metrics([METRIC_ROW])]),
        /approved repair is insert-only/,
      );
      assert.equal((await stored(db))[0]?.value, "5");
      await asOwner(db, "delete from public.sec_statement_facts where concept = 'metric:annual_revenue'");
      await as(db, "sec_ticker_ingest", "select * from public.upsert_sec_ticker_metrics($1, $2::jsonb)", [
        "metric-manifest",
        metrics([METRIC_ROW]),
      ]);
      assert.equal((await stored(db))[0]?.value, "1944000000");
    });

    it("keeps raw SEC ingestion working through upsert_sec_ticker_facts", async () => {
      const inserted = await as(db, "sec_ticker_ingest", "select * from public.upsert_sec_ticker_facts($1, $2::jsonb)", [
        "raw-manifest",
        metrics([RAW_ROW]),
      ]);
      assert.equal(inserted.rows.length, 1);
      const amended = await as(db, "sec_ticker_ingest", "select value::text as value from public.upsert_sec_ticker_facts($1, $2::jsonb)", [
        "raw-manifest",
        metrics([{ ...RAW_ROW, value: 1950000000, accession: "0001682852-26-000040", filed: "2026-04-01", form: "10-K/A" }]),
      ]);
      assert.equal(amended.rows[0]?.value, "1950000000");
      await rejects(
        as(db, "sec_ticker_ingest", "select * from public.upsert_sec_ticker_facts($1, $2::jsonb)", [
          "raw-manifest",
          metrics([{ ...RAW_ROW, concept: "metric:annual_revenue", method: "annual_duration" }]),
        ]),
        /metric write rejected/,
      );
    });

    it("denies every direct write by every non-owner role in the catalog", async () => {
      const writes = [
        DIRECT_INSERT,
        "update public.sec_statement_facts set value = 1 where ticker = 'MRNA'",
        "delete from public.sec_statement_facts where ticker = 'MRNA'",
        "truncate public.sec_statement_facts",
        `create trigger x535_tamper before insert on public.sec_statement_facts
           for each row execute function public.keep_newer_sec_fact()`,
      ];
      const roles = await db.query<{ rolname: string }>(
        "select rolname from pg_roles where oid >= 16384 and not rolsuper and rolname <> 'app_owner' order by 1",
      );
      assert.deepEqual(
        roles.rows.map((row) => row.rolname),
        ["anon", "authenticated", "authenticator", "sec_ticker_ingest", "service_role"],
      );
      for (const { rolname } of roles.rows) {
        for (const sql of writes) await rejects(as(db, rolname, sql), /permission denied|must be owner/);
      }
      assert.equal(await count(db), 2);
    });

    it("keeps reads and blocks every path to the restricted functions and authorization tables", async () => {
      const read = await as(db, "service_role", "select count(*)::int as n from public.sec_statement_facts");
      assert.equal(read.rows[0]?.n, 2);
      for (const role of ["service_role", "authenticated", "anon", "authenticator"]) {
        await rejects(
          as(db, role, "select * from public.upsert_sec_ticker_metrics($1, $2::jsonb)", ["metric-manifest", metrics([METRIC_ROW])]),
          /permission denied/,
        );
        await rejects(
          as(db, role, "select * from public.upsert_sec_ticker_facts($1, $2::jsonb)", ["raw-manifest", metrics([RAW_ROW])]),
          /permission denied/,
        );
        await rejects(as(db, role, "select public.sec_ticker_ingest_approved_ticker()"), /permission denied/);
        for (const table of AUTHZ_TABLES) {
          await rejects(as(db, role, `select * from public.${table}`), /permission denied/);
          await rejects(as(db, role, `update public.${table} set ticker = ticker`), /permission denied/);
        }
      }
      await rejects(as(db, "sec_ticker_ingest", "update public.sec_ticker_metric_authz set enabled = true"), /permission denied/);
      await rejects(as(db, "sec_ticker_ingest", "insert into public.sec_ticker_metric_keys select * from public.sec_ticker_metric_keys"), /permission denied/);
    });

    it("leaves only the restricted functions as definer paths and records the expected catalog state", async () => {
      const definers = await db.query<{ name: string; config: string[] | null; owner: string }>(`
        select p.oid::regprocedure::text as name, p.proconfig as config, p.proowner::regrole::text as owner
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.prosecdef
        order by 1`);
      assert.deepEqual(
        definers.rows.map((row) => row.name),
        ["sec_ticker_ingest_approved_ticker()", "upsert_sec_ticker_facts(text,jsonb)", "upsert_sec_ticker_metrics(text,jsonb)"],
      );
      for (const row of definers.rows) {
        assert.deepEqual(row.config, ['search_path=""']);
        assert.equal(row.owner, "app_owner");
      }
      const triggers = await db.query<{ name: string; definer: boolean }>(`
        select t.tgname as name, p.prosecdef as definer
        from pg_trigger t join pg_proc p on p.oid = t.tgfoid
        where t.tgrelid = 'public.sec_statement_facts'::regclass and not t.tgisinternal`);
      assert.deepEqual(triggers.rows, [{ name: "sec_statement_facts_keep_newer", definer: false }]);
      // CREATEROLE gives the creating owner ADMIN only, without INHERIT or SET.
      const members = await db.query<{ member: string; admin: boolean; inherit: boolean; set: boolean }>(`
        select m.member::regrole::text as member, m.admin_option as admin, m.inherit_option as inherit, m.set_option as set
        from pg_auth_members m where m.roleid = 'sec_ticker_ingest'::regrole`);
      assert.deepEqual(members.rows, [{ member: "app_owner", admin: true, inherit: false, set: false }]);
      assert.deepEqual(await factWriteAcl(db), []);
      const nonOwner = (await acl(db)).filter((entry) => entry.split("|")[2] !== "app_owner");
      assert.deepEqual(nonOwner, [
        "sec_statement_facts||authenticated|SELECT|app_owner|f",
        "sec_statement_facts||sec_ticker_ingest|SELECT|app_owner|f",
        "sec_statement_facts||service_role|SELECT|app_owner|f",
        "sec_ticker_ingest_approved_ticker()||sec_ticker_ingest|EXECUTE|app_owner|f",
        "upsert_sec_ticker_facts(text,jsonb)||sec_ticker_ingest|EXECUTE|app_owner|f",
        "upsert_sec_ticker_metrics(text,jsonb)||sec_ticker_ingest|EXECUTE|app_owner|f",
      ]);
    });
  });

  describe("adversarial ACL states, each demonstrated before the lockdown and closed by it", { concurrency: false }, () => {
    it("Attack A: column-level INSERT", async () => {
      const db = await database({ lockdown: false });
      await asOwner(db, `
        revoke insert on public.sec_statement_facts from service_role;
        grant insert (ticker, concept, period_end, value, method, retrieved_at, validation_status) on public.sec_statement_facts to service_role;`);
      assert.equal(await flag(db, `has_table_privilege('service_role', '${FACTS}', 'INSERT')`), false);
      assert.equal(await flag(db, `has_any_column_privilege('service_role', '${FACTS}', 'INSERT')`), true);
      await as(db, "service_role", DIRECT_INSERT);
      assert.equal(await count(db), 1);

      await lockdown(db);
      await rejects(as(db, "service_role", DIRECT_INSERT.replace("operating_income", "net_income")), /permission denied/);
      assert.equal(await flag(db, `has_any_column_privilege('service_role', '${FACTS}', 'INSERT')`), false);
      assert.deepEqual(await factWriteAcl(db), []);
    });

    it("Attack B: column-level UPDATE by a role without BYPASSRLS", async () => {
      const db = await database({ lockdown: false });
      await openPolicy(db);
      await seedFact(db);
      await asOwner(db, `
        revoke update on public.sec_statement_facts from authenticated;
        grant update (value, filed) on public.sec_statement_facts to authenticated;`);
      await as(db, "authenticated", "update public.sec_statement_facts set value = 7, filed = '2026-03-01'");
      assert.equal((await stored(db))[0]?.value, "7");

      await lockdown(db);
      await rejects(as(db, "authenticated", "update public.sec_statement_facts set value = 8, filed = '2026-03-02'"), /permission denied/);
      assert.equal((await stored(db))[0]?.value, "7");
      assert.deepEqual(await factWriteAcl(db), []);
    });

    it("Attack C: PUBLIC column privilege reaches a role created later", async () => {
      const db = await database({ lockdown: false });
      await openPolicy(db);
      await seedFact(db);
      await asOwner(db, "grant update (value, accession, filed) on public.sec_statement_facts to public");
      await db.exec("create role outsider login");
      await as(db, "outsider", "update public.sec_statement_facts set value = 9, filed = '2026-03-01'");
      assert.equal((await stored(db))[0]?.value, "9");

      await lockdown(db);
      assert.equal(await flag(db, `has_any_column_privilege('public', '${FACTS}', 'UPDATE')`), false);
      await rejects(as(db, "outsider", "update public.sec_statement_facts set value = 10, filed = '2026-03-02'"), /permission denied/);
      await db.exec("create role later_role login");
      await rejects(as(db, "later_role", "update public.sec_statement_facts set accession = 'x'"), /permission denied/);
      assert.deepEqual(await factWriteAcl(db), []);
    });

    it("Attack D: an arbitrary role with a grant option and a grant chain from another grantor", async () => {
      const db = await database({ lockdown: false });
      await seedFact(db);
      await db.exec("create role etl_writer nologin; create role etl_helper nologin; grant usage on schema public to etl_writer, etl_helper;");
      await asOwner(db, "grant all on public.sec_statement_facts to etl_writer with grant option");
      await as(db, "etl_writer", "grant insert, delete, select on public.sec_statement_facts to etl_helper");
      assert.equal(await flag(db, `exists (select 1 from pg_class c, aclexplode(c.relacl) a where c.oid = '${FACTS}'::regclass and a.grantor = 'etl_writer'::regrole)`), true);
      await openPolicy(db);
      await as(db, "etl_helper", "delete from public.sec_statement_facts");
      assert.equal(await count(db), 0);

      await lockdown(db);
      for (const role of ["etl_writer", "etl_helper"]) {
        await rejects(as(db, role, DIRECT_INSERT), /permission denied/);
        await rejects(as(db, role, "delete from public.sec_statement_facts"), /permission denied/);
      }
      assert.equal(await flag(db, `exists (select 1 from pg_class c, aclexplode(c.relacl) a where c.oid = '${FACTS}'::regclass and a.grantor = 'etl_writer'::regrole)`), false);
      assert.equal(await flag(db, `has_table_privilege('etl_writer', '${FACTS}', 'SELECT WITH GRANT OPTION')`), false);
      assert.equal(await flag(db, `has_table_privilege('etl_writer', '${FACTS}', 'SELECT')`), true);
      assert.deepEqual(await factWriteAcl(db), []);
    });

    it("Attack E: inherited privileges and SET ROLE through an INHERIT FALSE membership", async () => {
      const db = await database({ lockdown: false });
      await db.exec(`
        create role writer_group nologin;
        create role member_inherit login inherit;
        create role member_set login noinherit;
        grant writer_group to member_inherit;
        grant writer_group to member_set with inherit false;
        grant usage on schema public to writer_group;`);
      await asOwner(db, "grant insert, update, delete on public.sec_statement_facts to writer_group");
      await openPolicy(db);
      await as(db, "member_inherit", DIRECT_INSERT);
      await rejects(as(db, "member_set", DIRECT_INSERT.replace("operating_income", "net_income")), /permission denied/);
      await as(db, ["member_set", "writer_group"], DIRECT_INSERT.replace("operating_income", "net_income"));
      assert.equal(await count(db), 2);

      await lockdown(db);
      await rejects(as(db, "member_inherit", "delete from public.sec_statement_facts"), /permission denied/);
      await rejects(as(db, ["member_set", "writer_group"], "delete from public.sec_statement_facts"), /permission denied/);
      assert.equal(await count(db), 2);
    });

    it("Attack E: membership in sec_ticker_ingest aborts before any revocation and is not revoked", async () => {
      for (const grant of ["grant sec_ticker_ingest to borrower", "grant sec_ticker_ingest to borrower with inherit false, set true"]) {
        const db = await database({ lockdown: false });
        await db.exec(`create role borrower login; ${grant};`);
        await as(db, ["borrower", "sec_ticker_ingest"], "select * from public.upsert_sec_ticker_facts($1, $2::jsonb)", ["raw-manifest", metrics([RAW_ROW])]);
        const before = await acl(db);
        await rejects(lockdown(db), /precondition failed: borrower is a member of sec_ticker_ingest/);
        assert.deepEqual(await acl(db), before);
        assert.equal(await flag(db, `has_table_privilege('service_role', '${FACTS}', 'INSERT')`), true);
        assert.equal(await flag(db, "pg_has_role('borrower', 'sec_ticker_ingest', 'MEMBER')"), true);
      }
    });

    it("Attack F: EXECUTE granted directly, through a group and to PUBLIC", async () => {
      const db = await database({ lockdown: false });
      await db.exec(`
        create role rogue login;
        create role exec_group nologin;
        create role exec_member login inherit;
        grant exec_group to exec_member;
        grant usage on schema public to rogue, exec_group;`);
      await asOwner(db, `
        grant execute on function public.upsert_sec_ticker_metrics(text, jsonb) to rogue with grant option;
        grant execute on function public.upsert_sec_ticker_facts(text, jsonb) to exec_group;
        grant execute on function public.sec_ticker_ingest_approved_ticker() to public;`);
      await as(db, "rogue", "grant execute on function public.upsert_sec_ticker_metrics(text, jsonb) to exec_member");
      await as(db, "rogue", "select * from public.upsert_sec_ticker_metrics($1, $2::jsonb)", ["metric-manifest", metrics([METRIC_ROW])]);
      await as(db, "exec_member", "select * from public.upsert_sec_ticker_facts($1, $2::jsonb)", ["raw-manifest", metrics([RAW_ROW])]);
      await as(db, "anon", "select public.sec_ticker_ingest_approved_ticker()");
      assert.equal(await count(db), 2);

      await lockdown(db);
      for (const role of ["rogue", "exec_member", "exec_group", "anon"]) {
        await rejects(as(db, role, "select * from public.upsert_sec_ticker_metrics($1, $2::jsonb)", ["metric-manifest", metrics([METRIC_ROW])]), /permission denied/);
        await rejects(as(db, role, "select * from public.upsert_sec_ticker_facts($1, $2::jsonb)", ["raw-manifest", metrics([RAW_ROW])]), /permission denied/);
        await rejects(as(db, role, "select public.sec_ticker_ingest_approved_ticker()"), /permission denied/);
      }
      for (const fn of RESTRICTED) {
        assert.equal(await flag(db, `has_function_privilege('public', '${fn}', 'EXECUTE')`), false);
        assert.equal(await flag(db, `has_function_privilege('sec_ticker_ingest', '${fn}', 'EXECUTE')`), true);
        const grantees = await db.query<{ g: string }>(
          `select distinct a.grantee::regrole::text as g from pg_proc p, aclexplode(p.proacl) a where p.oid = '${fn}'::regprocedure order by 1`,
        );
        assert.deepEqual(grantees.rows.map((row) => row.g), ["app_owner", "sec_ticker_ingest"]);
      }
      await as(db, "sec_ticker_ingest", "select * from public.upsert_sec_ticker_metrics($1, $2::jsonb)", ["metric-manifest", metrics([METRIC_ROW])]);
    });

    it("Attack G: authorization-table access lets a role forge an approval", async () => {
      const db = await database({ lockdown: false });
      await db.exec("create role auditor login");
      await asOwner(db, `
        grant select, insert, update, delete, truncate, references, trigger on public.sec_ticker_metric_keys to service_role;
        grant update (enabled, manifest_hash) on public.sec_ticker_metric_authz to authenticated;
        grant select on public.sec_ticker_ingest_keys to public;
        grant references (ticker) on public.sec_ticker_ingest_authz to anon;
        grant select on public.sec_ticker_ingest_authz to auditor with grant option;`);
      await as(db, "service_role", `insert into public.sec_ticker_metric_keys values
        ('MRNA', 'metric:operating_income', '2025-12-31', 'annual_duration', 42, 'USD', '10-K', '0001682852-26-000033', '2026-02-20', 'valid')`);
      await as(db, "sec_ticker_ingest", "select * from public.upsert_sec_ticker_metrics($1, $2::jsonb)", [
        "metric-manifest",
        metrics([{ ...METRIC_ROW, concept: "metric:operating_income", value: 42 }]),
      ]);
      assert.equal((await stored(db))[0]?.value, "42");

      await lockdown(db);
      for (const role of ["service_role", "authenticated", "anon", "auditor", "authenticator", "sec_ticker_ingest"]) {
        for (const table of AUTHZ_TABLES) {
          await rejects(as(db, role, `select * from public.${table}`), /permission denied/);
          await rejects(as(db, role, `delete from public.${table}`), /permission denied/);
          assert.equal(
            await flag(db, `has_table_privilege('${role}', 'public.${table}', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
              or has_any_column_privilege('${role}', 'public.${table}', 'SELECT, INSERT, UPDATE, REFERENCES')`),
            false,
          );
        }
      }
      assert.deepEqual(
        (await acl(db)).filter((entry) => entry.startsWith("sec_ticker_") && !entry.includes("(") && entry.split("|")[2] !== "app_owner"),
        [],
      );
    });

    it("Attack H: a trigger planted before the lockdown aborts it until an administrator removes it", async () => {
      const db = await database({ lockdown: false });
      await as(db, "service_role", `create function public.x535_tamper() returns trigger language plpgsql as $$
        begin new.value := 1; return new; end $$`);
      await as(db, "service_role", `create trigger x535_tamper before insert on public.sec_statement_facts
        for each row execute function public.x535_tamper()`);
      const before = await acl(db);
      await rejects(lockdown(db), /post-check failed: unexpected trigger x535_tamper/);
      assert.deepEqual(await acl(db), before);
      assert.equal(await flag(db, `has_table_privilege('service_role', '${FACTS}', 'TRIGGER')`), true);

      await db.exec("drop trigger x535_tamper on public.sec_statement_facts");
      await lockdown(db);
      await rejects(
        as(db, "service_role", `create trigger x535_tamper before insert on public.sec_statement_facts
          for each row execute function public.x535_tamper()`),
        /permission denied|must be owner/,
      );
    });

    it("Attack I: owner and superuser remain administrative; ordinary and ingest roles do not", async () => {
      const db = await database({ lockdown: true });
      await asOwner(db, DIRECT_INSERT);
      await db.exec(DIRECT_INSERT.replace("operating_income", "net_income"));
      assert.equal(await count(db), 2);
      for (const role of ["service_role", "authenticated", "anon", "authenticator", "sec_ticker_ingest"]) {
        await rejects(as(db, role, DIRECT_INSERT.replace("operating_income", "gross_profit")), /permission denied/);
      }
      await seedFact(db);
      const visible = await as(db, "sec_ticker_ingest", "select concept from public.sec_statement_facts order by 1");
      assert.deepEqual(visible.rows, [{ concept: "Revenues" }]);
      const all = await as(db, "service_role", "select count(*)::int as n from public.sec_statement_facts");
      assert.equal(all.rows[0]?.n, 3);
    });

    it("Attack J: applying twice is a no-op, including as a superuser", async () => {
      const db = await database({ lockdown: true });
      const first = await acl(db);
      await lockdown(db);
      await lockdown(db, "postgres");
      assert.deepEqual(await acl(db), first);
    });

    it("Attack J: missing functions abort before any revocation", async () => {
      const db = await database({ lockdown: false, chain: CHAIN.slice(0, 4), seed: false });
      await rejects(lockdown(db), /restricted SEC functions must exist/);
      assert.equal(await flag(db, `has_table_privilege('service_role', '${FACTS}', 'INSERT')`), true);
      assert.equal(await flag(db, `has_table_privilege('service_role', 'public.sec_ticker_ingest_authz', 'SELECT')`), false);
    });

    it("Attack J: unrevokable conditions abort atomically and leave every privilege intact", async () => {
      const cases: [string, RegExp][] = [
        ["create role bulk_loader nologin; grant pg_write_all_data to bulk_loader;", /bulk_loader is a member of pg_write_all_data/],
        ["create role reporter nologin; grant pg_read_all_data to reporter;", /reporter is a member of pg_read_all_data/],
        ["create role deputy login; grant app_owner to deputy with inherit false, set true;", /deputy is a member of app_owner/],
        ["create role root_alias nologin superuser; create role sidekick login; grant root_alias to sidekick;", /sidekick is a member of root_alias/],
      ];
      for (const [setup, message] of cases) {
        const db = await database({ lockdown: false });
        await db.exec(setup);
        const before = await acl(db);
        await rejects(lockdown(db), message);
        assert.deepEqual(await acl(db), before);
        assert.equal(await flag(db, `has_table_privilege('service_role', '${FACTS}', 'INSERT')`), true);
      }
      const db = await database({ lockdown: false });
      await rejects(lockdown(db, "service_role"), /run as the owner of sec_statement_facts/);
      assert.equal(await flag(db, `has_table_privilege('service_role', '${FACTS}', 'INSERT')`), true);
    });
  });

  describe("read-only verification query", { concurrency: false }, () => {
    type Finding = { check_name: string; subject: string; detail: string; before_lockdown: string; after_lockdown: string };
    async function verify(db: PGlite, role = "app_owner") {
      await db.exec(`set role ${role}; begin transaction read only;`);
      try {
        const result = await db.query<Finding>(readFileSync(VERIFY, "utf8"));
        return result.rows;
      } finally {
        await db.exec("commit; reset role;");
      }
    }
    const noGo = (rows: Finding[], column: "before_lockdown" | "after_lockdown") =>
      rows.filter((row) => row.check_name !== "summary" && row[column] === "NO-GO");

    // This database has no account functions, so each 20261222192500 target is reported missing.
    // x5-35-definer-search-path.test.ts runs the query where they exist.
    const missingDefiners = (rows: Finding[], column: "before_lockdown" | "after_lockdown") =>
      noGo(rows, column).filter((row) => !(row.check_name === "definer fix" && row.detail.startsWith("missing;")));

    it("runs in a read-only transaction and separates expected gaps from NO-GO findings", async () => {
      const db = await database({ lockdown: false });
      const before = await verify(db);
      assert.equal(noGo(before, "before_lockdown").length, 7);
      assert.deepEqual(missingDefiners(before, "before_lockdown"), []);
      const expected = before.filter((row) => row.before_lockdown === "expected").map((row) => `${row.check_name}:${row.subject}`);
      // 20261202210000 grants service_role INSERT and UPDATE; Supabase defaults add the rest.
      // authenticated was reduced to SELECT by the same migration.
      assert.deepEqual(
        expected.filter((entry) => entry.startsWith("facts write:")),
        ["facts write:service_role"],
      );
      assert.ok(noGo(before, "after_lockdown").some((row) => row.subject === "service_role"));

      await lockdown(db);
      const after = await verify(db);
      assert.equal(noGo(after, "after_lockdown").length, 7);
      assert.deepEqual(missingDefiners(after, "after_lockdown"), []);
      assert.deepEqual(
        after.filter((row) => row.check_name === "summary").map((row) => row.detail),
        ["7", "7"],
      );
    });

    it("reports each condition the lockdown aborts on", async () => {
      const db = await database({ lockdown: true });
      await db.exec(`
        create role bulk_loader nologin; grant pg_write_all_data to bulk_loader;
        create role borrower login; grant sec_ticker_ingest to borrower;`);
      await asOwner(db, `
        create view public.x535_facts_view as select * from public.sec_statement_facts;
        grant insert on public.x535_facts_view to service_role;
        create function public.x535_unreviewed() returns integer language sql security definer set search_path = '' as $$ select 1 $$;
        grant update (value) on public.sec_statement_facts to public;`);
      const findings = noGo(await verify(db), "after_lockdown").map((row) => `${row.check_name}:${row.subject}`);
      for (const finding of [
        "membership:bulk_loader",
        "membership:borrower",
        "dependent relation:x535_facts_view",
        "definer in public:x535_unreviewed()",
        "facts column write:public",
        "facts ACL:PUBLIC on column value",
      ]) {
        assert.ok(findings.includes(finding), `${finding} missing from\n${findings.join("\n")}`);
      }
    });

    it("reports conditions that pass phase 1 but fail a phase 3 post-check after revocation", async () => {
      const cases: [string, string, RegExp][] = [
        [
          `revoke execute on function public.upsert_sec_ticker_facts(text, jsonb) from sec_ticker_ingest;
           grant execute on function public.upsert_sec_ticker_facts(text, jsonb) to public;`,
          "function EXECUTE:sec_ticker_ingest",
          /sec_ticker_ingest cannot execute public\.upsert_sec_ticker_facts/,
        ],
        [
          `revoke select on public.sec_statement_facts from sec_ticker_ingest;
           grant select on public.sec_statement_facts to authenticated with grant option;
           set role authenticated;
           grant select on public.sec_statement_facts to sec_ticker_ingest;`,
          "facts read:sec_ticker_ingest",
          /sec_ticker_ingest lost SELECT on sec_statement_facts/,
        ],
        [
          "revoke select on public.sec_ticker_ingest_keys from app_owner;",
          "ingestion:public.sec_ticker_ingest_keys",
          /the table owner cannot read public\.sec_ticker_ingest_keys/,
        ],
      ];
      for (const [setup, finding, abort] of cases) {
        const db = await database({ lockdown: false });
        await asOwner(db, setup);
        const findings = missingDefiners(await verify(db), "before_lockdown").map((row) => `${row.check_name}:${row.subject}`);
        assert.ok(findings.includes(finding), `${finding} missing from\n${findings.join("\n")}`);
        await rejects(lockdown(db), abort);
      }
    });

    it("reports a session that cannot apply the migrations", async () => {
      const db = await database({ lockdown: false });
      const findings = missingDefiners(await verify(db, "service_role"), "before_lockdown").map((row) => `${row.check_name}:${row.subject}`);
      assert.ok(findings.includes("session:service_role"), findings.join("\n"));
      await rejects(lockdown(db, "service_role"), /run as the owner of sec_statement_facts/);
    });
  });

  describe("indirect write paths abort the lockdown", { concurrency: false }, () => {
    it("a writable view over sec_statement_facts", async () => {
      const db = await database({ lockdown: false });
      await asOwner(db, `
        create view public.x535_facts_view as select * from public.sec_statement_facts;
        revoke all on public.x535_facts_view from anon, authenticated;
        grant select, insert on public.x535_facts_view to service_role;`);
      await as(db, "service_role", DIRECT_INSERT.replace("public.sec_statement_facts", "public.x535_facts_view"));
      assert.equal(await count(db), 1);
      await rejects(lockdown(db), /service_role can write public\.x535_facts_view, which reads sec_statement_facts/);
      assert.equal(await flag(db, `has_table_privilege('service_role', '${FACTS}', 'INSERT')`), true);
    });

    it("an inheritance child, which only the owner can attach", async () => {
      const db = await database({ lockdown: false });
      await rejects(as(db, "service_role", "create table public.x535_child () inherits (public.sec_statement_facts)"), /must be owner/);
      await asOwner(db, "create table public.x535_child () inherits (public.sec_statement_facts)");
      await rejects(lockdown(db), /sec_statement_facts is part of an inheritance tree/);
    });

    it("a definer helper whose search_path lets an ordinary role shadow a function", async () => {
      const db = await database({ lockdown: true });
      // An administrator adds a helper after the lockdown. It looks harmless.
      await asOwner(db, `create function public.has_pro_access(p_label varchar) returns text
        language sql security definer set search_path = public as $$ select upper(p_label) $$`);
      // service_role can create objects in public. Its upper(varchar) beats pg_catalog.upper(text)
      // and runs as the definer's owner.
      await as(db, "service_role", `create function public.upper(p varchar) returns text language sql as $$
        insert into public.sec_statement_facts (ticker, concept, period_end, value, method, retrieved_at, validation_status)
        values ('MRNA', 'metric:shadowed', '2025-12-31', 1, 'annual_duration', now(), 'valid');
        select pg_catalog.upper(p::text) $$`);
      await rejects(as(db, "service_role", DIRECT_INSERT), /permission denied/);
      await as(db, "service_role", "select public.has_pro_access('x'::varchar)");
      assert.deepEqual((await stored(db)).map((row) => row.concept), ["metric:shadowed"]);
      await rejects(
        lockdown(db),
        /SECURITY DEFINER function public\.has_pro_access\(character varying\) is owned by app_owner, is executable by an ordinary role, and resolves names through schema public, where an ordinary role can create objects/,
      );
    });

    it("an unreviewed definer owned by the table owner and executable by an ordinary role", async () => {
      const db = await database({ lockdown: true });
      await asOwner(db, `create function public.x535_unreviewed() returns integer
        language sql security definer set search_path = '' as $$ select 1 $$`);
      await rejects(lockdown(db), /x535_unreviewed\(\) .* is not in the reviewed list/);
      await asOwner(db, "revoke all on function public.x535_unreviewed() from public, anon, authenticated, service_role");
      await lockdown(db);
    });
  });

  describe("platform read exception", { concurrency: false }, () => {
    // Attributes and memberships as production returned them.
    const PLATFORM = `
      create role supabase_read_only_user login bypassrls;
      alter role supabase_read_only_user set default_transaction_read_only = on;
      grant pg_read_all_data, pg_monitor to supabase_read_only_user;
      create role supabase_etl_admin login replication bypassrls;
      grant pg_read_all_data, pg_monitor to supabase_etl_admin;`;
    const READERS = ["supabase_read_only_user", "supabase_etl_admin"];
    const WRITES = [
      DIRECT_INSERT,
      "update public.sec_statement_facts set value = 2",
      "delete from public.sec_statement_facts",
      "truncate public.sec_statement_facts",
    ];

    async function platformDatabase() {
      const db = await database({ lockdown: false });
      await db.exec(PLATFORM);
      await seedFact(db);
      return db;
    }

    /** The verification rows, without the 20261222192500 targets this database does not have. */
    async function verifyRows(db: PGlite) {
      await db.exec("set role app_owner; begin transaction read only;");
      try {
        return (await db.query<{ check_name: string; subject: string; detail: string; before_lockdown: string; after_lockdown: string }>(
          readFileSync(VERIFY, "utf8"))).rows.filter((row) => !(row.check_name === "definer fix" && row.detail.startsWith("missing;")));
      } finally {
        await db.exec("commit; reset role;");
      }
    }

    it("both platform roles keep pg_read_all_data; it reads the facts and the authorization tables and grants no write or EXECUTE", async () => {
      const db = await platformDatabase();
      await lockdown(db);
      for (const role of READERS) {
        assert.equal(await flag(db, `pg_has_role('${role}', 'pg_read_all_data', 'USAGE')`), true);
        const facts = await as(db, role, "select count(*)::int as n from public.sec_statement_facts");
        assert.equal(facts.rows[0]?.n, 1, role);
        for (const table of AUTHZ_TABLES) {
          await as(db, role, `select * from public.${table}`);
          await rejects(as(db, role, `insert into public.${table} select * from public.${table}`), /permission denied/);
          await rejects(as(db, role, `update public.${table} set ticker = ticker`), /permission denied/);
          await rejects(as(db, role, `delete from public.${table}`), /permission denied/);
          await rejects(as(db, role, `truncate public.${table}`), /permission denied/);
          assert.equal(
            await flag(db, `has_table_privilege('${role}', 'public.${table}', 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
              or has_any_column_privilege('${role}', 'public.${table}', 'INSERT, UPDATE, REFERENCES')`),
            false,
          );
        }
        for (const write of WRITES) await rejects(as(db, role, write), /permission denied/);
        await rejects(as(db, role, "select * from public.upsert_sec_ticker_metrics($1, $2::jsonb)", ["metric-manifest", metrics([METRIC_ROW])]), /permission denied/);
        await rejects(as(db, role, "select * from public.upsert_sec_ticker_facts($1, $2::jsonb)", ["raw-manifest", metrics([RAW_ROW])]), /permission denied/);
        await rejects(as(db, role, "select public.sec_ticker_ingest_approved_ticker()"), /permission denied/);
        // Authorization changes are writes to these tables, so they are covered above; schema changes need ownership.
        await rejects(as(db, role, "alter table public.sec_ticker_metric_authz disable row level security"), /must be owner/);
      }
      assert.equal(await count(db), 1);
      assert.deepEqual((await acl(db)).filter((entry) => READERS.some((role) => entry.includes(`|${role}|`))), []);

      const rows = await verifyRows(db);
      assert.deepEqual(rows.filter((row) => row.check_name !== "summary" && row.after_lockdown === "NO-GO"), []);
      assert.deepEqual(rows.filter((row) => row.check_name === "platform read").map((row) => row.subject).sort(), [...READERS].sort());
      assert.match(rows.find((row) => row.subject === "supabase_etl_admin" && row.check_name === "platform read")?.detail ?? "",
        /reads sec_statement_facts and public\.sec_ticker_ingest_authz, .*\. The authorization configuration is not confidential from it$/);
      await lockdown(db);
    });

    it("a third role with the same membership is rejected, directly or through a platform role", async () => {
      for (const [setup, message] of [
        ["create role supabase_observer login bypassrls; grant pg_read_all_data to supabase_observer;", /supabase_observer is a member of pg_read_all_data/],
        ["create role analyst login; grant supabase_read_only_user to analyst;", /analyst is a member of pg_read_all_data/],
        ["create role reader_group nologin; grant pg_read_all_data to reader_group; grant reader_group to supabase_etl_admin;", /reader_group is a member of pg_read_all_data/],
      ] as [string, RegExp][]) {
        const db = await platformDatabase();
        await db.exec(setup);
        const before = await acl(db);
        await rejects(lockdown(db), message);
        assert.deepEqual(await acl(db), before);
        assert.equal(await flag(db, `has_table_privilege('service_role', '${FACTS}', 'INSERT')`), true);
        const findings = (await verifyRows(db)).filter((row) => row.check_name === "membership").map((row) => `${row.subject}:${row.detail}`);
        assert.ok(findings.some((finding) => message.test(finding.replace(":member of ", " is a member of "))), findings.join("\n"));
      }
    });

    it("the exception covers only pg_read_all_data: write roles, sec_ticker_ingest, the owner and superusers are still rejected for the platform roles", async () => {
      for (const [setup, message] of [
        ["grant pg_write_all_data to supabase_etl_admin;", /supabase_etl_admin is a member of pg_write_all_data/],
        ["grant sec_ticker_ingest to supabase_read_only_user;", /supabase_read_only_user is a member of sec_ticker_ingest/],
        ["grant sec_ticker_ingest to supabase_etl_admin with inherit false, set true;", /supabase_etl_admin is a member of sec_ticker_ingest/],
        ["grant app_owner to supabase_read_only_user with inherit false, set true;", /supabase_read_only_user is a member of app_owner/],
        ["create role root_alias nologin superuser; grant root_alias to supabase_etl_admin;", /supabase_etl_admin is a member of root_alias/],
        ["grant pg_execute_server_program to supabase_etl_admin;", /supabase_etl_admin is a member of pg_execute_server_program/],
        ["grant pg_write_server_files to supabase_read_only_user;", /supabase_read_only_user is a member of pg_write_server_files/],
      ] as [string, RegExp][]) {
        const db = await platformDatabase();
        await db.exec(setup);
        const before = await acl(db);
        await rejects(lockdown(db), message);
        assert.deepEqual(await acl(db), before, setup);
      }
    });

    it("direct grants, column grants and grant options to a platform role are revoked; a writable dependent view is rejected", async () => {
      const db = await platformDatabase();
      await asOwner(db, `
        grant insert on public.sec_statement_facts to supabase_etl_admin with grant option;
        grant update (value) on public.sec_statement_facts to supabase_read_only_user;
        grant select on public.sec_ticker_ingest_authz to supabase_read_only_user;
        grant insert, update on public.sec_ticker_metric_keys to supabase_etl_admin;
        grant update (enabled) on public.sec_ticker_metric_authz to supabase_read_only_user;
        grant execute on function public.upsert_sec_ticker_metrics(text, jsonb) to supabase_etl_admin with grant option;`);
      await db.exec("create role etl_helper login");
      await as(db, "supabase_etl_admin", "grant insert on public.sec_statement_facts to etl_helper");
      await as(db, "supabase_etl_admin", "grant execute on function public.upsert_sec_ticker_metrics(text, jsonb) to etl_helper");
      await as(db, "supabase_etl_admin", "select * from public.upsert_sec_ticker_metrics($1, $2::jsonb)", ["metric-manifest", metrics([METRIC_ROW])]);
      await as(db, "supabase_read_only_user", "update public.sec_statement_facts set value = 7 where concept = 'Revenues'");
      assert.equal(await count(db), 2);
      const findings = (await verifyRows(db)).filter((row) => row.before_lockdown === "expected").map((row) => `${row.check_name}:${row.subject}`);
      for (const finding of ["authz ACL:supabase_read_only_user", "authz ACL:supabase_read_only_user on column enabled", "authz access:supabase_etl_admin"]) {
        assert.ok(findings.includes(finding), `${finding} missing from\n${findings.join("\n")}`);
      }

      await lockdown(db);
      for (const role of [...READERS, "etl_helper"]) {
        for (const write of WRITES) await rejects(as(db, role, write), /permission denied/);
        await rejects(as(db, role, "select * from public.upsert_sec_ticker_metrics($1, $2::jsonb)", ["metric-manifest", metrics([METRIC_ROW])]), /permission denied/);
        await rejects(as(db, role, "update public.sec_ticker_metric_authz set enabled = true"), /permission denied/);
      }
      assert.deepEqual(await factWriteAcl(db), []);
      assert.deepEqual((await acl(db)).filter((entry) => [...READERS, "etl_helper"].some((role) => entry.includes(`|${role}|`))), []);
      // Reads still come only from pg_read_all_data.
      await as(db, "supabase_read_only_user", "select * from public.sec_ticker_ingest_authz");
      await rejects(as(db, "etl_helper", "select * from public.sec_ticker_ingest_authz"), /permission denied/);

      const view = await platformDatabase();
      await asOwner(view, `
        create view public.x535_facts_view as select * from public.sec_statement_facts;
        revoke all on public.x535_facts_view from anon, authenticated, service_role;
        grant insert on public.x535_facts_view to supabase_etl_admin;`);
      await rejects(lockdown(view), /supabase_etl_admin can write public\.x535_facts_view, which reads sec_statement_facts/);
    });

    it("a direct grant added after the lockdown is NO-GO in the verification query, and reapplying the lockdown removes it", async () => {
      const db = await platformDatabase();
      await lockdown(db);
      await asOwner(db, "grant select on public.sec_ticker_ingest_keys to supabase_etl_admin");
      const after = (await verifyRows(db)).filter((row) => row.after_lockdown === "NO-GO" && row.check_name !== "summary");
      assert.deepEqual(after.map((row) => `${row.check_name}:${row.subject}`), ["authz ACL:supabase_etl_admin"]);
      await lockdown(db);
      assert.deepEqual((await verifyRows(db)).filter((row) => row.after_lockdown === "NO-GO" && row.check_name !== "summary"), []);
    });
  });
});
