import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS = path.join(process.cwd(), "supabase", "migrations");
const CHAIN = [
  "20261126090000_score_snapshots.sql",
  "20261128010000_score_methodology_3.sql",
  "20261222192000_x535_score_snapshots_publication.sql",
];
const PRIVILEGES = "20261222194000_x535_score_snapshots_service_role_privileges.sql";
const TABLE = "public.score_snapshots";
const ALL = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", "MAINTAIN"];

// app_owner stands in for postgres. Its default privileges in schema public match
// production: TRUNCATE, REFERENCES, TRIGGER and MAINTAIN for the three API roles.
const BOOTSTRAP = `
  create role anon nologin noinherit;
  create role authenticated nologin noinherit;
  create role service_role nologin noinherit bypassrls;
  create role app_owner login createrole;
  grant usage, create on schema public to app_owner;
  grant usage on schema public to anon, authenticated, service_role;
  alter default privileges for role app_owner in schema public
    grant truncate, references, trigger, maintain on tables to anon, authenticated, service_role;
`;

const SNAPSHOT_ROW = `insert into public.score_snapshots (symbol, as_of, methodology_version, industry_group, score)
  values ('MRNA', '2026-12-23', '4', 'general', 41)
  on conflict (symbol, as_of, methodology_version) do update set score = excluded.score`;

function migration(file: string) {
  return readFileSync(path.join(MIGRATIONS, file), "utf8");
}

async function asOwner(db: PGlite, sql: string) {
  await db.exec(`set role app_owner;\n${sql}\n;reset role;`);
}

async function database() {
  const db = new PGlite();
  await db.exec(BOOTSTRAP);
  for (const file of CHAIN) await asOwner(db, migration(file));
  return db;
}

async function as(db: PGlite, role: string, sql: string) {
  await db.exec("begin");
  try {
    await db.exec(`set local role ${role}`);
    const result = await db.query<Record<string, unknown>>(sql);
    await db.exec("commit");
    return result;
  } catch (error) {
    await db.exec("rollback");
    throw error;
  }
}

/** Direct table ACL entries as grantee=privileges. */
async function acl(db: PGlite) {
  const result = await db.query<{ entry: string }>(`
    select a.grantee::regrole::text || '=' || string_agg(a.privilege_type, ',' order by a.privilege_type) as entry
    from pg_class c, aclexplode(c.relacl) a
    where c.oid = '${TABLE}'::regclass
    group by a.grantee order by 1`);
  return result.rows.map((row) => row.entry);
}

/** Privileges each role holds, including through PUBLIC and memberships. */
async function effective(db: PGlite, role: string) {
  const held: string[] = [];
  for (const privilege of ALL) {
    const result = await db.query<{ v: boolean }>(`select has_table_privilege($1, '${TABLE}', $2) as v`, [role, privilege]);
    if (result.rows[0]?.v) held.push(privilege);
  }
  return held;
}

/** Columns, constraints, policies, RLS flags, default ACLs, memberships and rows. */
async function shape(db: PGlite) {
  const result = await db.query<{ item: string }>(`
    select 'column ' || attname || ' ' || format_type(atttypid, atttypmod) || ' ' || attnotnull || ' ' || coalesce(attacl::text, '') as item
      from pg_attribute where attrelid = '${TABLE}'::regclass and attnum > 0 and not attisdropped
    union all select 'constraint ' || conname || ' ' || pg_get_constraintdef(oid) from pg_constraint where conrelid = '${TABLE}'::regclass
    union all select 'policy ' || policyname || ' ' || cmd || ' ' || roles::text || ' ' || coalesce(qual, '') from pg_policies where tablename = 'score_snapshots'
    union all select 'rls ' || relrowsecurity || ' ' || relforcerowsecurity from pg_class where oid = '${TABLE}'::regclass
    union all select 'default acl ' || defaclobjtype::text || ' ' || defaclacl::text from pg_default_acl
    union all select 'member ' || roleid::regrole || ' ' || member::regrole from pg_auth_members
    union all select 'row ' || symbol || ' ' || score from public.score_snapshots
    order by 1`);
  return result.rows.map((row) => row.item);
}

async function rejects(promise: Promise<unknown>, pattern: RegExp) {
  await assert.rejects(promise, (error: unknown) => {
    assert.match(error instanceof Error ? error.message : String(error), pattern);
    return true;
  });
}

