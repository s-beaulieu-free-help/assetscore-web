import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  createDatabaseEvidenceStore,
  isDatabaseEvidenceStore,
  type EvidenceQueryClient,
} from "./canonical-evidence-database";
import {
  activateEvidenceStoreAdapter,
} from "./canonical-evidence-select";
import {
  createEvidenceQueryClientFromEnvironment,
  evidenceDatabasePoolConfig,
} from "./canonical-evidence-query-client";
import {
  buildDerivedCanaryIssuerPayload,
  type DerivedCanaryTicker,
} from "./canonical-derived-canary";
import { loadReconciledCompanyfactsFixture } from "./canonical-derivation";
import {
  canonicalMetadataFromStoredScore,
  clearCanonicalStoredDataCache,
  evaluateDatabaseScoringEligibility,
  loadLocalCompanyfacts,
  preloadCanonicalCompanyfacts,
  reconcileCanonicalStoredEvidence,
  scoreCanonicalStoredData,
} from "./canonical-stored-data";
import { currentEvidenceStore, rawContentHash, resetEvidenceStoreAdapter } from "./canonical-evidence-store";
import { validateCanonicalSnapshot } from "./canonical-snapshot-integrity";
import { scoreSnapshot } from "./score";
import { buildOnDemandSnapshot, scoreOnDemandSnapshot } from "./on-demand-snapshot";
import { IsolatedMarketStore } from "./isolated-market-store";
import { activateFilesystemEvidenceStoreForTests } from "./m5-test-evidence";
import type { FilingObservation } from "./xbrl-observation";

const CAT_CIK = "0000018230";
const ORCL_CIK = "0001341439";
const ACN_CIK = "0001467373";
const RETRIEVED = "2026-12-26T00:00:00.000Z";
const DRAFT = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase11", "database-schema-proposal.sql"), "utf8");

function catPayload() {
  const payload = loadLocalCompanyfacts(CAT_CIK);
  assert.ok(payload);
  return payload;
}

function catRaw() {
  return JSON.stringify(catPayload());
}

function bars() {
  return [
    { trading_date: "2025-12-01", high: 160, low: 120, close: 140 },
    { trading_date: "2026-06-20", high: 155, low: 125, close: 145 },
    { trading_date: "2026-12-18", high: 158, low: 130, close: 150 },
  ];
}

function fakeClient(handler: (sql: string, params?: unknown[]) => Promise<unknown[]>): EvidenceQueryClient {
  return {
    async query<T>(sql: string, params?: unknown[]) {
      return await handler(sql, params) as T[];
    },
  };
}

function issuerFixture(ticker: DerivedCanaryTicker) {
  const payload = buildDerivedCanaryIssuerPayload(ticker, RETRIEVED);
  const loaded = loadReconciledCompanyfactsFixture(payload.issuerCik);
  assert.ok(loaded);
  return { payload, loaded };
}

function companyfactsRow(ticker: DerivedCanaryTicker) {
  const { payload, loaded } = issuerFixture(ticker);
  return {
    issuer_cik: payload.issuerCik,
    source_url: `local://companyfacts/${ticker}`,
    retrieved_at: RETRIEVED,
    source_identity: payload.issuerCik,
    content_hash: loaded.contentHash,
    raw_payload: loaded.rawPayload,
  };
}

