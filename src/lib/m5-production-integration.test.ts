import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { checkServerIdentity } from "node:tls";
import {
  activateEvidenceStoreFromEnvironment,
} from "./canonical-evidence-select";
import { currentEvidenceStore, resetEvidenceStoreAdapter } from "./canonical-evidence-store";
import {
  createEvidenceQueryClientFromEnvironment,
  evidenceDatabasePoolConfig,
} from "./canonical-evidence-query-client";
import {
  MARKET_DATA_READ_ROLE,
  assertAuthorizedMarketDataDatabaseUrl,
  createMarketDataQueryClientFromEnvironment,
  loadMarketDataCa,
  marketDataDatabasePoolConfig,
} from "./market-data-query-client";
import { createMarketDataValidatedStore } from "./market-data-store";
import { createProductionValidatedStore } from "./validated-snapshot";
import {
  assembleCanonicalPublication,
  currentRankingPriceGate,
  currentSessionPriceFields,
  type PublishedScoreRow,
} from "./ranking-publication";
import { lastExpectedUsSession } from "./us-market-calendar";
import {
  RANKING_PUBLICATION_CONFIRMATION,
  RANKING_PUBLICATION_CONFIRMATION_ENV,
  rankingPublicationGate,
} from "../../scripts/ranking-publication-gate";

const ROOT = process.cwd();
const SAMPLE_PEM = [
  "-----BEGIN CERTIFICATE-----",
  "MIIBkTCB+wIJAKHBfpegOrmAMA0GCSqGSIb3DQEBCwUAMBAxDjAMBgNVBAMMBWxvY2Fs",
  "-----END CERTIFICATE-----",
].join("\n");
const MARKET_URL = "postgresql://market_data_scoring_read@aws-1-us-east-2.pooler.supabase.com:5432/postgres";
const EVIDENCE_URL = "postgresql://canonical_scoring_read@aws-1-us-east-2.pooler.supabase.com:5432/postgres";

function currentRow(overrides: Partial<PublishedScoreRow> = {}): PublishedScoreRow {
  return {
    symbol: "AAPL",
    name: "Apple Inc.",
    score: 66,
    band: "Mixed",
    indexes: ["sp500"],
    price: 20,
    ...currentSessionPriceFields(new Date("2027-01-01T17:00:00.000Z")),
    marketCap: null,
    pe: 20,
    annualPe: null,
    revenueGrowth: 0.1,
    netMargin: 0.2,
    currentRatio: 1.5,
    debtToEquity: 0.5,
    value: 81,
    growth: 58,
    quality: 63,
    health: 80,
    momentum: 50,
    sector: "Technology",
    industry: "Software",
    industryGroup: "general",
    methodologyVersion: "5",
    scoreStatus: "current",
    ...overrides,
  };
}