describe("X5.35 score_snapshots service_role privileges", { concurrency: false }, () => {
  it("reproduces the production ACL before the migration", async () => {
    const db = await database();
    assert.deepEqual(await acl(db), [
      "anon=SELECT",
      "app_owner=DELETE,INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE",
      "authenticated=SELECT",
      "service_role=INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE",
    ]);
  });

  it("leaves service_role with SELECT, INSERT and UPDATE, directly and effectively", async () => {
    const db = await database();
    await asOwner(db, migration(PRIVILEGES));
    assert.deepEqual(await acl(db), [
      "anon=SELECT",
      "app_owner=DELETE,INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE",
      "authenticated=SELECT",
      "service_role=INSERT,SELECT,UPDATE",
    ]);
    assert.deepEqual(await effective(db, "service_role"), ["SELECT", "INSERT", "UPDATE"]);
    assert.deepEqual(await effective(db, "anon"), ["SELECT"]);
    assert.deepEqual(await effective(db, "authenticated"), ["SELECT"]);
  });

  it("keeps the publisher upsert working and refuses the revoked operations", async () => {
    const db = await database();
    await asOwner(db, migration(PRIVILEGES));
    await as(db, "service_role", SNAPSHOT_ROW);
    await as(db, "service_role", SNAPSHOT_ROW.replace("41)", "42)"));
    const rows = await db.query<{ score: number }>("select score from public.score_snapshots");
    assert.deepEqual(rows.rows, [{ score: 42 }]);
    await rejects(as(db, "service_role", "truncate public.score_snapshots"), /permission denied/);
    await rejects(as(db, "service_role", "delete from public.score_snapshots"), /permission denied/);
    await asOwner(db, "create function public.x535_noop() returns trigger language plpgsql as $$ begin return new; end $$");
    await rejects(
      as(db, "service_role", "create trigger x535_noop before insert on public.score_snapshots for each row execute function public.x535_noop()"),
      /permission denied/,
    );
    await rejects(as(db, "anon", SNAPSHOT_ROW), /permission denied/);
    await rejects(as(db, "authenticated", SNAPSHOT_ROW), /permission denied/);
  });

  it("changes no schema, data, RLS, policy, default privilege or membership, and reruns as a no-op", async () => {
    const db = await database();
    await asOwner(db, SNAPSHOT_ROW);
    const before = await shape(db);
    await asOwner(db, migration(PRIVILEGES));
    const once = await acl(db);
    assert.deepEqual(await shape(db), before);
    await asOwner(db, migration(PRIVILEGES));
    assert.deepEqual(await acl(db), once);
    assert.deepEqual(await shape(db), before);
  });

  it("does not change other tables, and default privileges still grant the four on new tables", async () => {
    const db = await database();
    await asOwner(db, "create table public.x535_other (id int)");
    const other = await db.query<{ v: string }>("select relacl::text as v from pg_class where oid = 'public.x535_other'::regclass");
    await asOwner(db, migration(PRIVILEGES));
    const after = await db.query<{ v: string }>("select relacl::text as v from pg_class where oid = 'public.x535_other'::regclass");
    assert.deepEqual(after.rows, other.rows);
    await asOwner(db, "create table public.x535_future (id int)");
    const future = await db.query<{ v: string }>("select relacl::text as v from pg_class where oid = 'public.x535_future'::regclass");
    assert.match(future.rows[0]?.v ?? "", /service_role=Dxtm\/app_owner/);
  });

  it("fails closed when service_role lacks a required privilege or holds DELETE", async () => {
    const missing = await database();
    await asOwner(missing, "revoke insert on public.score_snapshots from service_role");
    await rejects(asOwner(missing, migration(PRIVILEGES)), /must keep SELECT, INSERT and UPDATE/);

    const extra = await database();
    await asOwner(extra, "grant delete on public.score_snapshots to service_role");
    await rejects(asOwner(extra, migration(PRIVILEGES)), /still holds DELETE/);

    const viaPublic = await database();
    await asOwner(viaPublic, "grant truncate on public.score_snapshots to public");
    await rejects(asOwner(viaPublic, migration(PRIVILEGES)), /still holds TRUNCATE/);
  });

  it("only revokes from service_role on score_snapshots", () => {
    const sql = migration(PRIVILEGES).replace(/--.*$/gm, "");
    assert.doesNotMatch(sql, /\bgrant\b/i);
    assert.doesNotMatch(sql, /alter\s+default\s+privileges/i);
    assert.doesNotMatch(sql, /\b(alter|create|drop)\s+(role|table|policy|function)\b/i);
    assert.doesNotMatch(sql, /\b(insert|update|delete)\s+(into|from)?\s*public\./i);
    const revokes = sql.match(/revoke[^;']*/gi) ?? [];
    assert.equal(revokes.length, 2);
    for (const revoke of revokes) assert.match(revoke, /on table public\.score_snapshots from service_role$/);
    assert.match(revokes[0] ?? "", /^revoke truncate, references, trigger on table/);
    assert.match(revokes[1] ?? "", /^revoke maintain on table/);
  });
});