function routingClient(options: {
  companyfacts?: unknown[];
  snapshots?: unknown[];
  metrics?: unknown[];
  failOn?: string;
} = {}): EvidenceQueryClient {
  return fakeClient(async (sql, params) => {
    if (options.failOn && sql.includes(options.failOn)) {
      throw new Error(`relation public.${options.failOn} query failed`);
    }
    const cik = String(params?.[0] ?? "");
    const ticker = String(params?.[1] ?? "");
    if (sql.includes("sec_companyfacts_raw")) {
      return (options.companyfacts ?? []).filter((row) => String((row as { issuer_cik?: string }).issuer_cik ?? "") === cik);
    }
    if (sql.includes("sec_canonical_snapshot_integrity")) {
      return (options.snapshots ?? []).filter((row) => {
        const item = row as { issuer_cik?: string; ticker?: string };
        return String(item.issuer_cik ?? "") === cik && (!ticker || String(item.ticker ?? "") === ticker);
      });
    }
    if (sql.includes("sec_canonical_derived_metrics")) {
      return (options.metrics ?? []).filter((row) => {
        const item = row as { issuer_cik?: string; ticker?: string };
        return String(item.issuer_cik ?? "") === cik && (!ticker || String(item.ticker ?? "") === ticker);
      });
    }
    return [];
  });
}

function canaryClient(tickers: DerivedCanaryTicker[], extras: {
  mutateSnapshot?: (ticker: DerivedCanaryTicker, row: Record<string, unknown>) => Record<string, unknown>;
  mutateMetrics?: (ticker: DerivedCanaryTicker, rows: Record<string, unknown>[]) => Record<string, unknown>[];
  omit?: DerivedCanaryTicker[];
} = {}) {
  const selected = tickers.filter((ticker) => !extras.omit?.includes(ticker));
  const companyfacts = selected.map((ticker) => companyfactsRow(ticker));
  const snapshots = selected.map((ticker) => {
    const row = { ...issuerFixture(ticker).payload.snapshot } as Record<string, unknown>;
    return extras.mutateSnapshot ? extras.mutateSnapshot(ticker, row) : row;
  });
  const metrics = selected.flatMap((ticker) => {
    const rows = issuerFixture(ticker).payload.acceptedMetrics.map((row) => ({ ...row })) as Record<string, unknown>[];
    return extras.mutateMetrics ? extras.mutateMetrics(ticker, rows) : rows;
  });
  return routingClient({ companyfacts, snapshots, metrics });
}

async function activateCanary(tickers: DerivedCanaryTicker[], extras: Parameters<typeof canaryClient>[1] = {}) {
  const client = canaryClient(tickers, extras);
  const store = activateEvidenceStoreAdapter({ kind: "database", databaseClient: client });
  assert.equal(isDatabaseEvidenceStore(store), true);
  clearCanonicalStoredDataCache();
  for (const ticker of tickers) {
    const cik = issuerFixture(ticker).payload.issuerCik;
    if (isDatabaseEvidenceStore(store)) await store.preloadScoringEvidence(cik, ticker);
  }
  return store;
}

function scoreIssuer(ticker: string, issuerCik: string, extras: { filingObservations?: FilingObservation[] } = {}) {
  return scoreCanonicalStoredData({
    ticker,
    issuerCik,
    price: 150,
    bars: bars(),
    coverageGates: false,
    retrievedAt: RETRIEVED,
    filingObservations: extras.filingObservations,
  });
}

function scoredValue(inputs: ReturnType<typeof scoreCanonicalStoredData>) {
  return scoreSnapshot({
    price: inputs.price,
    pe: inputs.pe,
    revenueGrowth: inputs.revenueGrowth,
    netMargin: inputs.netMargin,
    currentRatio: inputs.currentRatio,
    debtToEquity: inputs.debtToEquity,
    revenue: inputs.revenue,
    operatingIncome: inputs.operatingIncome,
    shareholdersEquity: inputs.shareholdersEquity,
    operatingCashFlow: inputs.operatingCashFlow,
    cash: inputs.cash,
    currentLiabilities: inputs.currentLiabilities,
    currentAssets: inputs.currentAssets,
    inventory: inputs.inventory,
    totalDebt: inputs.totalDebt,
    interestExpense: inputs.interestExpense,
    exceptionalGainLoss: inputs.exceptionalGainLoss,
    yearLow: inputs.yearLow,
    yearHigh: inputs.yearHigh,
    history: inputs.history,
    sector: inputs.sector,
    industry: inputs.industry,
    statementDate: inputs.statementDate,
  }).score;
}

