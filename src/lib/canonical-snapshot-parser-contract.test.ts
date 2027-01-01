import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  buildDerivedCanaryIssuerPayload,
  companyfactsWriterObservation,
} from "./canonical-derived-canary";
import { COMPANYFACTS_PARSER_VERSION } from "./canonical-versions";

const PHASE11 = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase11", "database-schema-proposal.sql"), "utf8");
const WRITER = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "derived-metric-writer-proposal.sql"), "utf8");
const CORRECTION = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "derived-metric-snapshot-parser-correction-proposal.sql"), "utf8");

const BOOTSTRAP = `
  create role anon nologin noinherit;
  create role authenticated nologin noinherit;
  create role service_role nologin noinherit bypassrls;
  create role sec_ticker_ingest nologin noinherit;
  create role app_owner login createrole;
  grant usage, create on schema public to app_owner with grant option;
  grant usage on schema public to anon, authenticated, service_role, sec_ticker_ingest;
`;

const EXPECTED_METRIC_HASHES = {
  CAT: "e12fb3ba2475932b34179a98af1a7d6cec26b369e5728276ae0ae686cd4c0345",
  ORCL: "02d71abc89202a5176723431e1a947e4c9e683f23a024166dc23845b72379904",
  ACN: "5c26c882eb369665aaa6f996e41842816b3bec119666c09b9b7fc8900785d30d",
};

function metricPayloadHash(metrics: unknown) {
  return createHash("sha256").update(`${JSON.stringify(metrics, null, 2)}\n`).digest("hex");
}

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

async function seedIssuer(db: PGlite, ticker: "CAT" | "ORCL" | "ACN") {
  const payload = buildDerivedCanaryIssuerPayload(ticker);
  await as(db, "sec_ticker_ingest", "select public.insert_sec_companyfacts_evidence($1::jsonb, $2::jsonb)", [
    JSON.stringify({
      issuer_cik: payload.issuerCik,
      source_url: `local://companyfacts/${ticker}`,
      source_identity: payload.issuerCik,
      retrieved_at: payload.retrievedAt,
      content_hash: payload.evidenceHash,
      raw_payload: `{"cik":"${payload.issuerCik}"}`,
    }),
    JSON.stringify(payload.referencedObservations.map(companyfactsWriterObservation)),
  ]);
  return payload;
}

