import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  buildDerivedCanaryIssuerPayload,
  buildDerivedCanaryPayloads,
  companyfactsWriterObservation,
  observationIdFromDerivationRef,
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

describe("M5 three-issuer derived-metric canary payloads", { concurrency: false }, () => {
  it("serializes accepted CAT, ORCL, and ACN metrics and preserves fail-closed snapshot status", () => {
    const [cat, orcl, acn] = buildDerivedCanaryPayloads();
    assert.equal(cat.evidenceHash, "0fe50d57bf90ee91f2997ca309353b4b86c2adc192ba9c469623ea7c2f52cfb7");
    assert.equal(orcl.evidenceHash, "715c9a7a161d9f14ee25ac532fc037304b9aa56eb9eb51ec609aa89b6e6fc785");
    assert.equal(acn.evidenceHash, "aafa8f1a1fa49d7a71cb38a8628c520cb5e55ee31eea833294ddc7e91d2127a9");

    assert.deepEqual(cat.acceptedMetrics.map((row) => row.metric), [
      "annual_diluted_eps",
      "annual_revenue",
      "shares_outstanding",
      "ttm_diluted_eps",
    ]);
    assert.equal(cat.rejectedMetrics.find((row) => row.metric === "net_income")?.status, "UNAPPROVED_EQUIVALENCE");
    assert.equal(cat.snapshot.required_metrics_reconciled, false);
    assert.equal(cat.snapshotValid, false);
    assert.equal(cat.acceptedMetrics.find((row) => row.metric === "ttm_diluted_eps")?.source_observation_refs.length, 5);

    assert.equal(orcl.acceptedMetrics.length, 6);
    assert.equal(orcl.rejectedMetrics.length, 0);
    assert.equal(orcl.snapshot.required_metrics_reconciled, true);
    assert.equal(orcl.snapshotValid, true);
    assert.equal(orcl.acceptedMetrics.find((row) => row.metric === "ttm_diluted_eps")?.source_observation_refs.length, 5);

    assert.deepEqual(acn.acceptedMetrics.map((row) => row.metric), [
      "annual_diluted_eps",
      "annual_revenue",
      "net_income",
      "net_margin",
      "ttm_diluted_eps",
    ]);
    assert.equal(acn.rejectedMetrics.find((row) => row.metric === "shares_outstanding")?.status, "STALE");
    assert.equal(acn.snapshot.required_metrics_reconciled, false);
    assert.equal(acn.snapshotValid, false);
    assert.equal(acn.acceptedMetrics.find((row) => row.metric === "ttm_diluted_eps")?.source_observation_refs.length, 4);

    for (const payload of [cat, orcl, acn]) {
      assert.equal(payload.acceptedMetrics.every((row) => row.scoring_eligible && row.parser_version === COMPANYFACTS_PARSER_VERSION), true);
      assert.equal(payload.snapshot.parser_version, COMPANYFACTS_PARSER_VERSION);
      assert.equal(payload.acceptedMetrics.every((row) => row.source_observation_refs.every((ref) => !ref.includes("filing"))), true);
      for (const metric of payload.acceptedMetrics) {
        for (const ref of metric.source_observation_refs) {
          assert.equal(ref.split("|").length, 9);
          assert.ok(observationIdFromDerivationRef(ref));
        }
      }
    }
  });
});

