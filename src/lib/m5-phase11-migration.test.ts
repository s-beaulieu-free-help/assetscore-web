import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const DRAFT = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase11", "database-schema-proposal.sql"), "utf8");
const ROLLBACK = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase11", "database-rollback-proposal.sql"), "utf8");

const BOOTSTRAP = `
  create role anon nologin noinherit;
  create role authenticated nologin noinherit;
  create role service_role nologin noinherit bypassrls;
  create role sec_ticker_ingest nologin noinherit;
  create role app_owner login createrole;
  grant usage, create on schema public to app_owner with grant option;
  grant usage on schema public to anon, authenticated, service_role, sec_ticker_ingest;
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

describe("Phase 11 durable evidence migration proposal", { concurrency: false }, () => {
  let db: PGlite;

  before(async () => {
    db = new PGlite();
    await db.exec(BOOTSTRAP);
    await db.exec("set role app_owner");
    await db.exec(DRAFT);
    await db.exec("reset role");
  });

  it("keeps the proposal unapplied, separates the three evidence layers, and denies client access", async () => {
    assert.match(DRAFT, /create table if not exists public\.sec_companyfacts_raw/);
    assert.match(DRAFT, /create table if not exists public\.sec_companyfacts_observations/);
    assert.match(DRAFT, /create table if not exists public\.sec_canonical_derived_metrics/);
    assert.doesNotMatch(DRAFT, /alter table public\.sec_statement_facts/);
    assert.match(ROLLBACK, /drop table if exists public\.sec_companyfacts_raw/);
    const policies = await db.query<{ count: string }>("select count(*)::text as count from pg_policies where tablename like 'sec_companyfacts%' or tablename like 'sec_filing_evidence%' or tablename like 'sec_canonical%'");
    assert.equal(policies.rows[0]?.count, "0");
    await rejects(as(db, "anon", "select * from public.sec_companyfacts_raw"), /permission denied/);
    await rejects(as(db, "authenticated", "select * from public.sec_canonical_derived_metrics"), /permission denied/);
    await rejects(as(db, "sec_ticker_ingest", "insert into public.sec_companyfacts_raw (raw_id, issuer_cik, source_url, source_identity, retrieved_at, content_hash, raw_payload) values ('x','0000018230','u','s', now(), 'h', '{}')"), /permission denied/);
  });

  it("lets the restricted writer insert immutable Companyfacts evidence and lets local bypassrls service_role read", async () => {
    const raw = {
      issuer_cik: "0000018230",
      source_url: "local://companyfacts/CAT",
      source_identity: "0000018230",
      retrieved_at: "2026-12-26T00:00:00.000Z",
      content_hash: "hash-cat",
      raw_payload: "{\"cik\":\"0000018230\"}",
    };
    const observations = [{
      issuer_cik: "0000018230",
      taxonomy: "us-gaap",
      concept: "Revenues",
      unit: "USD",
      numeric_value: "100",
      period_end: "2025-12-31",
      parser_version: "m5-phase11-companyfacts-1",
      dimensions: [],
    }];
    await as(db, "sec_ticker_ingest", "select public.insert_sec_companyfacts_evidence($1::jsonb, $2::jsonb)", [JSON.stringify(raw), JSON.stringify(observations)]);
    await as(db, "sec_ticker_ingest", "select public.insert_sec_companyfacts_evidence($1::jsonb, $2::jsonb)", [JSON.stringify(raw), JSON.stringify(observations)]);
    const rows = await as(db, "service_role", "select issuer_cik, content_hash from public.sec_companyfacts_raw");
    assert.equal(rows.rows.length, 1);
    await rejects(as(db, "service_role", "update public.sec_companyfacts_raw set content_hash = 'x'"), /permission denied|immutable/);
    const writer = await db.query<{ prosecdef: boolean; proconfig: string[] | null }>(
      "select prosecdef, proconfig from pg_proc where proname = 'insert_sec_companyfacts_evidence'",
    );
    assert.equal(writer.rows[0]?.prosecdef, true);
    assert.equal((writer.rows[0]?.proconfig ?? []).some((item) => item === "search_path=" || item === "search_path=\"\""), true);
  });
});
