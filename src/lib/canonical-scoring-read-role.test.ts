import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const PHASE11 = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase11", "database-schema-proposal.sql"), "utf8");
const WRITER = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "derived-metric-writer-proposal.sql"), "utf8");
const CORRECTION = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "derived-metric-snapshot-parser-correction-proposal.sql"), "utf8");
const INSTALL = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "canonical-scoring-read-role-proposal.sql"), "utf8");
const VERIFY = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "canonical-scoring-read-role-verify.sql"), "utf8");
const ACTIVATION = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "canonical-scoring-read-credential-activation.md"), "utf8");

const BOOTSTRAP = `
  create role anon nologin noinherit;
  create role authenticated nologin noinherit;
  create role service_role nologin noinherit bypassrls;
  create role sec_ticker_ingest nologin noinherit;
  create role sec_facts_readonly nologin noinherit;
  grant usage on schema public to anon, authenticated, service_role, sec_ticker_ingest, sec_facts_readonly;
  create schema portfolio_guard;
  create table public.portfolio_stocks (id integer primary key);
  create table public.portfolios (id integer primary key);
  create function portfolio_guard.legacy_delete_guard() returns trigger language plpgsql as $$ begin return null; end; $$;
  create function portfolio_guard.legacy_share_preserve() returns trigger language plpgsql as $$ begin return new; end; $$;
  create function portfolio_guard.holding_gate() returns trigger language plpgsql as $$ begin return new; end; $$;
  create function portfolio_guard.portfolio_parent_guard() returns trigger language plpgsql as $$ begin return null; end; $$;
  create trigger zz_portfolio_stocks_legacy_delete before delete on public.portfolio_stocks for each row execute function portfolio_guard.legacy_delete_guard();
  create trigger zz_portfolio_stocks_legacy_truncate before truncate on public.portfolio_stocks for each statement execute function portfolio_guard.legacy_delete_guard();
  create trigger zz_portfolio_stocks_legacy_preserve before insert or delete or update on public.portfolio_stocks for each row execute function portfolio_guard.legacy_share_preserve();
  create trigger zzz_portfolio_stocks_gate before insert or delete or update on public.portfolio_stocks for each row execute function portfolio_guard.holding_gate();
  create trigger zz_portfolios_parent_delete before delete on public.portfolios for each row execute function portfolio_guard.portfolio_parent_guard();
  create trigger zz_portfolios_parent_truncate before truncate on public.portfolios for each statement execute function portfolio_guard.portfolio_parent_guard();
`;

const COMPANYFACTS_SELECT =
  "select issuer_cik, source_url, retrieved_at, source_identity, content_hash, raw_payload from public.sec_companyfacts_raw where issuer_cik = $1 order by retrieved_at desc limit 1";
const SNAPSHOT_SELECT =
  "select snapshot_id, ticker, issuer_cik, methodology_version, reconciliation_version, identity_map_version, parser_version, evidence_hash, universe_version, scoring_path, generated_at, metric_freshness, required_metrics_reconciled from public.sec_canonical_snapshot_integrity where issuer_cik = $1 and ticker = $2 and evidence_hash = $3 and reconciliation_version = $4 and identity_map_version = $5 and parser_version = $6 order by generated_at desc limit 1";
const DERIVED_METRICS_SELECT =
  "select issuer_cik, ticker, metric, metric_value, period_end, reconciliation_status, scoring_eligible, rejection_reason, source_observation_refs, reconciliation_version, identity_version, parser_version, evidence_hash, validated_at from public.sec_canonical_derived_metrics where issuer_cik = $1 and ticker = $2 and evidence_hash = $3 and reconciliation_version = $4 and identity_version = $5 and parser_version = $6";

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

