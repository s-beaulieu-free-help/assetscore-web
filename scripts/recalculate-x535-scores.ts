/**
 * Dry-run score recalculation for the five X5.35 curated tickers.
 * Uses stored prices and the shared scoring-input calculation. Does not write snapshots.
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
import {
  X535_CIK,
  X535_METRIC_TICKERS,
  X535_SCORE_TICKERS,
  assertX535WritesClosed,
} from "../src/lib/x5-35-release.ts";
import { productionReader, readTickerFacts, restAll } from "./x535-production-read.ts";
import type { SecIngestRow } from "../src/lib/sec-ingest-accounting.ts";
import { buildValidatedSnapshot, type ValidatedStore } from "../src/lib/validated-snapshot.ts";

const REPORT = path.join(process.cwd(), "shadow", "sec", "cache", "x535-score-preview.json");

function finite(value: number | null | undefined) {
  return value != null && Number.isFinite(value) ? value : null;
}

function overlayMetrics(ticker: string, stored: SecIngestRow[], factsTree: unknown, group: ReturnType<typeof industryGroupFor>) {
  if (!X535_METRIC_TICKERS.includes(ticker as (typeof X535_METRIC_TICKERS)[number])) return stored;
  const extracted = extractFacts(factsTree as Parameters<typeof extractFacts>[0], ticker);
  const planned = calculateMetrics(extracted, group)
    .filter((metric) => metric.end)
    .map((metric) => ({
      ticker,
      concept: `metric:${metric.metric}`,
      period_end: metric.end as string,
      value: metric.accepted,
      unit: metric.unit,
      form: metric.form,
      accession: metric.accession,
      filed: metric.filed || null,
      method: metric.method,
      validation_status: metric.reliable && metric.accepted != null ? "valid" : "unsupported",
      limitation: metric.reason || null,
    }));
  const merged = new Map(stored.map((row) => [`${row.concept}|${String(row.period_end).slice(0, 10)}|${row.method}`, row]));
  for (const row of planned) merged.set(`${row.concept}|${row.period_end}|${row.method}`, row);
  return [...merged.values()];
}

function memoryStore(
  ticker: string,
  price: { close: number; trading_date: string },
  bars: Array<{ trading_date: string; high: number | null; low: number | null; close: number }>,
  facts: SecIngestRow[],
  actions: Array<{ action_date: string; factor: number | null }>,
  decisions: Array<{ published_date: string; action: string }>,
): ValidatedStore {
  return {
    async getLatestPrice() {
      return {
        ticker,
        trading_date: price.trading_date,
        close: price.close,
        currency: "USD",
        exchange: null,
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
        value: row.value == null ? null : Number(row.value),
        validation_status: String(row.validation_status),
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

function pillars(result: ReturnType<typeof scoreSnapshot>) {
  const item = (label: string) => result.pillars.find((pillar) => pillar.label === label);
  const value = (label: string) => item(label)?.score ?? null;
  const omitted = result.pillars
    .filter((pillar) => pillar.score == null)
    .map((pillar) => ({ label: pillar.label, reason: pillar.note, industryOmitted: pillar.omitted === true }));
  return {
    score: result.score,
    band: result.band,
    value: value("Value"),
    growth: value("Growth"),
    quality: value("Quality"),
    health: value("Financial Health"),
    momentum: value("Momentum"),
    methodologyVersion: result.methodologyVersion,
    omitted,
  };
}

async function main() {
  assertX535WritesClosed(process.argv, "X5.35 score writes");
  const { db, url } = productionReader();
  const dataset = JSON.parse(readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8")) as {
    universe: Array<Record<string, unknown> & { symbol: string; sector?: string | null; industry?: string | null; score?: number | null }>;
  };
  const companyfacts = new Map<string, unknown>();
  let secRequests = 0;
  for (const ticker of X535_METRIC_TICKERS) {
    const cik = X535_CIK[ticker];
    const factsFile = await secJson(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, path.join("companyfacts", `${cik}.json`));
    if (!factsFile.fromCache) secRequests += 1;
    companyfacts.set(ticker, factsFile.data);
  }
  const snapshotProbe = await fetch(`${url}/rest/v1/score_snapshots?select=symbol,as_of,methodology_version,score&symbol=in.(MRNA,DD,CPT,GS,VMRK)&order=as_of.desc&limit=20`, {
    headers: {
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY ?? "",
      Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY ?? ""}`,
    },
  });
  const snapshotBody = await snapshotProbe.text();
  const since = barHistorySinceDate();
  const preview = [];
  for (const ticker of X535_SCORE_TICKERS) {
    const published = dataset.universe.find((row) => row.symbol === ticker);
    const latestRows = await restAll<{ close: number; trading_date: string }>(url, `latest_prices?select=close,trading_date&ticker=eq.${ticker}&validation_status=eq.valid`);
    const price = finite(latestRows[0] ? Number(latestRows[0].close) : null);
    const bars = await restAll<{ trading_date: string; high: number | null; low: number | null; close: number }>(
      url,
      `normalized_price_bars?select=trading_date,high,low,close&ticker=eq.${ticker}&validation_status=eq.valid&normalization_version=eq.1&trading_date=gte.${since}&order=trading_date.asc`,
    );
    const actions = await restAll<{ action_date: string; factor: number | null }>(url, `corporate_actions?select=action_date,factor&ticker=eq.${ticker}`);
    const decisions = await restAll<{ published_date: string; action: string }>(
      url,
      `normalization_decisions?select=published_date,action&ticker=eq.${ticker}&normalization_version=eq.1`,
    );
    const stored = await readTickerFacts(db, ticker);
    if (price == null || !latestRows[0]) {
      preview.push({ ticker, error: "no stored price" });
      continue;
    }
    const group = industryGroupFor(published?.sector, published?.industry);
    const corrected = overlayMetrics(ticker, stored, companyfacts.get(ticker), group);
    const sector = published?.sector ?? null;
    const industry = published?.industry ?? null;
    await preloadCanonicalScoringEvidence(ticker);
    const rankingInputs = scoreCanonicalStoredData({
      ticker,
      price,
      bars,
      sector,
      industry,
      coverageGates: true,
      actions,
      decisions,
    });
    if (!validateCanonicalSnapshot({
      symbol: ticker,
      revenue: rankingInputs.revenue,
      eps: rankingInputs.eps,
      marketCap: rankingInputs.marketCap,
      canonicalMetadata: canonicalMetadataFromStoredScore(rankingInputs),
    }).accepted) {
      preview.push({ ticker, error: "canonical snapshot is incomplete or unverified" });
      continue;
    }
    const rankingCorrected = scoreSnapshot({
      price: rankingInputs.price,
      pe: rankingInputs.pe,
      revenueGrowth: rankingInputs.revenueGrowth,
      netMargin: rankingInputs.netMargin,
      currentRatio: rankingInputs.currentRatio,
      debtToEquity: rankingInputs.debtToEquity,
      revenue: rankingInputs.revenue,
      operatingIncome: rankingInputs.operatingIncome,
      shareholdersEquity: rankingInputs.shareholdersEquity,
      operatingCashFlow: rankingInputs.operatingCashFlow,
      cash: rankingInputs.cash,
      currentLiabilities: rankingInputs.currentLiabilities,
      currentAssets: rankingInputs.currentAssets,
      inventory: rankingInputs.inventory,
      totalDebt: rankingInputs.totalDebt,
      interestExpense: rankingInputs.interestExpense,
      exceptionalGainLoss: rankingInputs.exceptionalGainLoss,
      yearLow: rankingInputs.yearLow,
      yearHigh: rankingInputs.yearHigh,
      history: rankingInputs.history,
      sector,
      industry,
      statementDate: rankingInputs.statementDate,
    });
    const liveSnapshot = await buildValidatedSnapshot(
      ticker,
      memoryStore(ticker, { close: price, trading_date: latestRows[0].trading_date }, bars, corrected, actions, decisions),
    );
    const liveCorrected = scoreSnapshot({ ...liveSnapshot });
    const financials = rankingInputs;
    preview.push({
      ticker,
      price,
      publishedScore: published?.score ?? null,
      liveScore: liveCorrected.score,
      rankingScore: rankingCorrected.score,
      scoresMatch: liveCorrected.score === rankingCorrected.score,
      live: pillars(liveCorrected),
      ranking: pillars(rankingCorrected),
      inputs: {
        revenue: financials.revenue,
        revenueGrowth: financials.revenueGrowth,
        netMargin: financials.netMargin,
        currentRatio: financials.currentRatio,
        debtToEquity: financials.debtToEquity,
        operatingIncome: financials.operatingIncome,
        shareholdersEquity: financials.shareholdersEquity,
        operatingCashFlow: financials.operatingCashFlow,
        statementEnd: financials.statementEnd,
        statementDate: financials.statementDate,
      },
    });
  }
  const summary = {
    mode: "dry-run",
    writes: 0,
    marketstack: false,
    secRequests,
    scoreSnapshotRead: {
      status: snapshotProbe.status,
      ok: snapshotProbe.ok,
      body: snapshotProbe.ok ? JSON.parse(snapshotBody) : snapshotBody.slice(0, 300),
    },
    preview,
  };
  mkdirSync(path.dirname(REPORT), { recursive: true });
  writeFileSync(REPORT, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
