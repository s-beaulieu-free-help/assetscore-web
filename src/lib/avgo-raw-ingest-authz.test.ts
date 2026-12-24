import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS = path.join(process.cwd(), "supabase", "migrations");
const MANUAL = path.join(process.cwd(), "supabase", "manual");
const DISABLE = readFileSync(path.join(MANUAL, "avgo_raw_ingest_authz_disable.sql"), "utf8");
const MANIFEST = "a7af75b056fa1b9b255f9fe449939fa5fc789982ba0dee89dfb3151e33b14445";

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

const AVGO_FACT = {
  ticker: "AVGO",
  concept: "Revenues",
  period_end: "2025-11-02",
  method: "annual_fact",
  value: 63887000000,
  unit: "USD",
  form: "10-K",
  accession: "0001730168-25-000121",
  filed: "2025-12-18",
  validation_status: "valid",
};

async function production() {
  const db = new PGlite();
  await db.exec(BOOTSTRAP);
  for (const file of [
    "20261202210000_validated_market_data.sql",
    "20261202220000_ingestion_guards.sql",
    "20261218120000_keep_newer_sec_fact_equal_filed.sql",
    "20261219010000_sec_ticker_ingest_identity.sql",
    "20261222190000_x535_metric_write_authz.sql",
    "20261222193000_x535_sec_statement_facts_write_lockdown.sql",
  ]) {
    await db.exec(`set role app_owner;\n${readFileSync(path.join(MIGRATIONS, file), "utf8")}\nreset role;`);
  }
  await db.exec(`
    insert into public.sec_ticker_ingest_authz values
      ('ORCL', '0001341439', '2026-12-15', '2025-11-30', '2026-11-30', 'orcl-manifest', false),
      ('ACN', '0001467373', '2026-12-17', '2025-11-30', '2026-11-30', 'acn-manifest', false),
      ('AVGO', '0001730168', '2026-12-16', '2024-11-03', '2026-11-01', '${MANIFEST}', true);
    insert into public.sec_ticker_ingest_keys
      select 'AVGO', 'concept_' || n, date '2025-11-02', 'annual_fact' from generate_series(1, 55) as n;
    insert into public.sec_ticker_ingest_keys values ('AVGO', 'Revenues', '2025-11-02', 'annual_fact');
    insert into public.sec_ticker_metric_authz values
      ('MRNA', '0001682852', '2026-11-06', '2024-12-31', '2026-09-30', 'mrna-metric', false);
    insert into public.sec_statement_facts (ticker, concept, period_end, value, method, unit, form, accession, filed, retrieved_at, validation_status)
      values ('AVGO', 'Revenues', '2025-11-02', 63887000000, 'annual_fact', 'USD', '10-K', '0001730168-25-000121', '2025-12-18', now(), 'valid'),
             ('ACN', 'Revenues', '2026-08-31', 1, 'quarterly_fact', 'USD', '10-Q', '0001467373-26-000001', '2026-09-30', now(), 'valid');
  `);
  return db;
}

async function asIngest(db: PGlite, sql: string, params: unknown[] = []) {
  await db.exec("begin");
  try {
    await db.exec("set local role sec_ticker_ingest");
    const result = await db.query<Record<string, unknown>>(sql, params);
    await db.exec("commit");
    return result;
  } catch (error) {
    await db.exec("rollback");
    throw error;
  }
}

async function authz(db: PGlite) {
  const result = await db.query<{ ticker: string; enabled: boolean; row: string }>(
    "select ticker, enabled, a::text as row from public.sec_ticker_ingest_authz as a order by ticker",
  );
  return result.rows;
}

async function fingerprint(db: PGlite, sql: string) {
  const result = await db.query<{ v: string }>(
    `select count(*)::text || ' / ' || coalesce(sum(hashtextextended(t::text, 0)::numeric), 0)::text as v from (${sql}) as t`,
  );
  return result.rows[0]?.v;
}

async function upsertAvgo(db: PGlite) {
  return asIngest(db, "select * from public.upsert_sec_ticker_facts($1, $2::jsonb)", [MANIFEST, JSON.stringify([AVGO_FACT])]);
}

