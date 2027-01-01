import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const DRAFT = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase8", "filing-evidence-migration-draft.sql"), "utf8");

const BOOTSTRAP = `
  create role anon nologin noinherit;
  create role authenticated nologin noinherit;
  create role service_role nologin noinherit bypassrls;
  create role sec_ticker_ingest nologin noinherit;
  create role app_owner login createrole;
  grant usage, create on schema public to app_owner with grant option;
  grant usage on schema public to anon, authenticated, service_role, sec_ticker_ingest;
`;

describe("Phase 10 migration RLS clarification", { concurrency: false }, () => {
  let db: PGlite;

  before(async () => {
    db = new PGlite();
    await db.exec(BOOTSTRAP);
    await db.exec("set role app_owner");
    await db.exec(DRAFT);
    await db.exec("reset role");
  });

  it("enables RLS without policies and keeps direct client access denied", async () => {
    assert.doesNotMatch(DRAFT, /create policy/i);
    assert.match(DRAFT, /enable row level security/);
    assert.doesNotMatch(DRAFT, /force row level security/i);
    const policies = await db.query<{ count: string }>("select count(*)::text as count from pg_policies where tablename like 'sec_filing_evidence%'");
    assert.equal(policies.rows[0]?.count, "0");
    await assert.rejects(db.query("set role anon; select * from public.sec_filing_evidence_documents"));
    await db.exec("reset role");
    await assert.rejects(db.query("set role authenticated; select * from public.sec_filing_evidence_observations"));
    await db.exec("reset role");
    await assert.rejects(db.query("set role sec_ticker_ingest; select * from public.sec_filing_evidence_raw_documents"));
    await db.exec("reset role");
  });

  it("lets the local bypassrls service role read and keeps the writer security-definer with a pinned search path", async () => {
    const role = await db.query<{ rolbypassrls: boolean }>("select rolbypassrls from pg_roles where rolname = 'service_role'");
    assert.equal(role.rows[0]?.rolbypassrls, true);
    await db.exec("set role service_role");
    const readable = await db.query("select count(*)::int as count from public.sec_filing_evidence_documents");
    await db.exec("reset role");
    assert.equal((readable.rows[0] as { count: number }).count, 0);
    const fn = await db.query<{ prosecdef: boolean; proconfig: string[] | null }>(`
      select prosecdef, proconfig from pg_proc where proname = 'insert_sec_filing_evidence'
    `);
    assert.equal(fn.rows[0]?.prosecdef, true);
    assert.equal((fn.rows[0]?.proconfig ?? []).some((item) => item === "search_path=" || item === 'search_path=""'), true);
    await db.exec("set role sec_ticker_ingest");
    await assert.rejects(db.query("select public.insert_sec_filing_evidence('{}'::jsonb, '[]'::jsonb)"));
    await db.exec("reset role");
    await db.exec("set role service_role");
    await assert.rejects(db.query("select public.insert_sec_filing_evidence('{}'::jsonb, '[]'::jsonb)"));
    await db.exec("reset role");
  });
});