describe("M5 production integration readiness", { concurrency: false }, () => {
  it("configures canonical and market roles independently", () => {
    resetEvidenceStoreAdapter();
    assert.equal(activateEvidenceStoreFromEnvironment({ NODE_ENV: "test" }), null);
    assert.equal(currentEvidenceStore(), null);
    assert.equal(createEvidenceQueryClientFromEnvironment({ NODE_ENV: "test" }), null);
    assert.equal(createMarketDataQueryClientFromEnvironment({ NODE_ENV: "test" }), null);
    const evidence = evidenceDatabasePoolConfig(EVIDENCE_URL, {
      NODE_ENV: "test",
      ASSETSCORE_EVIDENCE_DATABASE_SSL_CA: SAMPLE_PEM,
    });
    const market = marketDataDatabasePoolConfig(MARKET_URL, {
      NODE_ENV: "test",
      ASSETSCORE_MARKET_DATA_DATABASE_SSL_CA: SAMPLE_PEM,
    });
    assert.equal(evidence.ssl && typeof evidence.ssl === "object" ? evidence.ssl.rejectUnauthorized : null, true);
    assert.equal(market.ssl && typeof market.ssl === "object" ? market.ssl.rejectUnauthorized : null, true);
    assert.equal(assertAuthorizedMarketDataDatabaseUrl(MARKET_URL), MARKET_DATA_READ_ROLE);
    resetEvidenceStoreAdapter();
  });

  it("fails closed when market-role credentials are missing", () => {
    assert.equal(createMarketDataQueryClientFromEnvironment({
      NODE_ENV: "test",
      ASSETSCORE_MARKET_DATA_ADAPTER: "database",
    }), null);
    assert.throws(
      () => createProductionValidatedStore({
        NODE_ENV: "test",
        ASSETSCORE_MARKET_DATA_ADAPTER: "database",
      }),
      /ASSETSCORE_MARKET_DATA_DATABASE_URL/,
    );
  });

  it("fails closed on invalid CA configuration", () => {
    assert.throws(
      () => marketDataDatabasePoolConfig(MARKET_URL, { NODE_ENV: "test" }),
      /CA certificate is required/,
    );
    assert.throws(() => loadMarketDataCa("not-a-certificate"), /path could not be read|malformed/);
    assert.throws(() => loadMarketDataCa("-----BEGIN CERTIFICATE-----\ntruncated"), /malformed/);
    const directory = mkdtempSync(path.join(tmpdir(), "market-ca-bad-"));
    const caPath = path.join(directory, "bad.crt");
    writeFileSync(caPath, "not-a-certificate");
    assert.throws(() => loadMarketDataCa(caPath), /malformed/);
    assert.throws(
      () => marketDataDatabasePoolConfig(`${MARKET_URL}?sslmode=disable`, {
        NODE_ENV: "test",
        ASSETSCORE_MARKET_DATA_DATABASE_SSL_CA: SAMPLE_PEM,
      }),
      /insecure TLS/,
    );
  });

  it("requires TLS hostname verification for remote market-data connections", () => {
    const config = marketDataDatabasePoolConfig(MARKET_URL, {
      NODE_ENV: "test",
      ASSETSCORE_MARKET_DATA_DATABASE_SSL_CA: SAMPLE_PEM,
    });
    assert.equal(config.ssl && typeof config.ssl === "object" ? config.ssl.rejectUnauthorized : null, true);
    assert.equal(config.ssl && typeof config.ssl === "object" ? config.ssl.checkServerIdentity : null, checkServerIdentity);
    assert.equal(config.statement_timeout, 5_000);
    assert.equal(config.query_timeout, 5_000);
  });

  it("does not fall back to service_role for market data", () => {
    const queryClient = readFileSync(path.join(ROOT, "src", "lib", "market-data-query-client.ts"), "utf8");
    const store = readFileSync(path.join(ROOT, "src", "lib", "market-data-store.ts"), "utf8");
    const productionStore = readFileSync(path.join(ROOT, "src", "lib", "validated-snapshot.ts"), "utf8");
    const publisher = readFileSync(path.join(ROOT, "scripts", "publish-top-rated.ts"), "utf8");
    assert.doesNotMatch(queryClient, /SUPABASE_SERVICE_ROLE_KEY|NEXT_PUBLIC_ASSETSCORE_MARKET/);
    assert.doesNotMatch(store, /SUPABASE_SERVICE_ROLE_KEY|createSupabaseAdmin/);
    assert.match(productionStore, /createProductionValidatedStore/);
    assert.match(publisher, /createProductionValidatedStore/);
    assert.throws(
      () => assertAuthorizedMarketDataDatabaseUrl("postgresql://service_role@localhost:5432/postgres"),
      /service_role/,
    );
    assert.throws(
      () => assertAuthorizedMarketDataDatabaseUrl("postgresql://canonical_scoring_read@localhost:5432/postgres"),
      /canonical_scoring_read/,
    );
    assert.throws(
      () => createProductionValidatedStore({
        NODE_ENV: "test",
        ASSETSCORE_MARKET_DATA_ADAPTER: "database",
        SUPABASE_SERVICE_ROLE_KEY: "should-not-be-used",
      }),
      /ASSETSCORE_MARKET_DATA_DATABASE_URL/,
    );
  });

  it("fails closed when a market-data read fails", async () => {
    const store = createMarketDataValidatedStore({
      async query() {
        throw new Error("market-data database query failed");
      },
    });
    await assert.rejects(() => store.getLatestPrice("AAPL"), /Validated latest price query failed/);
    await assert.rejects(() => store.getNormalizedBars("AAPL"), /Validated price history query failed/);
    await assert.rejects(() => store.getCorporateActions!("AAPL"), /Validated corporate action query failed/);
    await assert.rejects(() => store.getNormalizationDecisions!("AAPL"), /Validated normalization decision query failed/);
  });

  it("excludes stale prices and accepts a current-session validated price", () => {
    const fridayAfterClose = new Date("2027-01-01T17:00:00.000Z");
    assert.equal(lastExpectedUsSession(fridayAfterClose), "2026-12-31");
    assert.deepEqual(currentRankingPriceGate({
      price: 20,
      priceTradingDate: "2026-12-31",
      priceValidationStatus: "valid",
    }, fridayAfterClose), { eligible: true, reason: null });
    const stale = assembleCanonicalPublication({
      members: [{ symbol: "AAPL", name: "Apple Inc.", indexes: ["sp500"] }],
      previous: new Map([["AAPL", currentRow({ score: 88, methodologyVersion: "4" })]]),
      current: new Map([["AAPL", currentRow({ priceTradingDate: "2026-12-30" })]]),
      now: fridayAfterClose,
    });
    assert.equal(stale[0]?.score, null);
    assert.equal(stale[0]?.scoreStatus, "unavailable");
    assert.equal(stale[0]?.unscoredReason, "stale-price");
  });

  it("uses the prior completed session on weekends and US market holidays", () => {
    const saturday = new Date("2026-12-26T17:00:00.000Z");
    const christmas = new Date("2026-12-25T17:00:00.000Z");
    const newYear = new Date("2027-01-01T17:00:00.000Z");
    assert.equal(lastExpectedUsSession(saturday), "2026-12-24");
    assert.equal(lastExpectedUsSession(christmas), "2026-12-24");
    assert.equal(lastExpectedUsSession(newYear), "2026-12-31");
    assert.equal(currentRankingPriceGate({
      price: 20,
      priceTradingDate: "2026-12-24",
      priceValidationStatus: "valid",
    }, saturday).eligible, true);
    assert.equal(currentRankingPriceGate({
      price: 20,
      priceTradingDate: "2026-12-31",
      priceValidationStatus: "valid",
    }, newYear).eligible, true);
  });

  it("keeps the manual publication gate and scheduled suspension", () => {
    assert.equal(rankingPublicationGate({
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "schedule",
      [RANKING_PUBLICATION_CONFIRMATION_ENV]: RANKING_PUBLICATION_CONFIRMATION,
    }).allowed, false);
    assert.equal(rankingPublicationGate({
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "workflow_dispatch",
    }).allowed, false);
    assert.deepEqual(rankingPublicationGate({
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      [RANKING_PUBLICATION_CONFIRMATION_ENV]: RANKING_PUBLICATION_CONFIRMATION,
    }), { allowed: true });
    const workflow = readFileSync(path.join(ROOT, ".github", "workflows", "publish-rankings.yml"), "utf8");
    const publisher = readFileSync(path.join(ROOT, "scripts", "publish-top-rated.ts"), "utf8");
    const preview = readFileSync(path.join(ROOT, "scripts", "preview-x535-ranking.ts"), "utf8");
    const simulate = readFileSync(path.join(ROOT, "scripts", "simulate-m5-universe.ts"), "utf8");
    assert.match(workflow, /Automatic ranking publication is temporarily suspended/);
    assert.match(workflow, /PUBLISH RANKINGS/);
    assert.match(workflow, /ASSETSCORE_MARKET_DATA_DATABASE_URL: \$\{\{ secrets\.ASSETSCORE_MARKET_DATA_DATABASE_URL \}\}/);
    assert.doesNotMatch(workflow, /ASSETSCORE_MARKET_DATA_ADAPTER: database/);
    assert.match(publisher, /rankingPublicationGate/);
    assert.match(publisher, /assembleCanonicalPublication/);
    assert.match(preview, /assembleCanonicalPublication/);
    assert.match(simulate, /assembleCanonicalPublication/);
    assert.match(publisher, /priceTradingDate: stored\.priceTradingDate/);
  });

  it("does not carry a legacy score forward and requires a scored Momentum pillar", () => {
    const missingMomentum = assembleCanonicalPublication({
      members: [{ symbol: "AAPL", name: "Apple Inc.", indexes: ["sp500"] }],
      previous: new Map([["AAPL", currentRow({ score: 88, methodologyVersion: "3" })]]),
      current: new Map([["AAPL", currentRow({ momentum: null, score: 66 })]]),
      now: new Date("2027-01-01T17:00:00.000Z"),
    });
    assert.equal(missingMomentum[0]?.score, null);
    assert.equal(missingMomentum[0]?.scoreStatus, "unavailable");
    const incomplete = assembleCanonicalPublication({
      members: [{ symbol: "CAT", name: "Caterpillar", indexes: ["sp500"] }],
      previous: new Map([["CAT", currentRow({ symbol: "CAT", score: 70, methodologyVersion: "4" })]]),
      current: new Map(),
      now: new Date("2027-01-01T17:00:00.000Z"),
    });
    assert.equal(incomplete[0]?.score, null);
    assert.equal(incomplete[0]?.scoreStatus, "unavailable");
  });
});