describe("AVGO raw-fact authorization cleanup", { concurrency: false }, () => {
  let db: PGlite;

  before(async () => {
    db = await production();
  });

  after(async () => {
    await db?.close();
  });

  it("starts with AVGO as the enabled raw-ingest authorization, as production does", async () => {
    assert.equal((await asIngest(db, "select public.sec_ticker_ingest_approved_ticker() as t")).rows[0]?.t, "AVGO");
    assert.equal((await asIngest(db, "select count(*)::int as n from public.sec_statement_facts")).rows[0]?.n, 1);
    assert.equal((await upsertAvgo(db)).rows.length, 1);
  });

  it("disables only AVGO, keeps its row and keys, and leaves every fact unchanged", async () => {
    const before = await authz(db);
    const factsBefore = await fingerprint(db, "select * from public.sec_statement_facts");
    const keysBefore = await fingerprint(db, "select * from public.sec_ticker_ingest_keys");
    const metricBefore = await fingerprint(db, "select * from public.sec_ticker_metric_authz");

    const results = await db.exec(DISABLE);
    const shown = results.at(-1)?.rows as { ticker: string; enabled: boolean }[];
    assert.deepEqual(shown.map((row) => `${row.ticker}:${row.enabled}`), ["ACN:false", "AVGO:false", "ORCL:false"]);

    const after = await authz(db);
    for (const row of after) {
      const previous = before.find((item) => item.ticker === row.ticker);
      if (row.ticker === "AVGO") {
        assert.equal(previous?.row.replace(/,t\)$/, ",f)"), row.row);
      } else {
        assert.equal(row.row, previous?.row);
      }
    }
    assert.equal(await fingerprint(db, "select * from public.sec_statement_facts"), factsBefore);
    assert.equal(await fingerprint(db, "select * from public.sec_ticker_ingest_keys"), keysBefore);
    assert.equal(await fingerprint(db, "select * from public.sec_ticker_metric_authz"), metricBefore);
  });

  it("leaves AVGO unauthorized: no approved ticker, no readable facts, no raw-fact write", async () => {
    assert.equal((await asIngest(db, "select public.sec_ticker_ingest_approved_ticker() as t")).rows[0]?.t, null);
    assert.equal((await asIngest(db, "select count(*)::int as n from public.sec_statement_facts")).rows[0]?.n, 0);
    await assert.rejects(upsertAvgo(db), /exactly one enabled ingest authorization is required/);
  });

  it("is a no-op guard on rerun: it refuses because nothing is enabled, and changes nothing", async () => {
    const before = await authz(db);
    await assert.rejects(db.exec(DISABLE), /expected exactly one enabled raw-ingest authorization/);
    await db.exec("rollback");
    assert.deepEqual(await authz(db), before);
  });

  it("can be reversed only through the established process of enabling the exact AVGO scope", async () => {
    await db.exec(`update public.sec_ticker_ingest_authz set enabled = true
      where ticker = 'AVGO' and cik = '0001730168' and filing_cutoff = date '2026-12-16'
        and period_min = date '2024-11-03' and period_max = date '2026-11-01' and manifest_hash = '${MANIFEST}'`);
    assert.equal((await asIngest(db, "select public.sec_ticker_ingest_approved_ticker() as t")).rows[0]?.t, "AVGO");
    await db.exec("update public.sec_ticker_ingest_authz set enabled = false where ticker = 'AVGO'");
  });
});

describe("AVGO raw-fact authorization cleanup refuses any unexpected state", { concurrency: false }, () => {
  const cases: [string, string, RegExp][] = [
    ["another ticker is enabled", "update public.sec_ticker_ingest_authz set enabled = (ticker = 'ACN')", /AVGO raw-ingest authorization is not the enabled row/],
    ["the manifest differs", "update public.sec_ticker_ingest_authz set manifest_hash = 'other' where ticker = 'AVGO'", /does not match the X5.24 scope/],
    ["the period range differs", "update public.sec_ticker_ingest_authz set period_max = date '2026-11-02' where ticker = 'AVGO'", /does not match the X5.24 scope/],
    ["an AVGO key is missing", "delete from public.sec_ticker_ingest_keys where ticker = 'AVGO' and concept = 'concept_1'", /not the 56 X5.24 keys/],
  ];

  for (const [name, change, pattern] of cases) {
    it(`refuses and changes nothing when ${name}`, async () => {
      const db = await production();
      try {
        await db.exec(change);
        const before = await authz(db);
        await assert.rejects(db.exec(DISABLE), pattern);
        await db.exec("rollback");
        assert.deepEqual(await authz(db), before);
      } finally {
        await db.close();
      }
    });
  }
});

describe("AVGO raw-fact authorization cleanup files", () => {
  it("touches only sec_ticker_ingest_authz.enabled for AVGO, with no grant, role, ACL or migration change", () => {
    const sql = DISABLE.replace(/--.*$/gm, "");
    assert.doesNotMatch(sql, /\b(grant|revoke|alter|create|drop|delete|truncate|insert)\b/i);
    const updates = sql.match(/update\s+\S+/gi) ?? [];
    assert.deepEqual(updates, ["update public.sec_ticker_ingest_authz"]);
    assert.match(sql, /set enabled = false where ticker = 'AVGO' and enabled/);
    assert.doesNotMatch(sql, /sec_ticker_metric|sec_statement_facts\b/);
  });

  it("keeps the state query read-only", () => {
    const sql = readFileSync(path.join(MANUAL, "avgo_raw_ingest_authz_state.sql"), "utf8").replace(/--.*$/gm, "");
    assert.doesNotMatch(sql, /\b(insert|update|delete|truncate|grant|revoke|alter|create|drop)\b/i);
  });
});