describe("M5 canonical scoring-read role installation proposal", { concurrency: false }, () => {
  let db: PGlite;

  before(async () => {
    db = new PGlite();
    await db.exec(BOOTSTRAP);
    await db.exec(PHASE11);
    await db.exec(WRITER);
    await db.exec(CORRECTION);
    await db.query(
      `insert into public.sec_companyfacts_raw
        (raw_id, issuer_cik, source_url, source_identity, retrieved_at, content_hash, raw_payload)
       values ('0001341439|hash-orcl', '0001341439', 'local://companyfacts/ORCL', '0001341439', '2026-12-26T00:00:00.000Z', 'hash-orcl', '{"cik":"0001341439"}')`,
    );
    await db.query(
      `insert into public.sec_canonical_derived_metrics
        (derived_id, issuer_cik, ticker, metric, metric_value, period_end, reconciliation_status, scoring_eligible, rejection_reason, source_observation_refs, reconciliation_version, identity_version, parser_version, evidence_hash, validated_at)
       values ('orcl-revenue', '0001341439', 'ORCL', 'annual_revenue', 1, '2026-05-31', 'reconciled', true, null, '[]'::jsonb, 'm5-phase11-reconciliation-1', 'm5-phase11-local-identity-1', 'm5-phase11-companyfacts-1', 'hash-orcl', '2026-12-26T00:00:00.000Z')`,
    );
    await db.query(
      `insert into public.sec_canonical_snapshot_integrity
        (snapshot_id, ticker, issuer_cik, methodology_version, reconciliation_version, identity_map_version, parser_version, evidence_hash, universe_version, scoring_path, generated_at, metric_freshness, required_metrics_reconciled)
       values ('orcl-snapshot', 'ORCL', '0001341439', '5', 'm5-phase11-reconciliation-1', 'm5-phase11-local-identity-1', 'm5-phase11-companyfacts-1', 'hash-orcl', 'published-518-v1', 'canonical-stored-data', '2026-12-26T00:00:00.000Z', '{}'::jsonb, true)`,
    );
  });

  it("keeps the proposal unapplied, password-free, and limited to the three scoring tables", () => {
    assert.match(INSTALL, /nologin/);
    assert.match(INSTALL, /grant connect on database postgres to canonical_scoring_read/);
    assert.match(INSTALL, /grant usage on schema public to canonical_scoring_read/);
    assert.match(INSTALL, /grant select on table public\.sec_companyfacts_raw to canonical_scoring_read/);
    assert.match(INSTALL, /grant select on table public\.sec_canonical_derived_metrics to canonical_scoring_read/);
    assert.match(INSTALL, /grant select on table public\.sec_canonical_snapshot_integrity to canonical_scoring_read/);
    assert.doesNotMatch(INSTALL, /password\s+'/i);
    assert.doesNotMatch(INSTALL, /alter role[\s\S]*password/i);
    assert.doesNotMatch(INSTALL, /canonical_scoring_read login/);
    assert.doesNotMatch(INSTALL, /grant canonical_scoring_read to/);
    assert.doesNotMatch(INSTALL, /alter default privileges/i);
    assert.match(VERIFY, /LOGIN is expected to remain disabled/);
    assert.doesNotMatch(VERIFY, /^\s*(insert|update|delete|alter|drop|grant|revoke|create)\b/im);
    assert.match(ACTIVATION, /\\password canonical_scoring_read/);
    assert.doesNotMatch(ACTIVATION, /alter role canonical_scoring_read password/i);
  });

  it("installs the NOLOGIN role, exact grants, and role-scoped SELECT policies", async () => {
    await db.exec(INSTALL);
    const verification = await db.query<{ verification: string }>(VERIFY);
    const report = JSON.parse(verification.rows[0]?.verification ?? "{}") as {
      role: { rolcanlogin: boolean; rolinherit: boolean; rolsuper: boolean; rolcreatedb: boolean; rolcreaterole: boolean; rolbypassrls: boolean; rolreplication: boolean };
      memberships: unknown[];
      table_grants: Array<{ table_name: string; privilege_type: string }>;
      required_select: Record<string, boolean>;
      forbidden_table_writes: Record<string, boolean>;
      unrelated_select: Record<string, boolean>;
      writer_execute: Record<string, boolean>;
      tables: Array<{ table_name: string; rls_enabled: boolean; rls_forced: boolean; policy_count: number }>;
      policies: Array<{ table_name: string; policy_name: string; command: string; roles: string[]; using: string }>;
      phase11_writer_execute: Record<string, boolean>;
      existing_table_select: Record<string, boolean | null>;
      scope_b: { portfolio_guard_present: boolean; holding_triggers: string[]; portfolio_triggers: string[] };
    };

    assert.equal(report.role.rolcanlogin, false);
    assert.equal(report.role.rolinherit, false);
    assert.equal(report.role.rolsuper, false);
    assert.equal(report.role.rolcreatedb, false);
    assert.equal(report.role.rolcreaterole, false);
    assert.equal(report.role.rolbypassrls, false);
    assert.equal(report.role.rolreplication, false);
    assert.deepEqual(report.memberships, []);
    assert.deepEqual(
      report.table_grants.map((row) => `${row.table_name}:${row.privilege_type}`).sort(),
      [
        "sec_canonical_derived_metrics:SELECT",
        "sec_canonical_snapshot_integrity:SELECT",
        "sec_companyfacts_raw:SELECT",
      ],
    );
    assert.equal(report.required_select.sec_companyfacts_raw, true);
    assert.equal(report.forbidden_table_writes.companyfacts_insert, false);
    assert.equal(report.unrelated_select.sec_companyfacts_observations, false);
    assert.equal(report.writer_execute.insert_sec_canonical_derived_metrics, false);
    assert.equal(report.tables.every((row) => row.rls_enabled && !row.rls_forced && row.policy_count === 1), true);
    assert.deepEqual(
      report.policies.map((row) => `${row.table_name}:${row.policy_name}:${row.command}:${row.roles.join(",")}:${row.using}`).sort(),
      [
        "sec_canonical_derived_metrics:canonical_scoring_read_sec_canonical_derived_metrics_select:r:canonical_scoring_read:true",
        "sec_canonical_snapshot_integrity:canonical_scoring_read_sec_canonical_snapshot_integrity_select:r:canonical_scoring_read:true",
        "sec_companyfacts_raw:canonical_scoring_read_sec_companyfacts_raw_select:r:canonical_scoring_read:true",
      ],
    );
    assert.equal(report.phase11_writer_execute.sec_ticker_ingest_companyfacts, true);
    assert.equal(report.phase11_writer_execute.service_role_companyfacts, false);
    assert.equal(report.existing_table_select.service_role_companyfacts, true);
    assert.equal(report.existing_table_select.anon_companyfacts, false);
    assert.equal(report.existing_table_select.sec_ticker_ingest_companyfacts, false);
    assert.equal(report.scope_b.portfolio_guard_present, true);
    assert.equal(report.scope_b.holding_triggers.length, 4);
    assert.equal(report.scope_b.portfolio_triggers.length, 2);

    const companyfacts = await as(db, "canonical_scoring_read", COMPANYFACTS_SELECT, ["0001341439"]);
    const derived = await as(db, "canonical_scoring_read", DERIVED_METRICS_SELECT, [
      "0001341439",
      "ORCL",
      "hash-orcl",
      "m5-phase11-reconciliation-1",
      "m5-phase11-local-identity-1",
      "m5-phase11-companyfacts-1",
    ]);
    const snapshot = await as(db, "canonical_scoring_read", SNAPSHOT_SELECT, [
      "0001341439",
      "ORCL",
      "hash-orcl",
      "m5-phase11-reconciliation-1",
      "m5-phase11-local-identity-1",
      "m5-phase11-companyfacts-1",
    ]);
    assert.equal(companyfacts.rows.length, 1);
    assert.equal(derived.rows.length, 1);
    assert.equal(snapshot.rows.length, 1);
    await rejects(as(db, "canonical_scoring_read", "insert into public.sec_companyfacts_raw (raw_id, issuer_cik, source_url, source_identity, retrieved_at, content_hash, raw_payload) values ('x','0001341439','u','s', now(), 'h', '{}')"), /permission denied/);
    await rejects(as(db, "canonical_scoring_read", "select public.insert_sec_canonical_derived_metrics('[]'::jsonb)"), /permission denied/);
    await rejects(as(db, "anon", "select issuer_cik from public.sec_companyfacts_raw"), /permission denied/);
  });

  it("can be rerun without broadening privileges and refuses an unrelated policy", async () => {
    await db.exec(INSTALL);
    const grants = await db.query<{ count: string }>(
      "select count(*)::text as count from information_schema.role_table_grants where grantee = 'canonical_scoring_read'",
    );
    assert.equal(grants.rows[0]?.count, "3");

    const isolated = new PGlite();
    await isolated.exec(BOOTSTRAP);
    await isolated.exec(PHASE11);
    await isolated.exec(WRITER);
    await isolated.exec(CORRECTION);
    await isolated.exec("create policy unexpected_select on public.sec_companyfacts_raw for select to anon using (true)");
    await rejects(isolated.exec(INSTALL), /unrelated policy/);
    await isolated.exec("rollback");
    const role = await isolated.query<{ count: string }>("select count(*)::text as count from pg_roles where rolname = 'canonical_scoring_read'");
    assert.equal(role.rows[0]?.count, "0");
    await isolated.close();
  });
});
