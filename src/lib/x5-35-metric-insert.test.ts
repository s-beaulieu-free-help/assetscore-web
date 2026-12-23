import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  X535_APPROVED_METRICS,
  X535_METRIC_TICKERS,
  x535AuthorizationSql,
  x535CandidateRows,
  x535ManifestHash,
  type X535MetricCandidate,
} from "./x5-35-release";

const ROOT = process.cwd();
const MIGRATIONS = path.join(ROOT, "supabase", "migrations");
const MANUAL = path.join(ROOT, "supabase", "manual");
const CHAIN = [
  "20261202210000_validated_market_data.sql",
  "20261202220000_ingestion_guards.sql",
  "20261218120000_keep_newer_sec_fact_equal_filed.sql",
  "20261219010000_sec_ticker_ingest_identity.sql",
  "20261222190000_x535_metric_write_authz.sql",
  "20261222192000_x535_score_snapshots_publication.sql",
  "20261222193000_x535_sec_statement_facts_write_lockdown.sql",
];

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

const FORMS: Record<string, string> = {
  "0001682852-26-000033": "10-K",
  "0001682852-26-000197": "10-Q",
  "0001666700-26-000013": "10-K",
  "0001666700-26-000060": "10-Q",
  "0001628280-26-007697": "10-K",
  "0001628280-26-071470": "10-Q",
};

const CANDIDATES: X535MetricCandidate[] = X535_APPROVED_METRICS.map((row) => ({
  ...row,
  unit: /growth|margin/.test(row.concept) ? "ratio" : "USD",
  form: FORMS[row.accession] ?? null,
}));

const EXISTING = [
  ["MRNA", "metric:operating_cash_flow", "2025-12-31", "same_period_as_revenue", -1873000000, "0001682852-26-000033", "2026-02-20"],
  ["CPT", "metric:operating_cash_flow", "2025-12-31", "same_period_as_revenue", 826621000, "0001628280-26-007697", "2026-02-12"],
  ["DD", "metric:annual_revenue", "2024-12-31", "annual_duration", 12386000000, "0001666700-25-000010", "2025-02-14"],
  ["GS", "metric:annual_revenue", "2025-12-31", "annual_duration", 53500000000, "0000886982-26-000010", "2026-02-25"],
] as const;

function manual(file: string) {
  return readFileSync(path.join(MANUAL, file), "utf8");
}

async function asOwner(db: PGlite, sql: string) {
  await db.exec(`set role app_owner;\n${sql}\n;reset role;`);
}

async function ownerQuery<T>(db: PGlite, sql: string) {
  await db.exec("set role app_owner");
  try {
    return (await db.query<T>(sql)).rows;
  } finally {
    await db.exec("reset role");
  }
}

async function insertAs(db: PGlite, ticker: (typeof X535_METRIC_TICKERS)[number]) {
  await db.exec("begin");
  try {
    await db.exec("set local role sec_ticker_ingest");
    const result = await db.query<{ concept: string }>("select concept from public.upsert_sec_ticker_metrics($1, $2::jsonb)", [
      x535ManifestHash(ticker, CANDIDATES),
      JSON.stringify(x535CandidateRows(ticker, CANDIDATES)),
    ]);
    await db.exec("commit");
    return result.rows.length;
  } catch (error) {
    await db.exec("rollback");
    throw error;
  }
}

async function state(db: PGlite) {
  const rows = await ownerQuery<{ item: string; detail: string }>(db, manual("x535_metric_state.sql"));
  return Object.fromEntries(rows.map((row) => [row.item, row.detail]));
}

function reconciliationManifest() {
  const sql = manual("x535_metric_reconciliation.sql");
  const pattern = /\('(MRNA|DD|CPT)', '(metric:[a-z_]+)', date '([\d-]+)', '([a-z_]+)', (-?[\d.]+)(?:::numeric)?, '([\d-]+)', date '([\d-]+)', 'valid', 'insert'\)/g;
  return [...sql.matchAll(pattern)].map((match) => ({
    ticker: match[1],
    concept: match[2],
    period_end: match[3],
    method: match[4],
    value: Number(match[5]),
    accession: match[6],
    filed: match[7],
    validation_status: "valid",
  }));
}

