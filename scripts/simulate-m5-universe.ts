/**
 * Read-only Methodology 5 universe simulation.
 * Scores stored production data. Does not publish, write snapshots, or call SEC/Marketstack.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { scoreSnapshot } from "../src/lib/score.ts";
import { barHistorySinceDate } from "../src/lib/scoring-inputs.ts";
import { preloadCanonicalCompanyfacts, scoreCanonicalStoredData } from "../src/lib/canonical-stored-data.ts";
import { productionReader, restAll } from "./x535-production-read.ts";
import {
  assembleCanonicalPublication,
  canonicalMembers,
  type PublishedScoreRow,
} from "../src/lib/ranking-publication.ts";
import { buildValidatedSnapshot, type ValidatedStore } from "../src/lib/validated-snapshot.ts";
import { INDEX_LISTS, membersFromDataset } from "./index-constituents.ts";

const REPORT = path.join(process.cwd(), "shadow", "sec", "m5-universe-simulation.json");

function finite(value: number | null | undefined) {
  return value != null && Number.isFinite(value) ? value : null;
}

function marketSymbol(symbol: string) {
  return symbol.replace(/\./g, "-");
}

function scoreFromInputs(inputs: ReturnType<typeof scoreCanonicalStoredData>, sector: string | null, industry: string | null) {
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
    sector,
    industry,
    statementDate: inputs.statementDate,
  });
}

function memoryStore(
  ticker: string,
  latest: { close: number; trading_date: string; exchange: string | null },
  bars: Array<{ trading_date: string; high: number | null; low: number | null; close: number }>,
  facts: Array<{ concept: string; value: number | null; period_end: string; validation_status: string; filed?: string | null; method?: string | null; limitation?: string | null }>,
  actions: Array<{ action_date: string; factor: number | null }>,
  decisions: Array<{ published_date: string; action: string }>,
): ValidatedStore {
  return {
    async getLatestPrice() {
      return {
        ticker,
        trading_date: latest.trading_date,
        close: latest.close,
        currency: "USD",
        exchange: latest.exchange,
        validation_status: "valid",
      };
    },
    async getNormalizedBars() {
      return bars;
    },
    async getSecFacts() {
      return facts.map((row) => ({
        ticker,
        concept: row.concept,
        value: row.value,
        validation_status: row.validation_status,
        period_end: String(row.period_end).slice(0, 10),
        limitation: row.limitation ?? null,
        filed: row.filed ?? null,
        method: row.method ?? null,
      }));
    },
    async getCorporateActions() {
      return actions;
    },
    async getNormalizationDecisions() {
      return decisions;
    },
  };
}

function countBy<T extends string>(values: T[]) {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

async function main() {
  const { url } = productionReader();
  const raw = readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8");
  const dataset = JSON.parse(raw) as {
    publishedAt?: string;
    universe: Array<{
      symbol: string;
      name?: string;
      score?: number | null;
      band?: string | null;
      sector?: string | null;
      industry?: string | null;
      indexes?: string[];
    }>;
  };
  const since = barHistorySinceDate();
  const lists = INDEX_LISTS.map((list) => ({ ...list, members: membersFromDataset(raw, list) }));
  const current = new Map<string, PublishedScoreRow>();
  const members = [];
  const divergences = [];
  let index = 0;
  for (const company of dataset.universe) {
    index += 1;
    const symbol = company.symbol;
    const latestRows = await restAll<{ close: number; trading_date: string; exchange: string | null; validation_status: string }>(
      url,
      `latest_prices?select=close,trading_date,exchange,validation_status&ticker=eq.${symbol}&validation_status=eq.valid`,
    );
    const latest = latestRows[0];
    const price = finite(latest ? Number(latest.close) : null);
    const sector = company.sector ?? null;
    const industry = company.industry ?? null;
    if (!latest || price == null) {
      const result = scoreSnapshot({
        price: 0,
        pe: null,
        revenueGrowth: null,
        netMargin: null,
        currentRatio: null,
        debtToEquity: null,
        yearLow: null,
        yearHigh: null,
        history: [],
        sector,
        industry,
      });
      members.push({
        symbol,
        name: company.name ?? symbol,
        indexes: company.indexes ?? [],
        sector,
        industry,
        industryGroup: result.industryGroup,
        published: company.score ?? null,
        score: null,
        band: null,
        methodologyVersion: "5",
        unscoredReason: result.unscoredReason,
        availablePillars: result.availablePillars,
        missingPillars: result.missingPillars,
        coverage: result.coverage.available,
        pillars: Object.fromEntries(result.pillars.map((pillar) => [pillar.label, pillar.score])),
        liveScore: null,
        match: true,
        reason: "no stored price",
      });
      continue;
    }
    const bars = await restAll<{ trading_date: string; high: number | null; low: number | null; close: number }>(
      url,
      `normalized_price_bars?select=trading_date,high,low,close&ticker=eq.${symbol}&validation_status=eq.valid&normalization_version=eq.1&trading_date=gte.${since}&order=trading_date.asc`,
    );
    const facts = await restAll<{ concept: string; value: number | null; period_end: string; validation_status: string; filed?: string | null; method?: string | null; limitation?: string | null }>(
      url,
      `sec_statement_facts?select=concept,value,period_end,validation_status,filed,method,limitation&ticker=eq.${symbol}&or=(concept.like.metric:*,concept.eq.EarningsPerShareDiluted,concept.eq.EarningsPerShareBasic)`,
    );
    const actions = await restAll<{ action_date: string; factor: number | null }>(url, `corporate_actions?select=action_date,factor&ticker=eq.${symbol}`);
    const decisions = await restAll<{ published_date: string; action: string }>(
      url,
      `normalization_decisions?select=published_date,action&ticker=eq.${symbol}&normalization_version=eq.1`,
    );
    await preloadCanonicalCompanyfacts(symbol);
    const rankingInputs = scoreCanonicalStoredData({
      ticker: symbol,
      price,
      bars,
      sector,
      industry,
      coverageGates: true,
      asOf: latest.trading_date,
      actions,
      decisions,
    });
    const rankingResult = scoreFromInputs(rankingInputs, sector, industry);
    let liveScore: number | null = null;
    try {
      const snapshot = await buildValidatedSnapshot(symbol, memoryStore(symbol, latest, bars, facts, actions, decisions));
      liveScore = scoreSnapshot({ ...snapshot }).score;
    } catch {
      liveScore = null;
    }
    const match = liveScore === rankingResult.score;
    if (!match) divergences.push({ symbol, live: liveScore, ranking: rankingResult.score });
    const pillar = (label: string) => rankingResult.pillars.find((item) => item.label === label)?.score ?? null;
    current.set(symbol, {
      symbol,
      name: company.name || symbol,
      score: rankingResult.score,
      band: rankingResult.band,
      indexes: company.indexes ?? [],
      price,
      priceTradingDate: latest?.trading_date ?? null,
      priceValidationStatus: latest?.validation_status ?? null,
      marketCap: rankingInputs.marketCap,
      pe: rankingInputs.pe,
      annualPe: rankingInputs.annualPe,
      revenueGrowth: rankingInputs.revenueGrowth,
      netMargin: rankingInputs.netMargin,
      currentRatio: rankingInputs.currentRatio,
      debtToEquity: rankingInputs.debtToEquity,
      value: pillar("Value"),
      growth: pillar("Growth"),
      quality: pillar("Quality"),
      health: pillar("Financial Health"),
      momentum: pillar("Momentum"),
      sector,
      industry,
      industryGroup: rankingResult.industryGroup,
      methodologyVersion: "5",
      scoreStatus: rankingResult.score != null ? "current" : "unavailable",
      unscoredReason: rankingResult.unscoredReason,
      availablePillars: rankingResult.availablePillars,
      missingPillars: rankingResult.missingPillars,
    });
    members.push({
      symbol,
      name: company.name ?? symbol,
      indexes: company.indexes ?? [],
      sector,
      industry,
      industryGroup: rankingResult.industryGroup,
      published: company.score ?? null,
      score: rankingResult.score,
      band: rankingResult.band,
      methodologyVersion: rankingResult.methodologyVersion,
      unscoredReason: rankingResult.unscoredReason,
      availablePillars: rankingResult.availablePillars,
      missingPillars: rankingResult.missingPillars,
      coverage: rankingResult.coverage.available,
      pillars: {
        Value: pillar("Value"),
        Growth: pillar("Growth"),
        Quality: pillar("Quality"),
        "Financial Health": pillar("Financial Health"),
        Momentum: pillar("Momentum"),
      },
      liveScore,
      match,
    });
    if (index % 50 === 0) console.error(`scored ${index}/${dataset.universe.length}`);
  }

  const previousRows = new Map<string, PublishedScoreRow>();
  for (const row of dataset.universe as PublishedScoreRow[]) {
    previousRows.set(row.symbol, { ...row, scoreStatus: row.scoreStatus ?? "current" });
  }
  const publishedUniverse = assembleCanonicalPublication({
    members: canonicalMembers(lists, marketSymbol),
    previous: previousRows,
    current,
  });
  const scored = members.filter((row) => row.score != null);
  const unscored = members.filter((row) => row.score == null);
  const sp500 = members
    .filter((row) => row.indexes.includes("sp500") && row.score != null)
    .sort((left, right) => (right.score ?? -1) - (left.score ?? -1) || left.symbol.localeCompare(right.symbol))
    .slice(0, 25)
    .map((row, rank) => ({ rank: rank + 1, symbol: row.symbol, score: row.score, band: row.band, coverage: row.coverage }));
  const well = members.find((row) => row.symbol === "WELL") ?? null;
  const echo = publishedUniverse.find((row) => row.symbol === "ECHO") ?? null;
  const spcx = publishedUniverse.find((row) => row.symbol === "SPCX") ?? null;
  const summary = {
    mode: "dry-run-m5-stored",
    writes: 0,
    marketstack: false,
    secRequests: 0,
    universe: members.length,
    publishedUniverse: publishedUniverse.length,
    scored: scored.length,
    unscored: unscored.length,
    coverage: countBy(members.map((row) => String(row.coverage))),
    reasons: countBy(unscored.map((row) => row.unscoredReason ?? "none")),
    groups: countBy(members.map((row) => row.industryGroup)),
    unscoredByGroup: countBy(unscored.map((row) => row.industryGroup)),
    carriedForward: publishedUniverse.filter((row) => row.scoreStatus === "carried-forward").map((row) => row.symbol),
    mismatchCount: divergences.length,
    mismatches: divergences,
    dropped: dataset.universe.filter((row) => !publishedUniverse.some((item) => item.symbol === row.symbol)).map((row) => row.symbol),
    well,
    echo: echo ? { present: true, score: echo.score, scoreStatus: echo.scoreStatus, methodologyVersion: echo.methodologyVersion, unscoredReason: echo.unscoredReason } : { present: false },
    spcx: spcx ? { present: true, score: spcx.score, scoreStatus: spcx.scoreStatus, methodologyVersion: spcx.methodologyVersion, unscoredReason: spcx.unscoredReason } : { present: false },
    top25: sp500,
    publishedAt: dataset.publishedAt ?? null,
    baselineFivePillarEligible: 366,
  };
  mkdirSync(path.dirname(REPORT), { recursive: true });
  writeFileSync(REPORT, JSON.stringify({ ...summary, members, publishedUniverse }, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