afterEach(() => {
  resetEvidenceStoreAdapter();
  activateFilesystemEvidenceStoreForTests();
  clearCanonicalStoredDataCache();
});

describe("M5 database evidence adapter", { concurrency: false }, () => {
  it("stays fail-closed without a query client or database URL", () => {
    const disconnected = createDatabaseEvidenceStore(null);
    assert.equal(disconnected.readCompanyfacts(CAT_CIK).status, "store_failure");
    assert.equal(createEvidenceQueryClientFromEnvironment({ NODE_ENV: "test" }), null);
    activateEvidenceStoreAdapter({ kind: "database", databaseClient: null });
    const missing = reconcileCanonicalStoredEvidence({ ticker: "CAT", retrievedAt: RETRIEVED });
    assert.equal(missing.identityValid, false);
    assert.match(missing.rejectionReason ?? "", /not connected/);
    activateFilesystemEvidenceStoreForTests();
  });

  it("rejects insecure evidence database TLS modes and does not invent a client from an empty URL", () => {
    assert.throws(() => evidenceDatabasePoolConfig("postgresql://reader@localhost:5432/postgres?sslmode=disable"), /insecure TLS/);
    assert.equal(createEvidenceQueryClientFromEnvironment({ NODE_ENV: "test", ASSETSCORE_EVIDENCE_DATABASE_URL: "   " }), null);
  });

  it("loads hash-checked Companyfacts for sync scoring after preload and rejects writes", async () => {
    const raw = catRaw();
    const hash = rawContentHash(raw);
    const store = createDatabaseEvidenceStore(fakeClient(async (_sql, params) => {
      assert.equal(params?.[0], CAT_CIK);
      return [{
        issuer_cik: CAT_CIK,
        source_url: "https://data.sec.gov/api/xbrl/companyfacts/CIK0000018230.json",
        retrieved_at: RETRIEVED,
        source_identity: CAT_CIK,
        content_hash: hash,
        raw_payload: raw,
      }];
    }));
    assert.equal(store.readCompanyfacts(CAT_CIK).reason, "database Companyfacts evidence has not been loaded");
    const loaded = await store.preloadCompanyfacts(CAT_CIK);
    assert.equal(loaded.status, "ok");
    assert.equal(store.readCompanyfacts(CAT_CIK).status, "ok");
    assert.equal(store.writeCompanyfacts({
      issuerCik: CAT_CIK,
      sourceUrl: "local://test",
      retrievedAt: RETRIEVED,
      sourceIdentity: CAT_CIK,
      rawPayload: raw,
      contentHash: hash,
      payload: catPayload(),
    }).status, "rejected");

    activateEvidenceStoreAdapter({
      kind: "database",
      databaseClient: routingClient({
        companyfacts: [{
          issuer_cik: CAT_CIK,
          source_url: "https://data.sec.gov/api/xbrl/companyfacts/CIK0000018230.json",
          retrieved_at: RETRIEVED,
          source_identity: CAT_CIK,
          content_hash: hash,
          raw_payload: raw,
        }],
      }),
    });
    clearCanonicalStoredDataCache();
    const before = reconcileCanonicalStoredEvidence({ ticker: "CAT", retrievedAt: RETRIEVED });
    assert.equal(before.identityValid, false);
    assert.match(before.rejectionReason ?? "", /has not been loaded/);
    await preloadCanonicalCompanyfacts("CAT");
    const after = reconcileCanonicalStoredEvidence({ ticker: "CAT", retrievedAt: RETRIEVED });
    assert.equal(after.identityValid, true);
    const scored = scoreCanonicalStoredData({ ticker: "CAT", price: 150, bars: bars(), coverageGates: false, retrievedAt: RETRIEVED });
    assert.equal(scored.revenue, null);
    assert.equal(scored.eps, null);
    assert.equal(scoredValue(scored), null);
    activateFilesystemEvidenceStoreForTests();
    resetEvidenceStoreAdapter();
    activateFilesystemEvidenceStoreForTests();
  });

  it("fails closed on hash mismatch, missing rows, and query errors", async () => {
    const raw = catRaw();
    const mismatch = createDatabaseEvidenceStore(fakeClient(async () => [{
      issuer_cik: CAT_CIK,
      source_url: "local://mismatch",
      retrieved_at: RETRIEVED,
      source_identity: CAT_CIK,
      content_hash: "deadbeef",
      raw_payload: raw,
    }]));
    assert.equal((await mismatch.preloadCompanyfacts(CAT_CIK)).status, "hash_mismatch");
    assert.equal(mismatch.readCompanyfacts(CAT_CIK).status, "hash_mismatch");

    const missing = createDatabaseEvidenceStore(fakeClient(async () => []));
    assert.equal((await missing.preloadCompanyfacts(CAT_CIK)).status, "missing");

    const failed = createDatabaseEvidenceStore(fakeClient(async () => {
      throw new Error("relation public.sec_companyfacts_raw does not exist");
    }));
    const error = await failed.preloadCompanyfacts(CAT_CIK);
    assert.equal(error.status, "store_failure");
    assert.match(error.reason ?? "", /sec_companyfacts_raw/);
  });

  it("reads the Phase 11 Companyfacts table through PGlite and keeps writes closed", async () => {
    const db = new PGlite();
    await db.exec(`
      create role anon nologin noinherit;
      create role authenticated nologin noinherit;
      create role service_role nologin noinherit bypassrls;
      create role sec_ticker_ingest nologin noinherit;
      create role app_owner login createrole;
      grant usage, create on schema public to app_owner with grant option;
      grant usage on schema public to anon, authenticated, service_role, sec_ticker_ingest;
    `);
    await db.exec(DRAFT);
    const raw = catRaw();
    const hash = rawContentHash(raw);
    await db.query(
      `insert into public.sec_companyfacts_raw
        (raw_id, issuer_cik, source_url, source_identity, retrieved_at, content_hash, raw_payload)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      ["cat-raw", CAT_CIK, "local://pglite/CAT", CAT_CIK, RETRIEVED, hash, raw],
    );
    const store = createDatabaseEvidenceStore({
      async query<T>(sql: string, params: unknown[] = []) {
        const result = await db.query(sql, params);
        return result.rows as T[];
      },
    });
    const loaded = await store.preloadCompanyfacts(CAT_CIK);
    assert.equal(loaded.status, "ok");
    assert.equal(loaded.value?.contentHash, hash);
    assert.equal(store.writeCompanyfacts({
      issuerCik: CAT_CIK,
      sourceUrl: "local://pglite/CAT",
      retrievedAt: RETRIEVED,
      sourceIdentity: CAT_CIK,
      rawPayload: raw,
      contentHash: hash,
      payload: catPayload(),
    }).reason, "database writes must use the restricted ingestion writer");
    await db.close();
  });
});

describe("M5 fail-closed canonical scoring integration", { concurrency: false }, () => {
  it("scores only a valid persisted snapshot and leaves incomplete or missing evidence unscored", async () => {
    await activateCanary(["ORCL", "CAT", "ACN"]);

    const orcl = scoreIssuer("ORCL", ORCL_CIK);
    const orclEligibility = evaluateDatabaseScoringEligibility({
      ticker: "ORCL",
      issuerCik: ORCL_CIK,
      evidenceHash: orcl.bundle.evidenceHash,
      companyfacts: loadReconciledCompanyfactsFixture(ORCL_CIK) ? JSON.parse(loadReconciledCompanyfactsFixture(ORCL_CIK)!.rawPayload) : null,
    });
    assert.equal(orclEligibility.eligible, true);
    assert.equal(orcl.revenue != null, true);
    assert.equal(orcl.eps != null, true);
    assert.equal(orcl.shares != null, true);
    assert.equal(orclEligibility.metrics.some((row) => row.metric === "annual_diluted_eps" && row.scoringEligible), true);
    assert.equal(orcl.eps, orclEligibility.metrics.find((row) => row.metric === "ttm_diluted_eps")?.value);
    assert.notEqual(orcl.eps, orclEligibility.metrics.find((row) => row.metric === "annual_diluted_eps")?.value);
    const orclSnapshot = {
      symbol: "ORCL",
      revenue: orcl.revenue,
      eps: orcl.eps,
      marketCap: orcl.marketCap,
      canonicalMetadata: canonicalMetadataFromStoredScore(orcl),
    };
    assert.equal(validateCanonicalSnapshot(orclSnapshot).accepted, true);
    assert.equal(typeof scoredValue(orcl) === "number" || orcl.revenue != null, true);

    for (const [ticker, cik] of [["CAT", CAT_CIK], ["ACN", ACN_CIK]] as const) {
      const scored = scoreIssuer(ticker, cik);
      const eligibility = evaluateDatabaseScoringEligibility({
        ticker,
        issuerCik: cik,
        evidenceHash: scored.bundle.evidenceHash,
        companyfacts: JSON.parse(loadReconciledCompanyfactsFixture(cik)!.rawPayload),
      });
      assert.equal(eligibility.eligible, false);
      assert.match(eligibility.reason ?? "", /required metrics were not reconciled|not scoring-eligible/);
      assert.equal(scored.revenue, null);
      assert.equal(scored.eps, null);
      assert.equal(scored.shares, null);
      assert.equal(scoredValue(scored), null);
      assert.equal(validateCanonicalSnapshot({
        symbol: ticker,
        revenue: scored.revenue,
        eps: scored.eps,
        marketCap: scored.marketCap,
        canonicalMetadata: canonicalMetadataFromStoredScore(scored),
      }).accepted, false);
    }

    resetEvidenceStoreAdapter();
    activateEvidenceStoreAdapter({ kind: "database", databaseClient: routingClient() });
    const missingStore = currentEvidenceStore();
    if (isDatabaseEvidenceStore(missingStore)) await missingStore.preloadScoringEvidence(ORCL_CIK, "ORCL");
    const missing = scoreIssuer("ORCL", ORCL_CIK);
    assert.equal(missing.bundle.identityValid, false);
    assert.equal(missing.revenue, null);
    assert.equal(scoredValue(missing), null);
  });

  it("never promotes filing observations and keeps missing derived metrics missing", async () => {
    await activateCanary(["ORCL"]);
    const filing: FilingObservation = {
      cik: ORCL_CIK,
      ticker: "ORCL",
      listedSecurityClass: "Common Stock",
      shareClassIdentifier: null,
      accession: "0001341439-26-000001",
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
      scale: 6,
      sign: null,
      decimals: "-6",
      contextId: "annual",
      periodStart: "2025-06-01",
      periodEnd: "2026-05-31",
      instant: null,
      periodKind: "annual",
      entityIdentifier: ORCL_CIK,
      explicitDimensions: [],
      typedDimensions: [],
      memberValues: [],
      rawContext: "annual",
      form: "10-K",
      filingDate: "2026-06-22",
      reportDate: "2026-05-31",
      filingUrl: "local://orcl",
      sourceDocument: "orcl-20260531.htm",
      extractedAt: RETRIEVED,
      parserVersion: "m5-phase2-inline-xbrl-1",
      hidden: false,
      duplicate: false,
      conflict: false,
      scoringEligible: false,
      accountingStatus: "EVIDENCE_ONLY",
    };
    const withoutFiling = scoreIssuer("ORCL", ORCL_CIK);
    const withFiling = scoreIssuer("ORCL", ORCL_CIK, { filingObservations: [filing] });
    assert.equal(withFiling.revenue, withoutFiling.revenue);
    assert.equal(withFiling.eps, withoutFiling.eps);
    assert.equal(withFiling.bundle.rows.some((row) => row.method === "reconciled_filing_observation"), false);

    await activateCanary(["ORCL"], {
      mutateMetrics: (_ticker, rows) => rows.filter((row) => row.metric !== "ttm_diluted_eps"),
    });
    const missingTtm = scoreIssuer("ORCL", ORCL_CIK);
    const annual = issuerFixture("ORCL").payload.acceptedMetrics.find((row) => row.metric === "annual_diluted_eps")?.metric_value ?? null;
    assert.equal(missingTtm.eps, null);
    assert.notEqual(missingTtm.eps, annual);
    assert.equal(missingTtm.revenue != null, true);
  });

  it("fails closed on hash mismatch, identity mismatch, and database query failure", async () => {
    await activateCanary(["ORCL"], {
      mutateSnapshot: (_ticker, row) => ({ ...row, evidence_hash: "deadbeef" }),
    });
    const hashMismatch = scoreIssuer("ORCL", ORCL_CIK);
    assert.equal(hashMismatch.revenue, null);
    assert.equal(scoredValue(hashMismatch), null);

    await activateCanary(["ORCL"], {
      mutateSnapshot: (_ticker, row) => ({ ...row, ticker: "CAT", issuer_cik: CAT_CIK }),
    });
    const identityMismatch = scoreIssuer("ORCL", ORCL_CIK);
    assert.equal(identityMismatch.revenue, null);
    assert.equal(scoredValue(identityMismatch), null);

    await activateCanary(["ORCL"], {
      mutateMetrics: (_ticker, rows) => rows.map((row) => ({ ...row, evidence_hash: "deadbeef" })),
    });
    const metricHashMismatch = scoreIssuer("ORCL", ORCL_CIK);
    assert.equal(metricHashMismatch.revenue, null);
    assert.equal(scoredValue(metricHashMismatch), null);

    const client = canaryClient(["ORCL"]);
    const failing = fakeClient(async (sql, params) => {
      if (sql.includes("sec_canonical_snapshot_integrity") || sql.includes("sec_canonical_derived_metrics")) {
        throw new Error("canonical scoring query failed");
      }
      return client.query(sql, params);
    });
    const store = activateEvidenceStoreAdapter({ kind: "database", databaseClient: failing });
    if (isDatabaseEvidenceStore(store)) await store.preloadScoringEvidence(ORCL_CIK, "ORCL");
    const queryFailure = scoreIssuer("ORCL", ORCL_CIK);
    assert.equal(queryFailure.revenue, null);
    assert.equal(scoredValue(queryFailure), null);
  });

  it("keeps incomplete snapshots out of on-demand scoring", async () => {
    await activateCanary(["CAT", "ORCL"]);
    const store = new IsolatedMarketStore();
    store.upsertLatest({ ticker: "CAT", close: 150, trading_date: "2026-12-18", exchange: "NYSE", currency: "USD", validation_status: "valid" });
    store.upsertBars("CAT", bars().map((bar) => ({ ...bar, ticker: "CAT" })));
    const catSnapshot = buildOnDemandSnapshot("CAT", store, { name: "Caterpillar", sector: "Industrials", industry: "Farm Machinery" });
    assert.ok(catSnapshot);
    assert.equal(scoreOnDemandSnapshot(catSnapshot).score, null);
    assert.equal(validateCanonicalSnapshot(catSnapshot).accepted, false);

    store.upsertLatest({ ticker: "ORCL", close: 150, trading_date: "2026-12-18", exchange: "NYSE", currency: "USD", validation_status: "valid" });
    store.upsertBars("ORCL", bars().map((bar) => ({ ...bar, ticker: "ORCL" })));
    const orclSnapshot = buildOnDemandSnapshot("ORCL", store, { name: "Oracle", sector: "Technology", industry: "Software" });
    assert.ok(orclSnapshot);
    assert.equal(validateCanonicalSnapshot(orclSnapshot).accepted, true);
  });

  it("preloads persisted snapshots and derived metrics through PGlite without opening writes", async () => {
    const db = new PGlite();
    await db.exec(`
      create role anon nologin noinherit;
      create role authenticated nologin noinherit;
      create role service_role nologin noinherit bypassrls;
      create role sec_ticker_ingest nologin noinherit;
      create role app_owner login createrole;
      grant usage, create on schema public to app_owner with grant option;
      grant usage on schema public to anon, authenticated, service_role, sec_ticker_ingest;
    `);
    await db.exec(DRAFT);
    const { payload, loaded } = issuerFixture("ORCL");
    await db.query(
      `insert into public.sec_companyfacts_raw
        (raw_id, issuer_cik, source_url, source_identity, retrieved_at, content_hash, raw_payload)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      ["orcl-raw", payload.issuerCik, "local://pglite/ORCL", payload.issuerCik, RETRIEVED, loaded.contentHash, loaded.rawPayload],
    );
    for (const metric of payload.acceptedMetrics) {
      await db.query(
        `insert into public.sec_canonical_derived_metrics
          (derived_id, issuer_cik, ticker, metric, metric_value, period_end, reconciliation_status, scoring_eligible, rejection_reason, source_observation_refs, reconciliation_version, identity_version, parser_version, evidence_hash, validated_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15)`,
        [
          metric.derived_id,
          metric.issuer_cik,
          metric.ticker,
          metric.metric,
          metric.metric_value,
          metric.period_end,
          metric.reconciliation_status,
          metric.scoring_eligible,
          metric.rejection_reason,
          JSON.stringify(metric.source_observation_refs),
          metric.reconciliation_version,
          metric.identity_version,
          metric.parser_version,
          metric.evidence_hash,
          metric.validated_at,
        ],
      );
    }
    const snapshot = payload.snapshot;
    await db.query(
      `insert into public.sec_canonical_snapshot_integrity
        (snapshot_id, ticker, issuer_cik, methodology_version, reconciliation_version, identity_map_version, parser_version, evidence_hash, universe_version, scoring_path, generated_at, metric_freshness, required_metrics_reconciled)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13)`,
      [
        snapshot.snapshot_id,
        snapshot.ticker,
        snapshot.issuer_cik,
        snapshot.methodology_version,
        snapshot.reconciliation_version,
        snapshot.identity_map_version,
        snapshot.parser_version,
        snapshot.evidence_hash,
        snapshot.universe_version,
        snapshot.scoring_path,
        snapshot.generated_at,
        JSON.stringify(snapshot.metric_freshness),
        snapshot.required_metrics_reconciled,
      ],
    );
    const store = createDatabaseEvidenceStore({
      async query<T>(sql: string, params: unknown[] = []) {
        const result = await db.query(sql, params);
        return result.rows as T[];
      },
    });
    const loadedEvidence = await store.preloadScoringEvidence(payload.issuerCik, "ORCL");
    assert.equal(loadedEvidence.companyfacts.status, "ok");
    assert.equal(loadedEvidence.snapshot.status, "ok");
    assert.equal(loadedEvidence.snapshot.value?.requiredMetricsReconciled, true);
    assert.equal(loadedEvidence.metrics.status, "ok");
    assert.equal((loadedEvidence.metrics.value ?? []).length, payload.acceptedMetrics.length);
    assert.equal(store.writeDerivedMetrics(loadedEvidence.metrics.value ?? []).status, "rejected");
    assert.equal(store.writeSnapshotIntegrity(loadedEvidence.snapshot.value!).status, "rejected");
    await db.close();
  });
});
