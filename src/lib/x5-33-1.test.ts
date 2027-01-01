import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { historyEligibility, latestPriceEligibility } from "./data-eligibility";
import {
  assembleCanonicalPublication,
  canonicalMembers,
  currentSessionPriceFields,
  indexMembershipCounts,
  methodology4HistoryAppend,
  type PublishedScoreRow,
} from "./ranking-publication";
import { buildValidatedSnapshot, type ValidatedStore, ValidatedSnapshotError } from "./validated-snapshot";
import { datasetFromPublished } from "./screener";
import { loadCuratedUniverse } from "./universe-population";
import { SEC_BATCH_PRODUCTION_ENABLED, productionBatchExecutionAllowed } from "./sec-batch-authorization";
import { activateFilesystemEvidenceStoreForTests } from "./m5-test-evidence";

activateFilesystemEvidenceStoreForTests();

function previousEcho(): PublishedScoreRow {
  return {
    symbol: "ECHO",
    name: "EchoStar",
    score: 39,
    band: "Weak",
    indexes: ["sp500"],
    price: 102.04,
    marketCap: 16169768600,
    pe: 3.72,
    annualPe: -2.15,
    revenueGrowth: -0.0518,
    netMargin: -0.966,
    currentRatio: 0.415,
    debtToEquity: 5.38,
    value: 100,
    growth: 46,
    quality: 0,
    health: 19,
    momentum: 33,
    sector: "Communication Services",
    industry: "Telecommunications Services",
    industryGroup: "general",
    methodologyVersion: "3",
    scoreStatus: "current",
  };
}

function currentAapl(): PublishedScoreRow {
  return {
    symbol: "AAPL",
    name: "Apple Inc.",
    score: 64,
    band: "Mixed",
    indexes: ["sp500", "nasdaq100", "dow"],
    price: 342.01,
    ...currentSessionPriceFields(),
    marketCap: null,
    pe: 38.1,
    annualPe: null,
    revenueGrowth: 0.151,
    netMargin: 0.276,
    currentRatio: 1.02,
    debtToEquity: 0.7,
    value: 52,
    growth: 62,
    quality: 74,
    health: 48,
    momentum: 84,
    sector: "Information Technology",
    industry: "Consumer Electronics",
    industryGroup: "general",
    methodologyVersion: "5",
    scoreStatus: "current",
  };
}

function store(ticker: string, latestClose: number | null, bars = true): ValidatedStore {
  return {
    async getLatestPrice(symbol) {
      assert.equal(symbol, ticker);
      if (latestClose == null) return null;
      return {
        ticker,
        trading_date: "2026-12-21",
        close: latestClose,
        currency: "USD",
        exchange: "XNAS",
        validation_status: "valid",
      };
    },
    async getNormalizedBars(symbol) {
      assert.equal(symbol, ticker);
      if (!bars) return [];
      return [
        { trading_date: "2026-12-18", high: 104, low: 99, close: 101 },
        { trading_date: "2026-12-21", high: 105, low: 100, close: latestClose ?? 102 },
      ];
    },
    async getSecFacts(symbol) {
      assert.equal(symbol, ticker);
      return [
        { ticker, concept: "metric:revenue_growth", value: -0.05, validation_status: "valid", period_end: "2025-12-31", limitation: null },
        { ticker, concept: "metric:net_margin", value: -0.9, validation_status: "valid", period_end: "2025-12-31", limitation: null },
        { ticker, concept: "metric:annual_revenue", value: 1000, validation_status: "valid", period_end: "2025-12-31", limitation: null },
        { ticker, concept: "metric:operating_income", value: -100, validation_status: "valid", period_end: "2025-12-31", limitation: null },
      ];
    },
  };
}