describe("M5 snapshot parser-version contract", { concurrency: false }, () => {
  let db: PGlite;

  before(async () => {
    db = new PGlite();
    await db.exec(BOOTSTRAP);
    await db.exec("set role app_owner");
    await db.exec(PHASE11);
    await db.exec(WRITER);
    await db.exec(CORRECTION);
    await db.exec("reset role");
  });

  it("keeps accepted CAT, ORCL, and ACN metric payloads unchanged and aligns snapshot parser versions", () => {
    const cat = buildDerivedCanaryIssuerPayload("CAT");
    const orcl = buildDerivedCanaryIssuerPayload("ORCL");
    const acn = buildDerivedCanaryIssuerPayload("ACN");
    assert.equal(cat.acceptedMetrics.length, 4);
    assert.equal(orcl.acceptedMetrics.length, 6);
    assert.equal(acn.acceptedMetrics.length, 5);
    assert.equal(cat.rejectedMetrics.find((row) => row.metric === "net_income")?.status, "UNAPPROVED_EQUIVALENCE");
    assert.equal(acn.rejectedMetrics.find((row) => row.metric === "shares_outstanding")?.status, "STALE");
    assert.equal(cat.acceptedMetrics.every((row) => row.source_observation_refs.every((ref) => !ref.includes("filing"))), true);
    for (const payload of [cat, orcl, acn]) {
      assert.equal(payload.snapshot.parser_version, COMPANYFACTS_PARSER_VERSION);
      assert.equal(payload.acceptedMetrics.every((row) => row.parser_version === COMPANYFACTS_PARSER_VERSION), true);
    }
    assert.equal(metricPayloadHash(cat.acceptedMetrics), EXPECTED_METRIC_HASHES.CAT);
    assert.equal(metricPayloadHash(orcl.acceptedMetrics), EXPECTED_METRIC_HASHES.ORCL);
    assert.equal(metricPayloadHash(acn.acceptedMetrics), EXPECTED_METRIC_HASHES.ACN);
  });

  it("accepts a matching valid ORCL snapshot and keeps CAT and ACN incomplete", async () => {
    for (const ticker of ["CAT", "ORCL", "ACN"] as const) {
      const payload = await seedIssuer(db, ticker);
      const metrics = await as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb) as status", [
        JSON.stringify(payload.acceptedMetrics),
      ]);
      assert.equal((metrics.rows[0] as { status: string }).status, "inserted");
      const snapshot = await as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_snapshot_integrity($1::jsonb) as status", [
        JSON.stringify(payload.snapshot),
      ]);
      assert.equal((snapshot.rows[0] as { status: string }).status, "inserted");
      const retry = await as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_snapshot_integrity($1::jsonb) as status", [
        JSON.stringify(payload.snapshot),
      ]);
      assert.equal((retry.rows[0] as { status: string }).status, "unchanged_identical");
    }
    const orcl = await as(db, "service_role", "select required_metrics_reconciled, parser_version from public.sec_canonical_snapshot_integrity where ticker = 'ORCL'");
    assert.equal((orcl.rows[0] as { required_metrics_reconciled: boolean; parser_version: string }).required_metrics_reconciled, true);
    assert.equal((orcl.rows[0] as { parser_version: string }).parser_version, COMPANYFACTS_PARSER_VERSION);
    const cat = await as(db, "service_role", "select required_metrics_reconciled from public.sec_canonical_snapshot_integrity where ticker = 'CAT'");
    const acn = await as(db, "service_role", "select required_metrics_reconciled from public.sec_canonical_snapshot_integrity where ticker = 'ACN'");
    assert.equal((cat.rows[0] as { required_metrics_reconciled: boolean }).required_metrics_reconciled, false);
    assert.equal((acn.rows[0] as { required_metrics_reconciled: boolean }).required_metrics_reconciled, false);
  });

  it("rejects mismatched parser versions, mixed parser versions, missing required metrics, and conflicting retries", async () => {
    const orcl = buildDerivedCanaryIssuerPayload("ORCL");
    const cat = buildDerivedCanaryIssuerPayload("CAT");
    await rejects(
      as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_snapshot_integrity($1::jsonb)", [
        JSON.stringify({
          ...orcl.snapshot,
          snapshot_id: orcl.snapshot.snapshot_id.replace(COMPANYFACTS_PARSER_VERSION, "other-parser"),
          parser_version: "other-parser",
          required_metrics_reconciled: true,
        }),
      ]),
      /incomplete or inconsistent snapshot cannot be marked valid/,
    );
    await rejects(
      as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_snapshot_integrity($1::jsonb)", [
        JSON.stringify({ ...cat.snapshot, required_metrics_reconciled: true }),
      ]),
      /incomplete(?: or inconsistent)? snapshot cannot be marked valid/,
    );
    await rejects(
      as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_snapshot_integrity($1::jsonb)", [
        JSON.stringify({ ...orcl.snapshot, generated_at: "2026-12-30T00:00:01.000Z" }),
      ]),
      /conflicting snapshot integrity version rejected/,
    );

    const mixed = new PGlite();
    await mixed.exec(BOOTSTRAP);
    await mixed.exec("set role app_owner");
    await mixed.exec(PHASE11);
    await mixed.exec(WRITER);
    await mixed.exec(CORRECTION);
    await mixed.exec("reset role");
    const mixedOrcl = await seedIssuer(mixed, "ORCL");
    await as(mixed, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb)", [
      JSON.stringify(mixedOrcl.acceptedMetrics),
    ]);
    await as(mixed, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb)", [
      JSON.stringify(mixedOrcl.acceptedMetrics.map((row) => ({ ...row, parser_version: "other-parser" }))),
    ]);
    await rejects(
      as(mixed, "sec_ticker_ingest", "select public.insert_sec_canonical_snapshot_integrity($1::jsonb)", [
        JSON.stringify(mixedOrcl.snapshot),
      ]),
      /incomplete snapshot cannot be marked valid/,
    );
    await mixed.close();
  });

  it("rolls back a failed metric batch completely", async () => {
    const isolated = new PGlite();
    await isolated.exec(BOOTSTRAP);
    await isolated.exec("set role app_owner");
    await isolated.exec(PHASE11);
    await isolated.exec(WRITER);
    await isolated.exec(CORRECTION);
    await isolated.exec("reset role");
    const cat = await seedIssuer(isolated, "CAT");
    await isolated.exec("begin");
    await isolated.exec("set local role sec_ticker_ingest");
    await isolated.query("select public.insert_sec_canonical_derived_metrics($1::jsonb)", [JSON.stringify(cat.acceptedMetrics)]);
    await assert.rejects(
      isolated.query("select public.insert_sec_canonical_derived_metrics($1::jsonb)", [
        JSON.stringify(cat.acceptedMetrics.map((row) => row.metric === "annual_revenue" ? { ...row, metric_value: 1 } : row)),
      ]),
    );
    await isolated.exec("rollback");
    const rolledBack = await isolated.query<{ n: number }>("select count(*)::int as n from public.sec_canonical_derived_metrics");
    assert.equal(rolledBack.rows[0]?.n, 0);
    await isolated.close();
  });
});
