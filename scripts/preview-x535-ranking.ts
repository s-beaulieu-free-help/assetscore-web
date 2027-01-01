/**
 * Dry-run ranking publication impact for X5.35.
 * Scores the curated universe from stored prices and the shared scoring inputs. Does not publish.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { secJson } from "../shadow/sec/client.ts";
import { extractFacts } from "../shadow/sec/facts.ts";
import { calculateMetrics } from "../shadow/sec/metrics.ts";
import { industryGroupFor, scoreSnapshot } from "../src/lib/score.ts";
import { barHistorySinceDate } from "../src/lib/scoring-inputs.ts";
import { canonicalMetadataFromStoredScore, preloadCanonicalScoringEvidence, scoreCanonicalStoredData } from "../src/lib/canonical-stored-data.ts";
import { validateCanonicalSnapshot } from "../src/lib/canonical-snapshot-integrity.ts";
import { X535_CIK, X535_METRIC_TICKERS, X535_SCORE_TICKERS, assertX535WritesClosed } from "../src/lib/x5-35-release.ts";
import { productionReader, restAll } from "./x535-production-read.ts";
import {
  assembleCanonicalPublication,
  canonicalMembers,
  type PublishedScoreRow,
} from "../src/lib/ranking-publication.ts";
import { buildValidatedSnapshot, type ValidatedStore } from "../src/lib/validated-snapshot.ts";
import { INDEX_LISTS, membersFromDataset } from "./index-constituents.ts";

const REPORT = path.join(process.cwd(), "shadow", "sec", "cache", "x535-ranking-preview.json");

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

async function main() {
  assertX535WritesClosed(process.argv, "X5.35 ranking publication");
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
      scoreStatus?: string;
    }>;
  };
  // --stored scores exactly the stored production rows, as publication does.
  const storedOnly = process.argv.includes("--stored");
  const overlays = new Map<string, Array<{ concept: string; value: number | null; period_end: string; validation_status: string; method: string; filed: string | null; limitation: string | null }>>();
  let secRequests = 0;
  for (const ticker of storedOnly ? [] : X535_METRIC_TICKERS) {
    const cik = X535_CIK[ticker];
    const company = dataset.universe.find((row) => row.symbol === ticker);
    const factsFile = await secJson(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, path.join("companyfacts", `${cik}.json`));
    if (!factsFile.fromCache) secRequests += 1;
    const extracted = extractFacts(factsFile.data, ticker);
    const planned = calculateMetrics(extracted, industryGroupFor(company?.sector, company?.industry))
      .filter((item) => item.end)
      .map((item) => ({
        concept: `metric:${item.metric}`,
        value: item.accepted,
        period_end: item.end as string,
        validation_status: item.reliable && item.accepted != null ? "valid" : "unsupported",
        method: item.method,
        filed: item.filed || null,
        limitation: item.reason || null,
      }));
    overlays.set(ticker, planned);
  }

  const since = barHistorySinceDate();
  const lists = INDEX_LISTS.map((list) => ({ ...list, members: membersFromDataset(raw, list) }));
  const scored = [];
  const current = new Map<string, PublishedScoreRow>();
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
    if (!latest || price == null) {
      scored.push({
        symbol,
        published: company.score ?? null,
        next: null,
        live: null,
        ranking: null,
        match: true,
        reason: "no stored price",
      });
      continue;
    }
    const bars = await restAll<{ trading_date: string; high: number | null; low: number | null; close: number }>(
      url,
      `normalized_price_bars?select=trading_date,high,low,close&ticker=eq.${symbol}&validation_status=eq.valid&normalization_version=eq.1&trading_date=gte.${since}&order=trading_date.asc`,
    );
    const storedFacts = await restAll<{ concept: string; value: number | null; period_end: string; validation_status: string; filed?: string | null; method?: string | null; limitation?: string | null }>(
      url,
      `sec_statement_facts?select=concept,value,period_end,validation_status,filed,method,limitation&ticker=eq.${symbol}&or=(concept.like.metric:*,concept.eq.EarningsPerShareDiluted,concept.eq.EarningsPerShareBasic)`,
    );
    const actions = await restAll<{ action_date: string; factor: number | null }>(url, `corporate_actions?select=action_date,factor&ticker=eq.${symbol}`);
    const decisions = await restAll<{ published_date: string; action: string }>(
      url,
      `normalization_decisions?select=published_date,action&ticker=eq.${symbol}&normalization_version=eq.1`,
    );
    const overlay = overlays.get(symbol);
    const facts = overlay
      ? (() => {
          const merged = new Map(storedFacts.map((row) => [`${row.concept}|${String(row.period_end).slice(0, 10)}|${row.method ?? ""}`, row]));
          for (const row of overlay) merged.set(`${row.concept}|${row.period_end}|${row.method}`, row);
          return [...merged.values()];
        })()
      : storedFacts;
    const sector = company.sector ?? null;
    const industry = company.industry ?? null;
    await preloadCanonicalScoringEvidence(symbol);
    const rankingInputs = scoreCanonicalStoredData({
      ticker: symbol,
      price,
      bars,
      sector,
      industry,
      coverageGates: true,
      actions,
      decisions,
    });
    const rankingEligible = validateCanonicalSnapshot({
      symbol,
      revenue: rankingInputs.revenue,
      eps: rankingInputs.eps,
      marketCap: rankingInputs.marketCap,
      canonicalMetadata: canonicalMetadataFromStoredScore(rankingInputs),
    }).accepted;
    const rankingResult = rankingEligible
      ? scoreFromInputs(rankingInputs, sector, industry)
      : scoreFromInputs({ ...rankingInputs, pe: null, revenue: null, netMargin: null, eps: null }, sector, industry);
    let liveScore: number | null = null;
    let liveInputs: ReturnType<typeof scoreCanonicalStoredData> | null = null;
    try {
      const snapshot = await buildValidatedSnapshot(symbol, memoryStore(symbol, latest, bars, facts, actions, decisions));
      liveScore = scoreSnapshot({ ...snapshot }).score;
      await preloadCanonicalScoringEvidence(symbol);
      liveInputs = scoreCanonicalStoredData({
        ticker: symbol,
        price: snapshot.price,
        bars,
        sector: snapshot.sector,
        industry: snapshot.industry,
        coverageGates: true,
        actions,
        decisions,
      });
    } catch (error) {
      liveScore = null;
      divergences.push({
        symbol,
        kind: "live-unavailable",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    const metricDiffs: string[] = [];
    if (liveInputs) {
      const keys = [
        "revenue",
        "revenueGrowth",
        "netMargin",
        "currentRatio",
        "debtToEquity",
        "operatingIncome",
        "shareholdersEquity",
        "operatingCashFlow",
        "cash",
        "currentLiabilities",
        "currentAssets",
        "inventory",
        "totalDebt",
        "interestExpense",
        "exceptionalGainLoss",
        "yearLow",
        "yearHigh",
        "pe",
        "eps",
        "statementDate",
      ] as const;
      for (const key of keys) {
        if (liveInputs[key] !== rankingInputs[key]) {
          metricDiffs.push(`${key}: live=${String(liveInputs[key])} ranking=${String(rankingInputs[key])}`);
        }
      }
      if (liveInputs.history.length !== rankingInputs.history.length) {
        metricDiffs.push(`historyLength: live=${liveInputs.history.length} ranking=${rankingInputs.history.length}`);
      }
    }
    const match = liveScore === rankingResult.score && metricDiffs.length === 0;
    if (!match) {
      divergences.push({
        symbol,
        kind: "score-or-input-mismatch",
        live: liveScore,
        ranking: rankingResult.score,
        metricDiffs,
      });
    }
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
      scoreStatus: rankingResult.score != null && rankingResult.band ? "current" : "unavailable",
      unscoredReason: rankingResult.unscoredReason,
      availablePillars: rankingResult.availablePillars,
      missingPillars: rankingResult.missingPillars,
    });
    scored.push({
      symbol,
      published: company.score ?? null,
      next: rankingResult.score,
      live: liveScore,
      ranking: rankingResult.score,
      match,
      publishedBand: company.band ?? null,
      nextBand: rankingResult.band,
      changed: (company.score ?? null) !== rankingResult.score,
      affected: X535_SCORE_TICKERS.includes(symbol as (typeof X535_SCORE_TICKERS)[number]),
      operatingCashFlow: rankingInputs.operatingCashFlow,
      metricDiffs,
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
  const echo = publishedUniverse.find((row) => row.symbol === "ECHO");
  const changed = scored.filter((row) => row.changed);
  const affected = scored.filter((row) => row.affected);
  const summary = {
    mode: storedOnly ? "dry-run-stored" : "dry-run",
    writes: 0,
    marketstack: false,
    secRequests,
    universe: dataset.universe.length,
    publishedUniverse: publishedUniverse.length,
    scored: scored.filter((row) => row.next != null).length,
    changedScores: changed.length,
    affected,
    otherChangedSample: changed.filter((row) => !row.affected).slice(0, 25),
    otherChangedCount: changed.filter((row) => !row.affected).length,
    mismatches: divergences,
    mismatchCount: divergences.length,
    echo: echo
      ? { present: true, score: echo.score, scoreStatus: echo.scoreStatus, methodologyVersion: echo.methodologyVersion }
      : { present: false },
    dropped: dataset.universe.filter((row) => !publishedUniverse.some((item) => item.symbol === row.symbol)).map((row) => row.symbol),
    publishedAt: dataset.publishedAt ?? null,
  };
  const report = storedOnly
    ? path.join(process.cwd(), "shadow", "sec", "x535-m5-ranking-preview-stored.json")
    : REPORT.replace(/\.json$/, "-m5.json");
  mkdirSync(path.dirname(report), { recursive: true });
  writeFileSync(report, JSON.stringify({ ...summary, scored, publishedUniverse }, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
