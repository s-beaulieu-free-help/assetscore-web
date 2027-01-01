import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { createDatabaseEvidenceStore } from "./canonical-evidence-database";
import { MemoryEvidenceStore } from "./canonical-evidence-memory";
import {
  deriveCanonicalIssuerEvidence,
  deriveReconciledIssuerEvidence,
  loadReconciledCompanyfactsFixture,
  RECONCILED_COMPANYFACTS_EVIDENCE,
} from "./canonical-derivation";
import {
  derivedMetricWriterPayload,
  persistCanonicalDerivation,
  snapshotWriterPayload,
  storeVerifiedCompanyfactsForPersistence,
} from "./canonical-derived-persistence";
import { extractCompanyfactsObservations } from "./canonical-evidence-store";
import type { FilingObservation } from "./xbrl-observation";

const RETRIEVED = "2026-12-30T00:00:00.000Z";
const PHASE11 = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase11", "database-schema-proposal.sql"), "utf8");
const WRITER = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase12", "derived-metric-writer-proposal.sql"), "utf8");

const BOOTSTRAP = `
  create role anon nologin noinherit;
  create role authenticated nologin noinherit;
  create role service_role nologin noinherit bypassrls;
  create role sec_ticker_ingest nologin noinherit;
  create role app_owner login createrole;
  grant usage, create on schema public to app_owner with grant option;
  grant usage on schema public to anon, authenticated, service_role, sec_ticker_ingest;
`;

function fixture(ticker: "CAT" | "ORCL" | "ACN") {
  const row = RECONCILED_COMPANYFACTS_EVIDENCE.find((item) => item.ticker === ticker);
  assert.ok(row);
  const loaded = loadReconciledCompanyfactsFixture(row.issuerCik);
  assert.ok(loaded);
  return loaded;
}

function persistIssuer(ticker: "CAT" | "ORCL" | "ACN", extras: { filingEvidence?: Parameters<typeof deriveCanonicalIssuerEvidence>[0]["filingEvidence"] } = {}) {
  const loaded = fixture(ticker);
  const store = new MemoryEvidenceStore();
  const stored = storeVerifiedCompanyfactsForPersistence(store, {
    issuerCik: loaded.issuerCik,
    ticker,
    rawPayload: loaded.rawPayload,
    expectedHash: loaded.contentHash,
    retrievedAt: RETRIEVED,
  });
  assert.equal(stored.status, "inserted");
  const derivation = deriveCanonicalIssuerEvidence({
    ticker,
    issuerCik: loaded.issuerCik,
    rawPayload: loaded.rawPayload,
    expectedHash: loaded.contentHash,
    retrievedAt: RETRIEVED,
    filingEvidence: extras.filingEvidence,
  });
  const persisted = persistCanonicalDerivation({
    derivation,
    store,
    expectedHash: loaded.contentHash,
    generatedAt: RETRIEVED,
  });
  return { loaded, store, derivation, persisted };
}