describe("X5.33.1 ECHO availability and canonical publication", () => {
  it("marks ECHO latest price unavailable while the coverage report has no stored session", () => {
    assert.equal(latestPriceEligibility("ECHO"), "UNAVAILABLE");
    assert.equal(historyEligibility("ECHO"), "LIMITED");
  });

  it("keeps ECHO unavailable when no latest price is stored", async () => {
    await assert.rejects(
      () => buildValidatedSnapshot("ECHO", store("ECHO", null, false)),
      (error: unknown) => {
        assert.ok(error instanceof ValidatedSnapshotError);
        assert.equal(error.code, "latest-price-unavailable");
        return true;
      },
    );
  });

  it("builds an ECHO snapshot after a later valid price recovery", async () => {
    const snapshot = await buildValidatedSnapshot("ECHO", store("ECHO", 102.04));
    assert.equal(snapshot.symbol, "ECHO");
    assert.equal(snapshot.price, 102.04);
    assert.equal(snapshot.priceDate, "2026-12-21");
    assert.ok(snapshot.history.length > 0);
  });

  it("preserves all canonical members when ECHO has no price, no fundamentals, or no new score", () => {
    const members = canonicalMembers([
      { id: "sp500", members: [{ symbol: "AAPL", name: "Apple Inc." }, { symbol: "ECHO", name: "EchoStar" }] },
      { id: "nasdaq100", members: [{ symbol: "AAPL", name: "Apple Inc." }] },
      { id: "dow", members: [{ symbol: "AAPL", name: "Apple Inc." }] },
    ]);
    const previous = new Map<string, PublishedScoreRow>([
      ["AAPL", { ...currentAapl(), methodologyVersion: "3", score: 70, scoreStatus: "current" }],
      ["ECHO", previousEcho()],
    ]);
    const missingPrice = assembleCanonicalPublication({
      members,
      previous,
      current: new Map([["AAPL", currentAapl()]]),
    });
    assert.equal(missingPrice.length, 2);
    const echo = missingPrice.find((row) => row.symbol === "ECHO");
    assert.equal(echo?.score, null);
    assert.equal(echo?.methodologyVersion, null);
    assert.equal(echo?.scoreStatus, "unavailable");
    assert.deepEqual(echo?.indexes, ["sp500"]);
    assert.equal(missingPrice.find((row) => row.symbol === "AAPL")?.methodologyVersion, "5");
    assert.equal(missingPrice.find((row) => row.symbol === "AAPL")?.scoreStatus, "current");

    const missingFundamentals = assembleCanonicalPublication({
      members,
      previous,
      current: new Map([["AAPL", currentAapl()]]),
    });
    assert.equal(missingFundamentals.find((row) => row.symbol === "ECHO")?.scoreStatus, "unavailable");
    assert.equal(missingFundamentals.find((row) => row.symbol === "ECHO")?.score, null);

    const unavailable = assembleCanonicalPublication({
      members: [{ symbol: "ECHO", name: "EchoStar", indexes: ["sp500"] }],
      previous: new Map(),
      current: new Map(),
    });
    assert.equal(unavailable.length, 1);
    assert.equal(unavailable[0]?.score, null);
    assert.equal(unavailable[0]?.scoreStatus, "unavailable");
    assert.equal(unavailable[0]?.methodologyVersion, null);
  });

  it("appends methodology 5 history only for newly calculated scores and keeps methodology 3 rows", () => {
    const existing = [
      {
        symbol: "ECHO",
        name: "EchoStar",
        asOf: "2026-12-19",
        methodologyVersion: "3",
        industryGroup: "general",
        score: 39,
        value: 100,
        growth: 46,
        quality: 0,
        health: 19,
        momentum: 33,
      },
      {
        symbol: "AAPL",
        name: "Apple Inc.",
        asOf: "2026-12-22",
        methodologyVersion: "3",
        industryGroup: "general",
        score: 70,
        value: 52,
        growth: 62,
        quality: 74,
        health: 68,
        momentum: 94,
      },
    ];
    const published = assembleCanonicalPublication({
      members: [
        { symbol: "AAPL", name: "Apple Inc.", indexes: ["sp500"] },
        { symbol: "ECHO", name: "EchoStar", indexes: ["sp500"] },
      ],
      previous: new Map([["ECHO", previousEcho()]]),
      current: new Map([["AAPL", currentAapl()]]),
    });
    const next = methodology4HistoryAppend(existing, published, "2026-12-22");
    assert.equal(next.filter((row) => row.methodologyVersion === "3").length, 2);
    assert.equal(next.some((row) => row.symbol === "ECHO" && row.methodologyVersion === "5"), false);
    assert.equal(next.some((row) => row.symbol === "AAPL" && row.methodologyVersion === "5" && row.score === 64), true);
    assert.equal(next.find((row) => row.symbol === "AAPL" && row.methodologyVersion === "3")?.score, 70);
  });

  it("records a methodology 5 observation after ECHO later recovers a calculable score", () => {
    const recovered = { ...previousEcho(), ...currentSessionPriceFields(), score: 41, methodologyVersion: "5" as const, scoreStatus: "current" as const };
    const published = assembleCanonicalPublication({
      members: [{ symbol: "ECHO", name: "EchoStar", indexes: ["sp500"] }],
      previous: new Map([["ECHO", previousEcho()]]),
      current: new Map([["ECHO", recovered]]),
    });
    assert.equal(published[0]?.scoreStatus, "current");
    assert.equal(published[0]?.methodologyVersion, "5");
    const history = methodology4HistoryAppend([], published, "2026-12-23");
    assert.equal(history.length, 1);
    assert.equal(history[0]?.methodologyVersion, "5");
    assert.equal(history[0]?.score, 41);
  });

  it("keeps the published canonical universe at 518 members and the approved index counts", () => {
    const dataset = JSON.parse(readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8")) as {
      universe: Array<{ symbol: string; indexes: string[]; score: number }>;
    };
    const universe = loadCuratedUniverse();
    assert.equal(universe.length, 518);
    assert.equal(new Set(universe).size, 518);
    assert.equal(dataset.universe.length, 518);
    const counts = indexMembershipCounts(dataset.universe);
    assert.equal(counts.sp500, 503);
    assert.equal(counts.nasdaq100, 101);
    assert.equal(counts.dow, 30);
    assert.equal(dataset.universe.some((row) => row.symbol === "ECHO" && row.indexes.includes("sp500")), true);
    const loaded = datasetFromPublished({
      universe: dataset.universe.map((row) => ({
        ...row,
        indexes: row.indexes.filter((index): index is "sp500" | "nasdaq100" | "dow" => index === "sp500" || index === "nasdaq100" || index === "dow"),
      })),
    });
    assert.equal(loaded.rows.length, 518);
  });

  it("keeps production curated batch execution disabled and rejects the service-role ingest path", () => {
    assert.equal(SEC_BATCH_PRODUCTION_ENABLED, false);
    assert.equal(productionBatchExecutionAllowed(), false);
    const ingest = readFileSync(path.join(process.cwd(), "scripts", "ingest-sec.ts"), "utf8");
    const curated = readFileSync(path.join(process.cwd(), "scripts", "ingest-sec-curated-production.ts"), "utf8");
    assert.match(ingest, /service-role curated ingestion is rejected for production/);
    assert.match(curated, /sec_ticker_ingest/);
    assert.match(curated, /productionBatchExecutionAllowed/);
    assert.match(curated, /SEC_TICKER_INGEST_DATABASE_URL/);
    assert.match(curated, /service_role and owner logins are rejected/);
  });
});
