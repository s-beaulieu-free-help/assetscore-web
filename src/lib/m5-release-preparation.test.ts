import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { diagnoseC2SectorMetrics, momentumInputsRunnable, validateLatestPriceInput } from "./c2-market-data";
import { historyIsBlocked, priceScoringInputs } from "./scoring-inputs";
import {
  assembleCanonicalPublication,
  currentRankingPriceGate,
  currentSessionPriceFields,
  type PublishedScoreRow,
} from "./ranking-publication";
import { canonicalPe } from "./scoring-inputs";
import { scoreSnapshot, type ScoreInput } from "./score";
import { lastExpectedUsSession } from "./us-market-calendar";

const ROOT = process.cwd();
const C2_PREVIEW = path.join(ROOT, ".cache", "m5-c2-production-preview", "c2-production-preview.json");
const C2_PROTECTED = path.join(ROOT, ".cache", "m5-c2-production-preview", "c2-protected-ticker-verification.json");

function yearBars() {
  const bars = [];
  for (let day = 0; day < 260; day += 1) {
    const date = new Date(Date.UTC(2026, 0, 2 + day));
    bars.push({
      trading_date: date.toISOString().slice(0, 10),
      high: 20 + (day % 5),
      low: 10 + (day % 3),
      close: 15 + (day % 4),
    });
  }
  return bars;
}

function completeInput(overrides: Partial<ScoreInput> = {}): ScoreInput {
  return {
    price: 20,
    pe: 20,
    revenueGrowth: 0.1,
    netMargin: 0.2,
    currentRatio: 1.5,
    debtToEquity: 0.5,
    yearLow: 10,
    yearHigh: 30,
    history: [],
    revenue: 100,
    operatingIncome: 20,
    eps: 1,
    shareholdersEquity: 50,
    operatingCashFlow: 15,
    cash: 20,
    currentLiabilities: 10,
    totalDebt: 25,
    sector: "Technology",
    industry: "Software",
    ...overrides,
  };
}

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