function filingObservation(): FilingObservation {
  return {
    cik: "0001341439",
    ticker: "ORCL",
    listedSecurityClass: null,
    shareClassIdentifier: null,
    accession: "0001193125-26-277521",
    namespace: "us-gaap",
    localName: "Revenues",
    qualifiedConcept: "us-gaap:Revenues",
    standardConcept: true,
    issuerExtension: false,
    rawValue: "1",
    numericValue: 1,
    normalizationError: null,
    originalUnit: "USD",
    normalizedUnit: "USD",
    scale: 0,
    sign: null,
    decimals: null,
    contextId: "c1",
    periodStart: "2025-06-01",
    periodEnd: "2026-05-31",
    instant: null,
    periodKind: "annual",
    entityIdentifier: "0001341439",
    explicitDimensions: [],
    typedDimensions: [],
    memberValues: [],
    rawContext: null,
    form: "10-K",
    filingDate: "2026-06-22",
    reportDate: "2026-05-31",
    filingUrl: null,
    sourceDocument: "orcl-20260531.htm",
    extractedAt: RETRIEVED,
    parserVersion: "m5-phase2-inline-xbrl-1",
    hidden: false,
    duplicate: false,
    conflict: true,
    scoringEligible: false,
    accountingStatus: "EVIDENCE_ONLY",
  };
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

describe("M5 derived-metric persistence and snapshot integrity", { concurrency: false }, () => {
  it("persists previously accepted CAT, ORCL, and ACN metrics and keeps rejected metrics ineligible", () => {
    const cat = persistIssuer("CAT");
    assert.equal(cat.derivation.accepted, true, cat.derivation.reason ?? "");
    assert.equal(cat.persisted.accepted, true, cat.persisted.reason ?? "");
    assert.equal(cat.persisted.metricsWrite, "inserted");
    const catRevenue = cat.derivation.metrics.find((row) => row.metric === "annual_revenue");
    const catIncome = cat.derivation.metrics.find((row) => row.metric === "net_income");
    const catShares = cat.derivation.metrics.find((row) => row.metric === "shares_outstanding");
    const catEps = cat.derivation.metrics.find((row) => row.metric === "annual_diluted_eps");
    const catTtm = cat.derivation.metrics.find((row) => row.metric === "ttm_diluted_eps");
    assert.equal(catRevenue?.scoringEligible, true);
    assert.equal(catRevenue?.value, 67589000000);
    assert.equal(catIncome?.status, "UNAPPROVED_EQUIVALENCE");
    assert.equal(catIncome?.scoringEligible, false);
    assert.equal(catIncome?.value, null);
    assert.equal(catShares?.scoringEligible, true);
    assert.equal(catEps?.scoringEligible, true);
    assert.equal(catTtm?.scoringEligible, true);
    assert.equal(catTtm?.scoringEligible, true);
    assert.ok(catTtm?.value != null && Math.abs(catTtm.value - 25.49) < 1e-9);
    assert.equal(cat.persisted.snapshotValid, false);
    assert.equal(cat.persisted.snapshot?.requiredMetricsReconciled, false);

    const orcl = persistIssuer("ORCL");
    assert.equal(orcl.persisted.accepted, true, orcl.persisted.reason ?? "");
    for (const metric of ["annual_revenue", "net_income", "shares_outstanding", "annual_diluted_eps"]) {
      assert.equal(orcl.derivation.metrics.find((row) => row.metric === metric)?.scoringEligible, true, metric);
    }
    assert.ok(Math.abs((orcl.derivation.metrics.find((row) => row.metric === "ttm_diluted_eps")?.value ?? NaN) - 5.86) < 1e-9);
    assert.equal(orcl.persisted.snapshotValid, true);
    assert.equal(orcl.persisted.snapshot?.requiredMetricsReconciled, true);

    const acn = persistIssuer("ACN");
    assert.equal(acn.persisted.accepted, true, acn.persisted.reason ?? "");
    assert.equal(acn.derivation.metrics.find((row) => row.metric === "annual_revenue")?.scoringEligible, true);
    assert.equal(acn.derivation.metrics.find((row) => row.metric === "net_income")?.scoringEligible, true);
    assert.equal(acn.derivation.metrics.find((row) => row.metric === "annual_diluted_eps")?.scoringEligible, true);
    assert.equal(acn.derivation.metrics.find((row) => row.metric === "shares_outstanding")?.status, "STALE");
    assert.equal(acn.derivation.metrics.find((row) => row.metric === "shares_outstanding")?.scoringEligible, false);
    assert.ok(Math.abs((acn.derivation.metrics.find((row) => row.metric === "ttm_diluted_eps")?.value ?? NaN) - 14.08) < 1e-9);
    assert.equal(acn.persisted.snapshotValid, false);
    assert.equal(acn.persisted.snapshot?.requiredMetricsReconciled, false);

    const stored = orcl.store.readDerivedMetrics({
      issuerCik: "0001341439",
      ticker: "ORCL",
      evidenceHash: orcl.loaded.contentHash,
      reconciliationVersion: orcl.derivation.metrics[0]!.reconciliationVersion,
      identityVersion: orcl.derivation.metrics[0]!.identityVersion,
      parserVersion: orcl.derivation.metrics[0]!.parserVersion,
    });
    assert.equal(stored.status, "ok");
    assert.deepEqual(stored.value, orcl.derivation.metrics);
  });

  it("keeps filing observations non-scoring and reproduces TTM EPS from stored source references", () => {
    const orcl = persistIssuer("ORCL", {
      filingEvidence: [{
        accession: "0001193125-26-277521",
        contentHash: "c44d9b66a03c61b95b3e2fa7404b339bb0535a4f7c0763c53d15c933fd7c9f4a",
        expectedHash: "c44d9b66a03c61b95b3e2fa7404b339bb0535a4f7c0763c53d15c933fd7c9f4a",
        observations: [filingObservation()],
        reviewRequired: true,
      }],
    });
    assert.equal(orcl.persisted.accepted, true, orcl.persisted.reason ?? "");
    assert.equal(orcl.derivation.filingExclusions[0]?.scoringEligible, false);
    assert.equal(orcl.derivation.metrics.every((row) => row.sourceObservationRefs.every((ref) => !ref.includes("filing"))), true);
    const ttm = orcl.derivation.metrics.find((row) => row.metric === "ttm_diluted_eps");
    assert.ok(ttm?.sourceObservationRefs.length);
    const replay = deriveReconciledIssuerEvidence("ORCL", RETRIEVED);
    assert.equal(replay.metrics.find((row) => row.metric === "ttm_diluted_eps")?.value, ttm?.value);
    assert.deepEqual(replay.metrics.find((row) => row.metric === "ttm_diluted_eps")?.sourceObservationRefs, ttm?.sourceObservationRefs);
  });

  it("treats identical retries as idempotent and fails closed on conflicts, invalid hashes, and database writes", () => {
    const first = persistIssuer("ORCL");
    const retry = persistCanonicalDerivation({
      derivation: first.derivation,
      store: first.store,
      expectedHash: first.loaded.contentHash,
      generatedAt: RETRIEVED,
    });
    assert.equal(retry.accepted, true, retry.reason ?? "");
    assert.equal(retry.metricsWrite, "unchanged_identical");
    assert.equal(retry.snapshotWrite, "unchanged_identical");

    const conflict = persistCanonicalDerivation({
      derivation: {
        ...first.derivation,
        metrics: first.derivation.metrics.map((row) => row.metric === "annual_revenue" ? { ...row, value: 1 } : row),
      },
      store: first.store,
      expectedHash: first.loaded.contentHash,
      generatedAt: RETRIEVED,
    });
    assert.equal(conflict.accepted, false);
    assert.equal(conflict.metricsWrite, "conflict_preserved");

    const hashMismatch = persistCanonicalDerivation({
      derivation: first.derivation,
      store: first.store,
      expectedHash: "0".repeat(64),
      generatedAt: RETRIEVED,
    });
    assert.equal(hashMismatch.accepted, false);
    assert.match(hashMismatch.reason ?? "", /hash/);

    const unverified = persistCanonicalDerivation({
      derivation: first.derivation,
      store: new MemoryEvidenceStore(),
      expectedHash: first.loaded.contentHash,
      generatedAt: RETRIEVED,
    });
    assert.equal(unverified.accepted, false);
    assert.match(unverified.reason ?? "", /unverified/);

    const blocked = persistCanonicalDerivation({
      derivation: first.derivation,
      store: createDatabaseEvidenceStore(null),
      expectedHash: first.loaded.contentHash,
      generatedAt: RETRIEVED,
    });
    assert.equal(blocked.accepted, false);
    assert.match(blocked.reason ?? "", /production database writes are blocked/);
  });

  it("refuses to persist derivation that used an invalid source hash", () => {
    const loaded = fixture("CAT");
    const store = new MemoryEvidenceStore();
    storeVerifiedCompanyfactsForPersistence(store, {
      issuerCik: loaded.issuerCik,
      ticker: "CAT",
      rawPayload: loaded.rawPayload,
      expectedHash: loaded.contentHash,
      retrievedAt: RETRIEVED,
    });
    const derivation = deriveCanonicalIssuerEvidence({
      ticker: "CAT",
      issuerCik: loaded.issuerCik,
      rawPayload: loaded.rawPayload,
      expectedHash: "0".repeat(64),
      retrievedAt: RETRIEVED,
    });
    const persisted = persistCanonicalDerivation({
      derivation,
      store,
      expectedHash: loaded.contentHash,
      generatedAt: RETRIEVED,
    });
    assert.equal(derivation.accepted, false);
    assert.equal(persisted.accepted, false);
  });
});

describe("M5 derived-metric writer proposal", { concurrency: false }, () => {
  let db: PGlite;

  before(async () => {
    db = new PGlite();
    await db.exec(BOOTSTRAP);
    await db.exec("set role app_owner");
    await db.exec(PHASE11);
    await db.exec(WRITER);
    await db.exec("reset role");
  });

  it("keeps the proposal unapplied, leaves Phase 11 writers unchanged, and restricts execute to sec_ticker_ingest", async () => {
    assert.match(WRITER, /DRAFT ONLY/);
    assert.doesNotMatch(WRITER, /create or replace function public\.insert_sec_companyfacts_evidence/);
    assert.doesNotMatch(WRITER, /create or replace function public\.insert_sec_filing_evidence/);
    assert.doesNotMatch(WRITER, /alter table public\.sec_canonical_derived_metrics/);
    assert.doesNotMatch(WRITER, /grant insert|grant update|grant delete/i);
    assert.match(PHASE11, /create or replace function public\.insert_sec_companyfacts_evidence/);
    const writer = await db.query<{ prosecdef: boolean; proconfig: string[] | null }>(
      "select prosecdef, proconfig from pg_proc where proname = 'insert_sec_canonical_derived_metrics'",
    );
    assert.equal(writer.rows[0]?.prosecdef, true);
    assert.equal((writer.rows[0]?.proconfig ?? []).some((item) => item === "search_path=" || item === "search_path=\"\""), true);
    await rejects(as(db, "anon", "select public.insert_sec_canonical_derived_metrics('[]'::jsonb)"), /permission denied/);
    await rejects(as(db, "authenticated", "select public.insert_sec_canonical_snapshot_integrity('{}'::jsonb)"), /permission denied/);
    await rejects(as(db, "service_role", "select public.insert_sec_canonical_derived_metrics('[]'::jsonb)"), /permission denied/);
    await rejects(as(db, "sec_ticker_ingest", "insert into public.sec_canonical_derived_metrics (derived_id, issuer_cik, ticker, metric, reconciliation_status, scoring_eligible, source_observation_refs, reconciliation_version, identity_version, parser_version, evidence_hash, validated_at) values ('x','0000018230','CAT','annual_revenue','ACCEPTED',true,'[]'::jsonb,'r','i','p','h', now())"), /permission denied/);
  });

  it("inserts verified derived metrics idempotently and rejects conflicts, invalid hashes, and incomplete valid snapshots", async () => {
    const raw = {
      issuer_cik: "0000018230",
      source_url: "local://companyfacts/CAT",
      source_identity: "0000018230",
      retrieved_at: RETRIEVED,
      content_hash: "hash-cat-persist",
      raw_payload: "{\"cik\":\"0000018230\"}",
    };
    const observations = [{
      issuer_cik: "0000018230",
      taxonomy: "us-gaap",
      concept: "Revenues",
      unit: "USD",
      numeric_value: "100",
      period_start: "2025-01-01",
      period_end: "2025-12-31",
      accession: "0000018230-26-000001",
      parser_version: "m5-phase11-companyfacts-1",
      dimensions: [],
    }];
    await as(db, "sec_ticker_ingest", "select public.insert_sec_companyfacts_evidence($1::jsonb, $2::jsonb)", [JSON.stringify(raw), JSON.stringify(observations)]);
    await as(db, "sec_ticker_ingest", "select public.insert_sec_companyfacts_evidence($1::jsonb, $2::jsonb)", [JSON.stringify(raw), JSON.stringify(observations)]);

    const sourceRef = "0000018230|hash-cat-persist|us-gaap|Revenues|USD|2025-01-01|2025-12-31|0000018230-26-000001|100";
    const metrics = [
      {
        issuer_cik: "0000018230",
        ticker: "CAT",
        metric: "annual_revenue",
        metric_value: 100,
        period_end: "2025-12-31",
        reconciliation_status: "ACCEPTED",
        scoring_eligible: true,
        rejection_reason: null,
        source_observation_refs: [sourceRef],
        reconciliation_version: "m5-phase11-reconciliation-1",
        identity_version: "m5-phase11-local-identity-1",
        parser_version: "m5-phase11-companyfacts-1",
        evidence_hash: "hash-cat-persist",
        validated_at: RETRIEVED,
      },
      {
        issuer_cik: "0000018230",
        ticker: "CAT",
        metric: "net_income",
        metric_value: null,
        period_end: "2025-12-31",
        reconciliation_status: "UNAPPROVED_EQUIVALENCE",
        scoring_eligible: false,
        rejection_reason: "unapproved equivalence",
        source_observation_refs: [],
        reconciliation_version: "m5-phase11-reconciliation-1",
        identity_version: "m5-phase11-local-identity-1",
        parser_version: "m5-phase11-companyfacts-1",
        evidence_hash: "hash-cat-persist",
        validated_at: RETRIEVED,
      },
    ];
    const inserted = await as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb) as status", [JSON.stringify(metrics)]);
    assert.equal((inserted.rows[0] as { status: string }).status, "inserted");
    const retry = await as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb) as status", [JSON.stringify(metrics)]);
    assert.equal((retry.rows[0] as { status: string }).status, "unchanged_identical");
    await rejects(
      as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb)", [JSON.stringify(metrics.map((row) => row.metric === "annual_revenue" ? { ...row, metric_value: 101 } : row))]),
      /conflicting derived metric version rejected/,
    );
    await rejects(
      as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb)", [JSON.stringify(metrics.map((row) => ({ ...row, evidence_hash: "missing-hash", source_observation_refs: row.source_observation_refs.map((ref) => ref.replace("hash-cat-persist", "missing-hash")) })))]),
      /unverified source evidence rejected/,
    );

    const incompleteValid = {
      snapshot_id: "0000018230|CAT|hash-cat-persist|m5-phase11-reconciliation-1|m5-phase11-local-identity-1|m5-phase2-inline-xbrl-1",
      ticker: "CAT",
      issuer_cik: "0000018230",
      methodology_version: "5",
      reconciliation_version: "m5-phase11-reconciliation-1",
      identity_map_version: "m5-phase11-local-identity-1",
      parser_version: "m5-phase2-inline-xbrl-1",
      evidence_hash: "hash-cat-persist",
      universe_version: "published-518-v1",
      scoring_path: "canonical-stored-data",
      generated_at: RETRIEVED,
      metric_freshness: { annual_revenue: { status: "ACCEPTED", scoringEligible: true, periodEnd: "2025-12-31", rejectionReason: null } },
      required_metrics_reconciled: true,
    };
    await rejects(
      as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_snapshot_integrity($1::jsonb)", [JSON.stringify(incompleteValid)]),
      /incomplete(?: or inconsistent)? snapshot cannot be marked valid/,
    );
    const incomplete = { ...incompleteValid, required_metrics_reconciled: false };
    const snapshot = await as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_snapshot_integrity($1::jsonb) as status", [JSON.stringify(incomplete)]);
    assert.equal((snapshot.rows[0] as { status: string }).status, "inserted");
    const snapshotRetry = await as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_snapshot_integrity($1::jsonb) as status", [JSON.stringify(incomplete)]);
    assert.equal((snapshotRetry.rows[0] as { status: string }).status, "unchanged_identical");
    const rows = await as(db, "service_role", "select metric, scoring_eligible from public.sec_canonical_derived_metrics order by metric");
    assert.equal(rows.rows.length, 2);
    await rejects(as(db, "service_role", "update public.sec_canonical_derived_metrics set scoring_eligible = true"), /permission denied|immutable/);
  });

  it("can persist a real ORCL accepted metric payload against matching stored observations", async () => {
    const loaded = fixture("ORCL");
    const observations = extractCompanyfactsObservations({
      issuerCik: loaded.issuerCik,
      ticker: "ORCL",
      payload: JSON.parse(loaded.rawPayload),
      contentHash: loaded.contentHash,
    });
    const derivation = deriveReconciledIssuerEvidence("ORCL", RETRIEVED);
    const revenue = derivation.metrics.find((row) => row.metric === "annual_revenue");
    assert.ok(revenue?.sourceObservationRefs[0]);
    const source = observations.find((row) => revenue!.sourceObservationRefs[0] === [
      row.issuerCik,
      row.contentHash,
      row.taxonomy,
      row.concept,
      row.unit,
      row.periodStart ?? "",
      row.periodEnd,
      row.accession ?? "",
      String(row.value),
    ].join("|"));
    assert.ok(source);
    await as(db, "sec_ticker_ingest", "select public.insert_sec_companyfacts_evidence($1::jsonb, $2::jsonb)", [
      JSON.stringify({
        issuer_cik: loaded.issuerCik,
        source_url: "local://companyfacts/ORCL",
        source_identity: loaded.issuerCik,
        retrieved_at: RETRIEVED,
        content_hash: loaded.contentHash,
        raw_payload: "{\"cik\":\"0001341439\"}",
      }),
      JSON.stringify([{
        issuer_cik: source.issuerCik,
        taxonomy: source.taxonomy,
        concept: source.concept,
        unit: source.unit,
        numeric_value: String(source.value),
        period_start: source.periodStart,
        period_end: source.periodEnd,
        accession: source.accession,
        parser_version: source.parserVersion,
        dimensions: source.dimensions,
      }]),
    ]);
    const payload = derivedMetricWriterPayload([revenue!]);
    const inserted = await as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb) as status", [JSON.stringify(payload)]);
    assert.equal((inserted.rows[0] as { status: string }).status, "inserted");
    const snapshot = snapshotWriterPayload({
      snapshotId: [loaded.issuerCik, "ORCL", loaded.contentHash, "m5-phase11-reconciliation-1", "m5-phase11-local-identity-1", "m5-phase2-inline-xbrl-1"].join("|"),
      ticker: "ORCL",
      issuerCik: loaded.issuerCik,
      methodologyVersion: "5",
      reconciliationVersion: "m5-phase11-reconciliation-1",
      identityMapVersion: "m5-phase11-local-identity-1",
      parserVersion: "m5-phase2-inline-xbrl-1",
      evidenceHash: loaded.contentHash,
      universeVersion: "published-518-v1",
      scoringPath: "canonical-stored-data",
      generatedAt: RETRIEVED,
      metricFreshness: {},
      requiredMetricsReconciled: false,
    });
    const stored = await as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_snapshot_integrity($1::jsonb) as status", [JSON.stringify(snapshot)]);
    assert.equal((stored.rows[0] as { status: string }).status, "inserted");
  });
});
