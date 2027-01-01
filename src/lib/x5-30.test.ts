import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { loadScreenerDataset } from "./screener";
import { industryGroupFor, scoreSnapshot } from "./score";
import { selectStockSnapshot } from "./stock-snapshot-select";
import { loadCuratedUniverse } from "./universe-population";
import { MARKETSTACK_QUOTA_POLICY } from "./marketstack-quota";
import { SEC_BATCH_PRODUCTION_ENABLED, productionBatchExecutionAllowed } from "./sec-batch-authorization";
import { buildValidatedSnapshot, type ValidatedStore } from "./validated-snapshot";
import { activateFilesystemEvidenceStoreForTests } from "./m5-test-evidence";

activateFilesystemEvidenceStoreForTests();

const ROOT = process.cwd();

function published(symbol: string) {
  const row = loadScreenerDataset().rows.find((item) => item.symbol === symbol);
  assert.ok(row, symbol);
  return row;
}

function storeFor(ticker: string): ValidatedStore {
  return {
    async getLatestPrice() {
      return {
        ticker,
        trading_date: "2026-12-02",
        close: 20,
        currency: "USD",
        exchange: "XNYS",
        validation_status: "valid",
      };
    },
    async getNormalizedBars() {
      return [
        { trading_date: "2026-06-01", high: 22, low: 18, close: 19 },
        { trading_date: "2026-12-02", high: 23, low: 19, close: 20 },
      ];
    },
    async getSecFacts() {
      return [
        { ticker, concept: "metric:revenue_growth", value: 0.08, validation_status: "valid", period_end: "2025-12-31", limitation: null },
        { ticker, concept: "metric:net_margin", value: 0.18, validation_status: "valid", period_end: "2025-12-31", limitation: null },
        { ticker, concept: "metric:current_ratio", value: 1.1, validation_status: "valid", period_end: "2025-12-31", limitation: null },
        { ticker, concept: "metric:debt_to_equity", value: 1.2, validation_status: "valid", period_end: "2025-12-31", limitation: null },
        { ticker, concept: "metric:annual_revenue", value: 1000, validation_status: "valid", period_end: "2025-12-31", limitation: null },
        { ticker, concept: "metric:operating_income", value: 180, validation_status: "valid", period_end: "2025-12-31", limitation: null },
        { ticker, concept: "metric:shareholders_equity", value: 400, validation_status: "valid", period_end: "2025-12-31", limitation: null },
        { ticker, concept: "metric:ttm_diluted_eps", value: 2, validation_status: "valid", period_end: "2025-12-31", limitation: null },
        { ticker, concept: "metric:shares_outstanding", value: 100, validation_status: "valid", period_end: "2025-12-31", limitation: null },
        { ticker, concept: "us-gaap:Assets", value: 999999, validation_status: "valid", period_end: "2025-12-31", limitation: null },
      ];
    },
  };
}

describe("X5.30 release-critical scoring categories", () => {
  it("keeps published industry classification for ordinary, bank, insurer, and REIT names", () => {
    const ordinary = published("AAPL");
    const bank = published("JPM");
    const insurer = published("PGR");
    const reit = published("O");
    assert.equal(industryGroupFor(ordinary.sector, ordinary.industry), "general");
    assert.equal(industryGroupFor(bank.sector, bank.industry), "bank");
    assert.equal(industryGroupFor(insurer.sector, insurer.industry), "insurance");
    assert.equal(industryGroupFor(reit.sector, reit.industry), "reit");
    assert.equal(bank.quality, null);
    assert.equal(bank.health, null);
    assert.equal(insurer.quality, null);
    assert.equal(insurer.health, null);
    assert.equal(reit.value, null);
    assert.equal(reit.quality, null);
    assert.equal(reit.health, null);
  });

  it("applies existing industry omissions from published classification rather than scoring those pillars as ordinary companies", async () => {
    for (const [symbol, group, omitted] of [
      ["JPM", "bank", ["Quality", "Financial Health"]],
      ["PGR", "insurance", ["Quality", "Financial Health"]],
      ["O", "reit", ["Value", "Quality", "Financial Health"]],
    ] as const) {
      const snapshot = await buildValidatedSnapshot(symbol, storeFor(symbol));
      assert.equal(snapshot.industry, published(symbol).industry);
      const scored = scoreSnapshot({ ...snapshot });
      assert.equal(scored.industryGroup, group, symbol);
      for (const label of omitted) {
        const pillar = scored.pillars.find((item) => item.label === label);
        assert.equal(pillar?.omitted, true, `${symbol} ${label}`);
        assert.equal(pillar?.score, null, `${symbol} ${label}`);
      }
    }
    const apple = await buildValidatedSnapshot("AAPL", storeFor("AAPL"));
    const scoredApple = scoreSnapshot({ ...apple });
    assert.equal(scoredApple.industryGroup, "general");
    assert.ok(scoredApple.pillars.some((pillar) => pillar.score != null));
  });

  it("does not score raw SEC facts and keeps ranking publication on last-known-good classification", () => {
    const snapshotSource = readFileSync(path.join(ROOT, "src/lib/validated-snapshot.ts"), "utf8");
    const publisher = readFileSync(path.join(ROOT, "scripts/publish-top-rated.ts"), "utf8");
    assert.match(snapshotSource, /metric:%/);
    assert.match(snapshotSource, /industry: meta\?\.industry/);
    assert.match(publisher, /previousClassification/);
    assert.match(publisher, /membersFromDataset/);
    assert.doesNotMatch(publisher, /financialmodelingprep|FMP_API_KEY|getFmpSnapshot/);
    assert.equal(loadCuratedUniverse().length, 518);
    assert.equal(MARKETSTACK_QUOTA_POLICY.curatedMonthly, 65_000);
    assert.equal(MARKETSTACK_QUOTA_POLICY.onDemandMonthly, 20_000);
    assert.equal(SEC_BATCH_PRODUCTION_ENABLED, false);
    assert.equal(productionBatchExecutionAllowed(), false);
  });

  it("does not fall back to FMP when validated data is unavailable", async () => {
    const calls: string[] = [];
    await assert.rejects(
      () =>
        selectStockSnapshot("JPM", {
          loadFmp: async () => {
            calls.push("fmp");
            throw new Error("FMP fallback must not run");
          },
          loadValidated: async () => {
            calls.push("validated");
            throw new Error("validated unavailable");
          },
        }),
      /validated unavailable/,
    );
    assert.deepEqual(calls, ["validated"]);
  });
});
