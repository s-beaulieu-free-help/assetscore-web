import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const DRAFT = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase8", "filing-evidence-migration-draft.sql"), "utf8");
const PHASE7 = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase7", "filing-evidence-migration-draft.sql"), "utf8");

const BOOTSTRAP = `
  create role anon nologin noinherit;
  create role authenticated nologin noinherit;
  create role service_role nologin noinherit bypassrls;
  create role sec_ticker_ingest nologin noinherit;
  create role app_owner login createrole;
  grant usage, create on schema public to app_owner with grant option;
  grant usage on schema public to anon, authenticated, service_role, sec_ticker_ingest;
  alter default privileges for role app_owner in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges for role app_owner in schema public grant all on functions to anon, authenticated, service_role;
`;

const DOCUMENT = {
  issuer_cik: "0001403161",
  ticker: "V",
  listed_security_class: "Class A Common Stock",
  share_class_identifier: "us-gaap:CommonClassAMember",
  accession: "0001403161-26-000134",
  document: "v-20260930.htm",
  form: "10-K",
  filing_date: "2026-11-05",
  report_date: "2026-09-30",
  fiscal_year: "2026",
  fiscal_period: "FY",
  parser_version: "m5-phase2-inline-xbrl-1",
  content_hash: "hash-1",
  source_hash: "hash-1",
  raw_document: "<html>visa</html>",
  evidence_status: "preserved",
  scoring_eligible: "false",
};

const OBSERVATION = {
  context_id: "annual",
  taxonomy: "us-gaap",
  concept: "Revenues",
  qualified_concept: "us-gaap:Revenues",
  raw_value: "100",
  numeric_value: "100",
  normalized_value: "100",
  unit: "USD",
  normalized_unit: "USD",
  scale: "0",
  decimals: "-6",
  period_start: "2025-10-01",
  period_end: "2026-09-30",
  fiscal_period: "FY",
  entity_identifier: "0001403161",
  dimensions: [],
  observation_status: "preserved",
  scoring_eligible: "false",
};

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