describe("M5 three-issuer derived-metric SQL writer canary", { concurrency: false }, () => {
  let db: PGlite;

  before(async () => {
    db = new PGlite();
    await db.exec(BOOTSTRAP);
    await db.exec("set role app_owner");
    await db.exec(PHASE11);
    await db.exec(WRITER);
    await db.exec("reset role");
  });

  it("keeps the parser correction unapplied and records the installed lookup gap", () => {
    assert.match(CORRECTION, /DRAFT ONLY/);
    assert.match(WRITER, /stored.identity_version = p_snapshot->>'identity_map_version'/);
    const snapshotWriter = WRITER.slice(WRITER.indexOf("insert_sec_canonical_snapshot_integrity"));
    const requiredLookup = snapshotWriter.slice(
      snapshotWriter.indexOf("if coalesce((p_snapshot->>'required_metrics_reconciled')"),
      snapshotWriter.indexOf("select *\n  into existing"),
    );
    assert.match(requiredLookup, /stored.identity_version = p_snapshot->>'identity_map_version'/);
    assert.doesNotMatch(requiredLookup, /parser_version/);
    assert.match(CORRECTION, /metric_row.parser_version is distinct from p_snapshot->>'parser_version'/);
  });

  it("inserts the three-issuer accepted payloads, retries identically, and keeps rejected metrics out", async () => {
    const expected = { CAT: 4, ORCL: 6, ACN: 5 };
    for (const ticker of ["CAT", "ORCL", "ACN"] as const) {
      const payload = await seedIssuer(db, ticker);
      const inserted = await as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb) as status", [
        JSON.stringify(payload.acceptedMetrics),
      ]);
      assert.equal((inserted.rows[0] as { status: string }).status, "inserted");
      const retry = await as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb) as status", [
        JSON.stringify(payload.acceptedMetrics),
      ]);
      assert.equal((retry.rows[0] as { status: string }).status, "unchanged_identical");
      const snapshot = await as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_snapshot_integrity($1::jsonb) as status", [
        JSON.stringify(payload.snapshot),
      ]);
      assert.equal((snapshot.rows[0] as { status: string }).status, "inserted");
      const snapshotRetry = await as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_snapshot_integrity($1::jsonb) as status", [
        JSON.stringify(payload.snapshot),
      ]);
      assert.equal((snapshotRetry.rows[0] as { status: string }).status, "unchanged_identical");
      const count = await as(db, "service_role", "select count(*)::int as n from public.sec_canonical_derived_metrics where ticker = $1", [ticker]);
      assert.equal((count.rows[0] as { n: number }).n, expected[ticker]);
    }
    const totals = await as(db, "service_role", "select (select count(*)::int from public.sec_canonical_derived_metrics) as metrics, (select count(*)::int from public.sec_canonical_snapshot_integrity) as snapshots");
    assert.equal((totals.rows[0] as { metrics: number; snapshots: number }).metrics, 15);
    assert.equal((totals.rows[0] as { metrics: number; snapshots: number }).snapshots, 3);
    const rejected = await as(db, "service_role", "select ticker, metric from public.sec_canonical_derived_metrics where scoring_eligible = false");
    assert.equal(rejected.rows.length, 0);
  });

  it("rejects conflicting retries, mixed identical/new batches, invalid lineage, and incomplete valid snapshots", async () => {
    const cat = buildDerivedCanaryIssuerPayload("CAT");
    const orcl = buildDerivedCanaryIssuerPayload("ORCL");
    await rejects(
      as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb)", [
        JSON.stringify(cat.acceptedMetrics.map((row) => row.metric === "annual_revenue" ? { ...row, metric_value: 1 } : row)),
      ]),
      /conflicting derived metric version rejected/,
    );

    const mixed = [
      cat.acceptedMetrics[0],
      { ...cat.acceptedMetrics[1], metric: "annual_revenue_copy" },
    ];
    await rejects(
      as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb)", [JSON.stringify(mixed)]),
      /partial derived metric retry rejected/,
    );
    const afterMixed = await as(db, "service_role", "select count(*)::int as n from public.sec_canonical_derived_metrics where ticker = 'CAT'");
    assert.equal((afterMixed.rows[0] as { n: number }).n, 4);

    await rejects(
      as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb)", [
        JSON.stringify(cat.acceptedMetrics.map((row) => ({ ...row, evidence_hash: "0".repeat(64) }))),
      ]),
      /unverified source evidence rejected/,
    );
    await rejects(
      as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb)", [
        JSON.stringify(cat.acceptedMetrics.map((row) => row.metric === "annual_revenue"
          ? { ...row, source_observation_refs: ["not-a-reproducible-ref"] }
          : row)),
      ]),
      /source observation reference is not reproducible/,
    );
    await rejects(
      as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb)", [
        JSON.stringify(cat.acceptedMetrics.map((row, index) => index === 0 ? { ...row, ticker: "ORCL" } : row)),
      ]),
      /derived metric ticker does not match the issuer/,
    );
    await rejects(
      as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb)", [
        JSON.stringify(orcl.acceptedMetrics.map((row, index) => index === 1 ? { ...row, issuer_cik: cat.issuerCik } : row)),
      ]),
      /derived metric CIK does not match the issuer/,
    );
    await rejects(
      as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb)", [
        JSON.stringify(cat.acceptedMetrics.map((row) => row.metric === "annual_revenue"
          ? { ...row, source_observation_refs: [row.source_observation_refs[0]!.replace("Revenues", "RevenueMissing")] }
          : row)),
      ]),
      /source observation is missing/,
    );
    await rejects(
      as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb)", [
        JSON.stringify(cat.acceptedMetrics.map((row, index) => index === 0 ? { ...row, parser_version: "other-parser" } : row)),
      ]),
      /derived metric versions do not match/,
    );
    await rejects(
      as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_snapshot_integrity($1::jsonb)", [
        JSON.stringify({ ...cat.snapshot, required_metrics_reconciled: true }),
      ]),
      /incomplete(?: or inconsistent)? snapshot cannot be marked valid/,
    );
    await rejects(
      as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_snapshot_integrity($1::jsonb)", [
        JSON.stringify({ ...orcl.snapshot, snapshot_id: `${orcl.snapshot.snapshot_id}|mismatch`, reconciliation_version: "other-reconciliation", required_metrics_reconciled: true }),
      ]),
      /incomplete(?: or inconsistent)? snapshot cannot be marked valid/,
    );
  });

  it("rejects review-required, stale, and unapproved scoring writes and rolls back a failed batch", async () => {
    const isolated = new PGlite();
    await isolated.exec(BOOTSTRAP);
    await isolated.exec("set role app_owner");
    await isolated.exec(PHASE11);
    await isolated.exec(WRITER);
    await isolated.exec("reset role");
    const cat = buildDerivedCanaryIssuerPayload("CAT");
    const reviewRef = cat.acceptedMetrics.find((row) => row.metric === "annual_revenue")!.source_observation_refs[0]!;
    const reviewId = observationIdFromDerivationRef(reviewRef);
    await as(isolated, "sec_ticker_ingest", "select public.insert_sec_companyfacts_evidence($1::jsonb, $2::jsonb)", [
      JSON.stringify({
        issuer_cik: cat.issuerCik,
        source_url: "local://companyfacts/CAT",
        source_identity: cat.issuerCik,
        retrieved_at: cat.retrievedAt,
        content_hash: cat.evidenceHash,
        raw_payload: `{"cik":"${cat.issuerCik}"}`,
      }),
      JSON.stringify(cat.referencedObservations.map((row) => ({
        ...companyfactsWriterObservation(row),
        observation_status: observationIdFromDerivationRef(
          [
            row.issuerCik,
            row.contentHash,
            row.taxonomy,
            row.concept,
            row.unit,
            row.periodStart ?? "",
            row.periodEnd,
            row.accession ?? "",
            String(row.value),
          ].join("|"),
        ) === reviewId ? "review_required" : row.observationStatus,
      }))),
    ]);
    await rejects(
      as(isolated, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb)", [JSON.stringify(cat.acceptedMetrics)]),
      /unverified or review-required source observation rejected/,
    );
    const afterReview = await isolated.query<{ n: number }>("select count(*)::int as n from public.sec_canonical_derived_metrics");
    assert.equal(afterReview.rows[0]?.n, 0);

    const preserved = new PGlite();
    await preserved.exec(BOOTSTRAP);
    await preserved.exec("set role app_owner");
    await preserved.exec(PHASE11);
    await preserved.exec(WRITER);
    await preserved.exec("reset role");
    await seedIssuer(preserved, "CAT");
    await rejects(
      as(preserved, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb)", [
        JSON.stringify([{
          ...cat.acceptedMetrics[0],
          metric: "net_income",
          metric_value: 1,
          reconciliation_status: "UNAPPROVED_EQUIVALENCE",
          scoring_eligible: true,
        }]),
      ]),
      /unsupported or stale values cannot be persisted as scoring-eligible/,
    );
    await rejects(
      as(preserved, "sec_ticker_ingest", "select public.insert_sec_canonical_derived_metrics($1::jsonb)", [
        JSON.stringify([{
          ...cat.acceptedMetrics[0],
          metric: "shares_outstanding",
          metric_value: 1,
          reconciliation_status: "STALE",
          scoring_eligible: true,
        }]),
      ]),
      /unsupported or stale values cannot be persisted as scoring-eligible/,
    );

    await preserved.exec("begin");
    await preserved.exec("set local role sec_ticker_ingest");
    await preserved.query("select public.insert_sec_canonical_derived_metrics($1::jsonb)", [JSON.stringify(cat.acceptedMetrics)]);
    await assert.rejects(
      preserved.query("select public.insert_sec_canonical_derived_metrics($1::jsonb)", [
        JSON.stringify(cat.acceptedMetrics.map((row) => row.metric === "annual_revenue" ? { ...row, metric_value: 1 } : row)),
      ]),
    );
    await preserved.exec("rollback");
    const rolledBack = await preserved.query<{ n: number }>("select count(*)::int as n from public.sec_canonical_derived_metrics");
    assert.equal(rolledBack.rows[0]?.n, 0);
    await isolated.close();
    await preserved.close();
  });

  it("shows the installed snapshot writer still accepts a parser-version mismatch until the correction is applied", async () => {
    const orcl = buildDerivedCanaryIssuerPayload("ORCL");
    const stored = await as(db, "service_role", "select parser_version from public.sec_canonical_derived_metrics where ticker = 'ORCL' and metric = 'annual_revenue'");
    assert.equal((stored.rows[0] as { parser_version: string }).parser_version, COMPANYFACTS_PARSER_VERSION);
    assert.equal(orcl.snapshot.parser_version, COMPANYFACTS_PARSER_VERSION);
    const accepted = await as(db, "service_role", "select required_metrics_reconciled from public.sec_canonical_snapshot_integrity where ticker = 'ORCL' and parser_version = $1", [COMPANYFACTS_PARSER_VERSION]);
    assert.equal((accepted.rows[0] as { required_metrics_reconciled: boolean }).required_metrics_reconciled, true);
    const parserMismatch = await as(db, "sec_ticker_ingest", "select public.insert_sec_canonical_snapshot_integrity($1::jsonb) as status", [
      JSON.stringify({
        ...orcl.snapshot,
        snapshot_id: orcl.snapshot.snapshot_id.replace(orcl.snapshot.parser_version, "other-parser"),
        parser_version: "other-parser",
        required_metrics_reconciled: true,
      }),
    ]);
    assert.equal((parserMismatch.rows[0] as { status: string }).status, "inserted");
  });
});