describe("M5 release preparation gates", { concurrency: false }, () => {
  const fridayAfterClose = new Date("2027-01-01T17:00:00.000Z");

  it("accepts a current validated price that covers the last expected session", () => {
    assert.equal(lastExpectedUsSession(fridayAfterClose), "2026-12-31");
    assert.deepEqual(currentRankingPriceGate({
      price: 20,
      priceTradingDate: "2026-12-31",
      priceValidationStatus: "valid",
    }, fridayAfterClose), { eligible: true, reason: null });
  });

  it("fails closed on a previous-session price", () => {
    assert.deepEqual(currentRankingPriceGate({
      price: 20,
      priceTradingDate: "2026-12-30",
      priceValidationStatus: "valid",
    }, fridayAfterClose), { eligible: false, reason: "stale-price" });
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
      priceTradingDate: "2026-12-24",
      priceValidationStatus: "valid",
    }, christmas).eligible, true);
    assert.equal(currentRankingPriceGate({
      price: 20,
      priceTradingDate: "2026-12-31",
      priceValidationStatus: "valid",
    }, newYear).eligible, true);
    assert.equal(currentRankingPriceGate({
      price: 20,
      priceTradingDate: "2026-12-23",
      priceValidationStatus: "valid",
    }, saturday).eligible, false);
  });

  it("fails closed when the latest price is missing or invalid", () => {
    assert.deepEqual(currentRankingPriceGate({
      price: null,
      priceTradingDate: "2026-12-31",
      priceValidationStatus: "valid",
    }, fridayAfterClose), { eligible: false, reason: "latest-price-missing" });
    assert.deepEqual(currentRankingPriceGate({
      price: 0,
      priceTradingDate: "2026-12-31",
      priceValidationStatus: "valid",
    }, fridayAfterClose), { eligible: false, reason: "latest-price-invalid" });
    assert.equal(validateLatestPriceInput({
      ticker: "ECHO",
      close: null,
      tradingDate: null,
      retrievedAt: null,
      validationStatus: "valid",
      source: "missing",
    }).accepted, false);
    assert.deepEqual(currentRankingPriceGate({
      price: 20,
      priceTradingDate: "2026-12-31",
      priceValidationStatus: "rejected",
    }, fridayAfterClose), { eligible: false, reason: "latest-price-unvalidated" });
  });

  it("excludes stale-price tickers from current ranking publication and allows later re-entry", () => {
    const stale = assembleCanonicalPublication({
      members: [{ symbol: "AAPL", name: "Apple Inc.", indexes: ["sp500"] }],
      previous: new Map([["AAPL", currentRow({ score: 88, methodologyVersion: "4" })]]),
      current: new Map([["AAPL", currentRow({ priceTradingDate: "2026-12-30" })]]),
      now: fridayAfterClose,
    });
    assert.equal(stale[0]?.score, null);
    assert.equal(stale[0]?.scoreStatus, "unavailable");
    assert.equal(stale[0]?.unscoredReason, "stale-price");
    assert.equal(stale[0]?.price, 20);
    assert.equal(stale[0]?.priceTradingDate, "2026-12-30");

    const recovered = assembleCanonicalPublication({
      members: [{ symbol: "AAPL", name: "Apple Inc.", indexes: ["sp500"] }],
      previous: new Map([["AAPL", stale[0]!]]),
      current: new Map([["AAPL", currentRow({ priceTradingDate: "2026-12-31" })]]),
      now: fridayAfterClose,
    });
    assert.equal(recovered[0]?.score, 66);
    assert.equal(recovered[0]?.scoreStatus, "current");
  });

  it("does not substitute historical bars for a missing or stale latest price", () => {
    const publisher = readFileSync(path.join(ROOT, "scripts", "publish-top-rated.ts"), "utf8");
    assert.match(publisher, /latest_prices\?select=close,trading_date,exchange,validation_status/);
    assert.match(publisher, /priceTradingDate: stored\.priceTradingDate/);
    assert.doesNotMatch(publisher, /priceTradingDate: bars/);
    assert.equal(currentRankingPriceGate({
      price: 20,
      priceTradingDate: null,
      priceValidationStatus: "valid",
    }, fridayAfterClose).reason, "stale-price");
  });

  it("keeps APTV history-block reporting aligned with Methodology 5 scoring", () => {
    const bars = yearBars();
    const decisions = [{ published_date: "2026-06-01", action: "ambiguous" }];
    assert.equal(momentumInputsRunnable("APTV", 16, bars), true);
    assert.equal(historyIsBlocked("APTV", bars, [], decisions, { coverageGates: true }), true);
    assert.equal(momentumInputsRunnable("APTV", 16, bars, { decisions }), false);
    const blocked = priceScoringInputs("APTV", bars, { coverageGates: true, historyBlocked: true });
    const scored = scoreSnapshot(completeInput({
      yearLow: blocked.yearLow,
      yearHigh: blocked.yearHigh,
      history: blocked.history,
    }));
    assert.equal(scored.missingPillars.includes("Momentum"), true);
    assert.equal(scored.score, null);
  });

  it("keeps ECHO fail-closed when the latest price is missing", () => {
    const preview = JSON.parse(readFileSync(C2_PREVIEW, "utf8")) as {
      tickers: Array<{
        ticker: string;
        price: number | null;
        validBarCount: number;
        scoringOutcome: string;
        methodology5Score: number | null;
        publicationScoreStatus: string | null;
        carriedLegacyScoreForward: boolean;
      }>;
    };
    const echo = preview.tickers.find((row) => row.ticker === "ECHO");
    assert.equal(echo?.price, null);
    assert.equal(echo?.validBarCount, 0);
    assert.equal(echo?.methodology5Score, null);
    assert.equal(echo?.scoringOutcome, "rejected-evidence");
    assert.equal(echo?.carriedLegacyScoreForward, false);
    const published = assembleCanonicalPublication({
      members: [{ symbol: "ECHO", name: "EchoStar", indexes: ["sp500"] }],
      previous: new Map([["ECHO", currentRow({ symbol: "ECHO", score: 39, methodologyVersion: "3" })]]),
      current: new Map(),
      now: fridayAfterClose,
    });
    assert.equal(published[0]?.score, null);
    assert.equal(published[0]?.scoreStatus, "unavailable");
  });

  it("reports sector-metrics-unavailable as 53 and Momentum completeness as 506", () => {
    const preview = JSON.parse(readFileSync(C2_PREVIEW, "utf8")) as {
      tickers: Array<{
        ticker: string;
        industryGroup: string;
        scoringReason: string | null;
        missingSectorMetrics: boolean;
        momentumEligible: boolean;
        availablePillars: string[];
        missingPillars: string[];
        scoringOutcome: string;
      }>;
    };
    const sectorUnavailable = preview.tickers.filter((row) => diagnoseC2SectorMetrics({
      industryGroup: row.industryGroup,
      scoringReason: row.scoringReason,
    }).methodology5SectorMetricsUnavailable);
    const momentumAvailable = preview.tickers.filter((row) => row.availablePillars.includes("Momentum"));
    const aptv = preview.tickers.find((row) => row.ticker === "APTV");
    assert.equal(preview.tickers.filter((row) => row.missingSectorMetrics).length, 456);
    assert.equal(sectorUnavailable.length, 53);
    assert.equal(preview.tickers.filter((row) => row.momentumEligible).length, 507);
    assert.equal(momentumAvailable.length, 506);
    assert.equal(aptv?.momentumEligible, true);
    assert.equal(aptv?.missingPillars.includes("Momentum"), true);
    assert.equal(preview.tickers.filter((row) => row.scoringOutcome === "current-score" && row.missingPillars.includes("Momentum")).length, 0);
  });

  it("withholds Value and a complete score when TTM EPS is missing", () => {
    assert.equal(canonicalPe(20, null), null);
    const scored = scoreSnapshot(completeInput({ pe: null, eps: null }));
    assert.equal(scored.missingPillars.includes("Value"), true);
    assert.equal(scored.score, null);
    const preview = JSON.parse(readFileSync(C2_PREVIEW, "utf8")) as {
      tickers: Array<{
        ticker: string;
        databaseScoringEligible: boolean;
        missingTtmEps: boolean;
        scoringOutcome: string;
        methodology5Score: number | null;
        missingPillars: string[];
      }>;
    };
    const eligibleMissing = preview.tickers.filter((row) => row.databaseScoringEligible && row.missingTtmEps);
    assert.deepEqual(eligibleMissing.map((row) => row.ticker).sort(), ["APH", "ASML", "CRWD", "DD", "FDXF", "HON", "KLAC", "NBIS", "PDD"]);
    assert.equal(eligibleMissing.every((row) => row.methodology5Score == null && row.missingPillars.includes("Value")), true);
    assert.equal(preview.tickers.filter((row) => row.scoringOutcome === "current-score" && row.missingTtmEps).length, 0);
  });

  it("preserves protected CAT, ORCL, and ACN behavior and zero legacy carry-forward", () => {
    const protectedTickers = JSON.parse(readFileSync(C2_PROTECTED, "utf8")) as {
      CAT: { evidenceHash: string; snapshotStatus: string; scoringOutcome: string; methodology5Score: number | null; carriedLegacyScoreForward: boolean };
      ORCL: { evidenceHash: string; snapshotStatus: string; scoringOutcome: string; methodology5Score: number | null; missingPillars: string[]; carriedLegacyScoreForward: boolean };
      ACN: { evidenceHash: string; snapshotStatus: string; scoringOutcome: string; methodology5Score: number | null; carriedLegacyScoreForward: boolean };
    };
    assert.equal(protectedTickers.CAT.evidenceHash, "0fe50d57bf90ee91f2997ca309353b4b86c2adc192ba9c469623ea7c2f52cfb7");
    assert.equal(protectedTickers.CAT.snapshotStatus, "incomplete");
    assert.equal(protectedTickers.CAT.scoringOutcome, "rejected-evidence");
    assert.equal(protectedTickers.CAT.methodology5Score, null);
    assert.equal(protectedTickers.ORCL.evidenceHash, "715c9a7a161d9f14ee25ac532fc037304b9aa56eb9eb51ec609aa89b6e6fc785");
    assert.equal(protectedTickers.ORCL.snapshotStatus, "eligible");
    assert.equal(protectedTickers.ORCL.scoringOutcome, "insufficient-inputs");
    assert.deepEqual(protectedTickers.ORCL.missingPillars, ["Financial Health"]);
    assert.equal(protectedTickers.ORCL.methodology5Score, null);
    assert.equal(protectedTickers.ACN.evidenceHash, "aafa8f1a1fa49d7a71cb38a8628c520cb5e55ee31eea833294ddc7e91d2127a9");
    assert.equal(protectedTickers.ACN.snapshotStatus, "incomplete");
    assert.equal(protectedTickers.ACN.scoringOutcome, "rejected-evidence");
    assert.equal(protectedTickers.ACN.methodology5Score, null);
    assert.equal(protectedTickers.CAT.carriedLegacyScoreForward, false);
    assert.equal(protectedTickers.ORCL.carriedLegacyScoreForward, false);
    assert.equal(protectedTickers.ACN.carriedLegacyScoreForward, false);

    const preview = JSON.parse(readFileSync(C2_PREVIEW, "utf8")) as {
      counts: { legacyCarryForwardCount: number };
      tickers: Array<{ carriedLegacyScoreForward: boolean }>;
    };
    assert.equal(preview.counts.legacyCarryForwardCount, 0);
    assert.equal(preview.tickers.every((row) => row.carriedLegacyScoreForward === false), true);
  });

  it("does not rewrite saved C2 evidence hashes", () => {
    const expected = {
      "c2-production-preview.json": "65D0F680496DDF1E587CEEC608B18E38A0976F1F64EC444129960EBD1DCDF9F6",
      "c2-per-ticker-reconciliation.csv": "22ACCA3DA8F4A9C3B706F624E607DB5C8EE026B24BE5FAB46C49B795967815A0",
      "c2-market-data-coverage.json": "F951578918AB521AA2F6F0DEC201DDD9C36372EA7141B956A5E53B36791D3B74",
      "c2-financial-evidence-coverage.json": "E85F0A0DEC4F4B698C00A9F03426EF94D4A097B02727C9EA1EB01D261FCB6507",
      "c2-protected-ticker-verification.json": "9801030CC67206AA884A90DDF4F2891A610FDE3E06008FB1F1AD5DC1AB5402F3",
      "c2-reconciliation-summary.json": "33FAF19DCBDB7F5D006F04C6E346017EECF4816153E2F45821731C215D645217",
    };
    for (const [file, hash] of Object.entries(expected)) {
      const digest = createHash("sha256").update(readFileSync(path.join(ROOT, ".cache", "m5-c2-production-preview", file))).digest("hex").toUpperCase();
      assert.equal(digest, hash);
    }
  });
});