describe("Phase 8 filing-evidence migration draft", { concurrency: false }, () => {
  let db: PGlite;

  before(async () => {
    db = new PGlite();
    await db.exec(BOOTSTRAP);
    await db.exec("set role app_owner");
    await db.exec(DRAFT);
    await db.exec("reset role");
  });

  it("keeps the reviewed draft unapplied and stores raw documents separately from observations", () => {
    assert.match(DRAFT, /create table if not exists public\.sec_filing_evidence_raw_documents/);
    assert.match(DRAFT, /create table if not exists public\.sec_filing_evidence_documents/);
    assert.match(DRAFT, /create table if not exists public\.sec_filing_evidence_observations/);
    assert.doesNotMatch(DRAFT, /alter table public\.sec_statement_facts/);
    assert.match(PHASE7, /if coalesce\(observation->>'entity_identifier', ''\) <> '' and observation->>'entity_identifier' <> p_document->>'issuer_cik'/);
    const migrations = readFileSync(path.join(process.cwd(), "supabase", "manual", "x535_migration_precheck.sql"), "utf8");
    assert.equal(migrations.includes("sec_filing_evidence"), false);
  });

  it("inserts raw documents, metadata, and observations idempotently and preserves amendments", async () => {
    const first = await as(db, "sec_ticker_ingest", "select public.insert_sec_filing_evidence($1::jsonb, $2::jsonb) as id", [
      JSON.stringify(DOCUMENT),
      JSON.stringify([OBSERVATION]),
    ]);
    const second = await as(db, "sec_ticker_ingest", "select public.insert_sec_filing_evidence($1::jsonb, $2::jsonb) as id", [
      JSON.stringify(DOCUMENT),
      JSON.stringify([OBSERVATION]),
    ]);
    assert.equal((first.rows[0] as { id: string }).id, (second.rows[0] as { id: string }).id);
    const amendment = {
      ...DOCUMENT,
      accession: "0001403161-26-000200",
      document: "v-20260930a.htm",
      form: "10-K/A",
      content_hash: "hash-2",
      source_hash: "hash-2",
      raw_document: "<html>visa-amended</html>",
      amendment_of_accession: DOCUMENT.accession,
      supersedes_accession: DOCUMENT.accession,
    };
    await as(db, "sec_ticker_ingest", "select public.insert_sec_filing_evidence($1::jsonb, $2::jsonb)", [
      JSON.stringify(amendment),
      JSON.stringify([{ ...OBSERVATION, raw_value: "101", numeric_value: "101", normalized_value: "101" }]),
    ]);
    const counts = await db.query<{ raw_documents: string; documents: string; observations: string }>(`
      select
        (select count(*)::text from public.sec_filing_evidence_raw_documents) as raw_documents,
        (select count(*)::text from public.sec_filing_evidence_documents) as documents,
        (select count(*)::text from public.sec_filing_evidence_observations) as observations
    `);
    assert.equal(counts.rows[0]?.raw_documents, "2");
    assert.equal(counts.rows[0]?.documents, "2");
    assert.equal(counts.rows[0]?.observations, "2");
    const retained = await as(db, "service_role", "select accession, raw_document from public.sec_filing_evidence_raw_documents order by accession");
    assert.deepEqual(retained.rows.map((row) => (row as { accession: string }).accession), [DOCUMENT.accession, amendment.accession]);
  });

  it("denies direct writes, public reads, metric storage, missing entity CIKs, and mismatched entity CIKs", async () => {
    await rejects(as(db, "anon", "select * from public.sec_filing_evidence_raw_documents"), /permission denied/);
    await rejects(as(db, "authenticated", "select * from public.sec_filing_evidence_observations"), /permission denied/);
    await rejects(as(db, "service_role", "insert into public.sec_filing_evidence_documents (document_id, raw_document_id, issuer_cik, accession, document, parser_version, content_hash, source_hash) values ('x', 'r', '0001403161', 'a', 'd', 'p', 'h', 'h')"), /permission denied/);
    await rejects(as(db, "sec_ticker_ingest", "insert into public.sec_filing_evidence_observations (observation_id, document_id, issuer_cik, accession, context_id, taxonomy, concept, qualified_concept, entity_identifier) values ('o', 'd', '0001403161', 'a', 'c', 'us-gaap', 'Revenues', 'us-gaap:Revenues', '0001403161')"), /permission denied/);
    await rejects(as(db, "service_role", "select public.insert_sec_filing_evidence($1::jsonb, $2::jsonb)", [JSON.stringify(DOCUMENT), JSON.stringify([OBSERVATION])]), /permission denied/);
    await rejects(as(db, "sec_ticker_ingest", "select public.insert_sec_filing_evidence($1::jsonb, $2::jsonb)", [
      JSON.stringify({ ...DOCUMENT, content_hash: "hash-metric", source_hash: "hash-metric", raw_document: "<html>metric</html>" }),
      JSON.stringify([{ ...OBSERVATION, concept: "metric:annual_revenue", qualified_concept: "metric:annual_revenue" }]),
    ]), /canonical metrics/);
    await rejects(as(db, "sec_ticker_ingest", "select public.insert_sec_filing_evidence($1::jsonb, $2::jsonb)", [
      JSON.stringify({ ...DOCUMENT, content_hash: "hash-missing", source_hash: "hash-missing", raw_document: "<html>missing</html>" }),
      JSON.stringify([{ ...OBSERVATION, entity_identifier: "" }]),
    ]), /entity CIK/);
    await rejects(as(db, "sec_ticker_ingest", "select public.insert_sec_filing_evidence($1::jsonb, $2::jsonb)", [
      JSON.stringify({ ...DOCUMENT, issuer_cik: "0002115436", content_hash: "hash-xom", source_hash: "hash-xom", raw_document: "<html>xom</html>" }),
      JSON.stringify([{ ...OBSERVATION, entity_identifier: "0000034088" }]),
    ]), /entity CIK/);
    await rejects(db.query("update public.sec_filing_evidence_raw_documents set document = 'changed.htm'"), /immutable/);
  });

  it("pins the writer search path and rolls back only the new objects", async () => {
    const fn = await db.query<{ prosecdef: boolean; proconfig: string[] | null }>(`
      select prosecdef, proconfig
      from pg_proc
      where proname = 'insert_sec_filing_evidence'
    `);
    assert.equal(fn.rows[0]?.prosecdef, true);
    assert.equal((fn.rows[0]?.proconfig ?? []).some((item) => item === "search_path=" || item === 'search_path=""'), true);
    await db.exec("drop function if exists public.insert_sec_filing_evidence(jsonb, jsonb)");
    await db.exec("drop table if exists public.sec_filing_evidence_observations");
    await db.exec("drop table if exists public.sec_filing_evidence_documents");
    await db.exec("drop table if exists public.sec_filing_evidence_raw_documents");
    const gone = await db.query<{ documents: string | null }>("select to_regclass('public.sec_filing_evidence_documents')::text as documents");
    assert.equal(gone.rows[0]?.documents, null);
    const facts = await db.query<{ facts: string | null }>("select to_regclass('public.sec_statement_facts')::text as facts");
    assert.equal(facts.rows[0]?.facts, null);
  });
});