describe("X5.35 approved metric inserts", { concurrency: false }, () => {
  it("matches the reviewed reconciliation manifest row for row", () => {
    const reviewed = reconciliationManifest();
    assert.equal(reviewed.length, 23);
    assert.deepEqual([...X535_APPROVED_METRICS], reviewed);
    assert.deepEqual(
      X535_METRIC_TICKERS.map((ticker) => X535_APPROVED_METRICS.filter((row) => row.ticker === ticker).length),
      [9, 7, 7],
    );
  });

  it("matches the committed authorization SQL", () => {
    assert.equal(manual("x535_metric_authorization.sql").replace(/\r\n/g, "\n"), x535AuthorizationSql(CANDIDATES));
  });

  describe("through upsert_sec_ticker_metrics", () => {
    let db: PGlite;
    let initial: Record<string, string>;

    before(async () => {
      db = new PGlite();
      await db.exec(BOOTSTRAP);
      for (const file of CHAIN) await asOwner(db, readFileSync(path.join(MIGRATIONS, file), "utf8"));
      for (const [ticker, concept, period, method, value, accession, filed] of EXISTING) {
        await asOwner(
          db,
          `insert into public.sec_statement_facts (ticker, concept, period_end, value, unit, form, accession, filed, method, retrieved_at, validation_status)
           values ('${ticker}', '${concept}', '${period}', ${value}, 'USD', '10-K', '${accession}', '${filed}', '${method}', '2026-12-20T00:00:00Z', 'valid')`,
        );
      }
      initial = await state(db);
      await asOwner(db, manual("x535_metric_authorization.sql"));
    });

    it("refuses every ticker while all authorizations are disabled", async () => {
      for (const ticker of X535_METRIC_TICKERS) {
        await assert.rejects(insertAs(db, ticker), /exactly one enabled metric authorization is required/);
      }
    });

    it("refuses one ticker's rows under another ticker's authorization", async () => {
      await asOwner(db, manual("x535_metric_enable_MRNA.sql"));
      await assert.rejects(insertAs(db, "DD"), /manifest hash rejected/);
      await asOwner(db, manual("x535_metric_disable_all.sql"));
    });

    it("inserts exactly 23 rows, one ticker at a time, and changes nothing else", async () => {
      for (const ticker of X535_METRIC_TICKERS) {
        await asOwner(db, manual(`x535_metric_enable_${ticker}.sql`));
        assert.equal(await insertAs(db, ticker), ticker === "MRNA" ? 9 : 7);
      }
      await asOwner(db, manual("x535_metric_disable_all.sql"));
      const after = await state(db);
      assert.equal(Number(after["facts total"]), Number(initial["facts total"]) + 23);
      assert.equal(Number(after["metric rows total"]), Number(initial["metric rows total"]) + 23);
      assert.equal(after["approved keys stored"], "23");
      assert.equal(after["approved keys stored MRNA"], "9");
      assert.equal(after["approved keys stored DD"], "7");
      assert.equal(after["approved keys stored CPT"], "7");
      assert.equal(after["fingerprint outside approved keys"], initial["fingerprint outside approved keys"]);
      assert.equal(
        after["fingerprint MRNA/DD/CPT metric rows outside approved keys"],
        initial["fingerprint MRNA/DD/CPT metric rows outside approved keys"],
      );
      assert.equal(after["duplicate keys"], "0");
      assert.equal(after["authz MRNA"]?.startsWith("false "), true);
      assert.equal(after["authz DD"]?.startsWith("false "), true);
      assert.equal(after["authz CPT"]?.startsWith("false "), true);
      assert.equal(after["stored approved MRNA metric:net_margin 2025-12-31"], "-1.4516460905349795 ratio 10-K 0001682852-26-000033 2026-02-20 valid");
    });

    it("reruns as a no-op with no missing rows and no duplicates", async () => {
      const once = await state(db);
      for (const ticker of X535_METRIC_TICKERS) {
        await asOwner(db, manual(`x535_metric_enable_${ticker}.sql`));
        assert.equal(await insertAs(db, ticker), ticker === "MRNA" ? 9 : 7);
      }
      await asOwner(db, manual("x535_metric_disable_all.sql"));
      assert.deepEqual(await state(db), once);
    });

    it("leaves the owner-only authorization tables closed to the API and ingest roles", async () => {
      for (const role of ["service_role", "anon", "authenticated", "sec_ticker_ingest"]) {
        const rows = await db.query<{ v: boolean }>(
          "select has_table_privilege($1, 'public.sec_ticker_metric_authz', 'UPDATE') or has_table_privilege($1, 'public.sec_ticker_metric_keys', 'INSERT') as v",
          [role],
        );
        assert.equal(rows.rows[0]?.v, false, role);
      }
    });
  });
});
