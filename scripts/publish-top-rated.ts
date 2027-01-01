import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { INDEX_LISTS, membersFromDataset } from "./index-constituents";
import { scoreSnapshot } from "../src/lib/score";
import { preservePublishedSectors, rankSectors } from "../src/lib/sectors";
import type { ScoreObservation } from "../src/lib/score-history";
import {
  assembleCanonicalPublication,
  canonicalMembers,
  methodology5HistoryAppend,
  type PublishedScoreRow,
} from "../src/lib/ranking-publication";
import { rankingPublicationGate } from "./ranking-publication-gate";

const REFRESH_GAP_MS = 20 * 60 * 60 * 1000;

const TOP_COUNT = 8;

function finite(value: number | null | undefined) {
  return value != null && Number.isFinite(value) ? value : null;
}

function supabaseBaseUrl() {
  return process.env.SUPABASE_URL?.replace(/\/$/, "").replace(/\/rest\/v1$/, "");
}

async function rest<T>(pathAndQuery: string): Promise<T[]> {
  const url = supabaseBaseUrl();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) throw new Error("Supabase credentials are missing.");
  const rows: T[] = [];
  for (let offset = 0; ; offset += 1000) {
    const separator = pathAndQuery.includes("?") ? "&" : "?";
    const response = await fetch(`${url}/rest/v1/${pathAndQuery}${separator}limit=1000&offset=${offset}`, {
      headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
    });
    if (!response.ok) throw new Error(`Stored market data returned ${response.status}.`);
    const chunk = (await response.json()) as T[];
    rows.push(...chunk);
    if (chunk.length < 1000) return rows;
  }
}

let marketStore: {
  getLatestPrice(ticker: string): Promise<{ close: number; trading_date: string; validation_status: string } | null>;
  getNormalizedBars(ticker: string, sinceDate?: string): Promise<Array<{ trading_date: string; high: number | null; low: number | null; close: number }>>;
  getCorporateActions?(ticker: string): Promise<Array<{ action_date: string; factor: number | null }>>;
  getNormalizationDecisions?(ticker: string): Promise<Array<{ published_date: string; action: string }>>;
} | null | undefined;

async function publicationMarketStore() {
  if (marketStore !== undefined) return marketStore;
  // Loaded after the publication gate: validated-snapshot reads coverage CSVs on import.
  const { marketDataAdapterKind } = await import("../src/lib/market-data-query-client");
  const marketAdapter = marketDataAdapterKind();
  if (!marketAdapter) {
    marketStore = null;
    return marketStore;
  }
  if (marketAdapter !== "database") {
    throw new Error(`unsupported market-data adapter ${marketAdapter}`);
  }
  const { createProductionValidatedStore } = await import("../src/lib/validated-snapshot");
  marketStore = createProductionValidatedStore();
  return marketStore;
}

async function storedSnapshot(symbol: string) {
  // Loaded after the publication gate: data-eligibility reads its CSV reports on import.
  const { barHistorySinceDate } = await import("../src/lib/scoring-inputs");
  const { canonicalMetadataFromStoredScore, preloadCanonicalScoringEvidence, scoreCanonicalStoredData } = await import("../src/lib/canonical-stored-data");
  const { validateCanonicalSnapshot } = await import("../src/lib/canonical-snapshot-integrity");
  const marketStore = await publicationMarketStore();
  const latest = marketStore
    ? await marketStore.getLatestPrice(symbol)
    : (await rest<{ close: number; trading_date: string; exchange: string | null; validation_status: string }>(
      `latest_prices?select=close,trading_date,exchange,validation_status&ticker=eq.${symbol}&validation_status=eq.valid`,
    ))[0];
  const price = finite(latest ? Number(latest.close) : null);
  if (!latest || price == null) return null;
  const since = barHistorySinceDate();
  const bars = marketStore
    ? await marketStore.getNormalizedBars(symbol, since)
    : await rest<{ trading_date: string; high: number | null; low: number | null; close: number }>(
      `normalized_price_bars?select=trading_date,high,low,close&ticker=eq.${symbol}&validation_status=eq.valid&normalization_version=eq.1&trading_date=gte.${since}&order=trading_date.asc`,
    );
  const facts = marketStore
    ? []
    : await rest<{ concept: string; value: number | null; period_end: string; validation_status: string; filed?: string | null; method?: string | null; limitation?: string | null }>(
      `sec_statement_facts?select=concept,value,period_end,validation_status,filed,method,limitation&ticker=eq.${symbol}&or=(concept.like.metric:*,concept.eq.EarningsPerShareDiluted,concept.eq.EarningsPerShareBasic)`,
    );
  const actions = marketStore
    ? await marketStore.getCorporateActions?.(symbol) ?? []
    : await rest<{ action_date: string; factor: number | null }>(
      `corporate_actions?select=action_date,factor&ticker=eq.${symbol}`,
    );
  const decisions = marketStore
    ? await marketStore.getNormalizationDecisions?.(symbol) ?? []
    : await rest<{ published_date: string; action: string }>(
      `normalization_decisions?select=published_date,action&ticker=eq.${symbol}&normalization_version=eq.1`,
    );
  const { loadScreenerDataset } = await import("../src/lib/screener");
  const published = loadScreenerDataset().rows.find((row) => row.symbol === symbol);
  await preloadCanonicalScoringEvidence(symbol);
  const inputs = scoreCanonicalStoredData({
    ticker: symbol,
    price,
    bars,
    sector: published?.sector ?? null,
    industry: published?.industry ?? null,
    coverageGates: true,
    actions,
    decisions,
  });
  void facts;
  const snapshot = {
    ...inputs,
    name: symbol,
    symbol,
    canonicalMetadata: canonicalMetadataFromStoredScore(inputs),
  };
  const pricedSnapshot = {
    ...snapshot,
    priceTradingDate: latest.trading_date,
    priceValidationStatus: latest.validation_status,
  };
  if (!validateCanonicalSnapshot(snapshot).accepted) {
    return {
      ...pricedSnapshot,
      pe: null,
      revenue: null,
      netMargin: null,
      eps: null,
      marketCap: null,
      revenueGrowth: null,
      currentRatio: null,
      debtToEquity: null,
      operatingIncome: null,
      shareholdersEquity: null,
    };
  }
  return pricedSnapshot;
}

function marketSymbol(symbol: string) {
  return symbol.replace(/\./g, "-");
}

function datasetIsCurrent() {
  try {
    const raw = readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8");
    const publishedAt = Date.parse((JSON.parse(raw) as { publishedAt?: string }).publishedAt ?? "");
    return Number.isFinite(publishedAt) && Date.now() - publishedAt < REFRESH_GAP_MS;
  } catch {
    return false;
  }
}

async function main() {
  const gate = rankingPublicationGate(process.env);
  if (!gate.allowed) {
    console.error(gate.reason);
    process.exitCode = 1;
    return;
  }
  if (!process.argv.includes("--probe") && datasetIsCurrent() && !process.argv.includes("--force")) {
    console.log("The daily dataset is already current. Top Rated and the Stock Screener share the nightly publish.");
    return;
  }
  let cachedRaw: string | null = null;
  try {
    cachedRaw = readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8");
  } catch {
    cachedRaw = null;
  }
  const previousClassification = new Map<string, { sector: string | null; industry: string | null }>();
  try {
    const parsed = JSON.parse(cachedRaw ?? "") as {
      universe?: Array<{ symbol?: string; sector?: string | null; industry?: string | null }>;
    };
    for (const row of parsed.universe ?? []) {
      const symbol = String(row.symbol ?? "").trim().toUpperCase();
      if (!symbol) continue;
      previousClassification.set(marketSymbol(symbol), {
        sector: typeof row.sector === "string" && row.sector.trim() ? row.sector.trim() : null,
        industry: typeof row.industry === "string" && row.industry.trim() ? row.industry.trim() : null,
      });
    }
  } catch {
    previousClassification.clear();
  }
  const lists = [];
  for (const list of INDEX_LISTS) {
    const members = membersFromDataset(cachedRaw, list);
    lists.push({ ...list, members });
    console.log(`${list.name}: ${members.length} constituents from last-known-good cache`);
  }
  if (process.argv.includes("--probe")) return;

  const bySymbol = new Map<string, { symbol: string; name: string }>();
  for (const list of lists) {
    for (const member of list.members) {
      if (!bySymbol.has(member.symbol)) bySymbol.set(member.symbol, member);
    }
  }
  const symbols = [...bySymbol.keys()].map(marketSymbol);
  console.log(`Unique symbols: ${symbols.length}`);
  const { preloadCanonicalCompanyfactsBatch } = await import("../src/lib/canonical-stored-data");
  await preloadCanonicalCompanyfactsBatch(symbols);

  const nameByMarket = new Map<string, string>();
  const indexesByMarket = new Map<string, string[]>();
  for (const list of lists) {
    for (const member of list.members) {
      const key = marketSymbol(member.symbol);
      if (!nameByMarket.has(key)) nameByMarket.set(key, member.name);
      const membership = indexesByMarket.get(key) ?? [];
      if (!membership.includes(list.id)) membership.push(list.id);
      indexesByMarket.set(key, membership);
    }
  }

  const scored = new Map<
    string,
    {
      symbol: string;
      name: string;
      score: number | null;
      band: string | null;
      indexes: string[];
      price: number | null;
      priceTradingDate: string | null;
      priceValidationStatus: string | null;
      marketCap: number | null;
      pe: number | null;
      annualPe: number | null;
      revenueGrowth: number | null;
      netMargin: number | null;
      currentRatio: number | null;
      debtToEquity: number | null;
      value: number | null;
      growth: number | null;
      quality: number | null;
      health: number | null;
      momentum: number | null;
      sector: string | null;
      industry: string | null;
      industryGroup: string;
      methodologyVersion: "5";
      scoreStatus: "current" | "unavailable";
      unscoredReason: string | null;
      availablePillars: string[];
      missingPillars: string[];
    }
  >();
  let index = 0;
  for (const symbol of symbols) {
    index += 1;
    const stored = await storedSnapshot(symbol);
    const price = stored?.price ?? null;
    if (!stored || price == null) {
      console.log(`${index}/${symbols.length} ${symbol} has no new score, membership retained`);
      continue;
    }
    const classification = previousClassification.get(symbol) ?? { sector: null, industry: null };
    const result = scoreSnapshot({
      price,
      pe: stored.pe,
      revenueGrowth: stored.revenueGrowth,
      netMargin: stored.netMargin,
      currentRatio: stored.currentRatio,
      debtToEquity: stored.debtToEquity,
      revenue: stored.revenue,
      operatingIncome: stored.operatingIncome,
      shareholdersEquity: stored.shareholdersEquity,
      operatingCashFlow: stored.operatingCashFlow,
      cash: stored.cash,
      currentLiabilities: stored.currentLiabilities,
      currentAssets: stored.currentAssets,
      inventory: stored.inventory,
      totalDebt: stored.totalDebt,
      interestExpense: stored.interestExpense,
      exceptionalGainLoss: stored.exceptionalGainLoss,
      yearLow: stored.yearLow,
      yearHigh: stored.yearHigh,
      history: stored.history,
      sector: classification.sector,
      industry: classification.industry,
      statementDate: stored.statementDate,
    });
    const pillar = (label: string) => result.pillars.find((item) => item.label === label)?.score ?? null;
    scored.set(symbol, {
      symbol,
      name: nameByMarket.get(symbol) || stored.name || symbol,
      score: result.score,
      band: result.band,
      indexes: indexesByMarket.get(symbol) ?? [],
      price,
      priceTradingDate: stored.priceTradingDate ?? null,
      priceValidationStatus: stored.priceValidationStatus ?? null,
      marketCap: stored.marketCap,
      pe: stored.pe,
      annualPe: stored.annualPe,
      revenueGrowth: stored.revenueGrowth,
      netMargin: stored.netMargin,
      currentRatio: stored.currentRatio,
      debtToEquity: stored.debtToEquity,
      value: pillar("Value"),
      growth: pillar("Growth"),
      quality: pillar("Quality"),
      health: pillar("Financial Health"),
      momentum: pillar("Momentum"),
      sector: classification.sector,
      industry: classification.industry,
      industryGroup: result.industryGroup,
      methodologyVersion: "5",
      scoreStatus: result.score != null && result.band ? "current" : "unavailable",
      unscoredReason: result.unscoredReason,
      availablePillars: result.availablePillars,
      missingPillars: result.missingPillars,
    });
    if (result.score == null) {
      console.log(`${index}/${symbols.length} ${symbol} is unscored, membership retained`);
    }
    if (index % 25 === 0) console.log(`${index}/${symbols.length} scored ${scored.size}`);
  }

  if (scored.size === 0) {
    console.log("No scored companies. The last published rankings were left unchanged.");
    return;
  }
  const previousRows = new Map<string, PublishedScoreRow>();
  try {
    const parsed = JSON.parse(cachedRaw ?? "") as { universe?: PublishedScoreRow[] };
    for (const row of parsed.universe ?? []) {
      const symbol = marketSymbol(String(row.symbol ?? ""));
      if (!symbol) continue;
      previousRows.set(symbol, { ...row, symbol, scoreStatus: row.scoreStatus ?? "current" });
    }
  } catch {
    previousRows.clear();
  }
  const publishedUniverse = assembleCanonicalPublication({
    members: canonicalMembers(lists, marketSymbol),
    previous: previousRows,
    current: scored as Map<string, PublishedScoreRow>,
  });
  let previousSectors: ReturnType<typeof rankSectors> | null = null;
  try {
    const parsed = JSON.parse(cachedRaw ?? "") as { sectors?: ReturnType<typeof rankSectors> };
    previousSectors = Array.isArray(parsed.sectors) ? parsed.sectors : null;
  } catch {
    previousSectors = null;
  }
  const sectors = preservePublishedSectors(previousSectors, rankSectors(publishedUniverse));
  const published = {
    publishedAt: new Date().toISOString(),
    sectors,
    lists: lists.map((list) => {
      const entries = publishedUniverse
        .filter((row) => row.indexes.includes(list.id) && row.score != null && row.band)
        .sort((left, right) => (right.score ?? -1) - (left.score ?? -1) || left.symbol.localeCompare(right.symbol))
        .slice(0, TOP_COUNT)
        .map((row, position) => ({
          rank: position + 1,
          symbol: row.symbol,
          name: row.name,
          score: row.score,
          band: row.band,
        }));
      return { id: list.id, name: list.name, entries };
    }),
    universe: publishedUniverse,
  };

  const destination = path.join(process.cwd(), "src", "data", "top-rated.json");
  const asOf = published.publishedAt.slice(0, 10);
  const historyDestination = path.join(process.cwd(), "src", "data", "score-history.json");
  let existing: ScoreObservation[] = [];
  try {
    existing = (JSON.parse(readFileSync(historyDestination, "utf8")) as { observations?: ScoreObservation[] }).observations ?? [];
  } catch {
    existing = [];
  }
  const observations = methodology5HistoryAppend(existing, published.universe, asOf) as ScoreObservation[];
  const today = observations.filter((row) => row.asOf === asOf && row.methodologyVersion === "5");
  // Snapshots persist before either JSON file is written, so a failed upsert
  // leaves the published dataset unchanged and the workflow commits nothing.
  await upsertSnapshots(today, asOf);
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, `${JSON.stringify(published, null, 2)}\n`);
  writeFileSync(historyDestination, `${JSON.stringify({ observations }, null, 2)}\n`);
  for (const list of published.lists) {
    console.log(`${list.name}: published ${list.entries.length}`);
  }
  console.log(`Published from stored Marketstack and SEC data at ${published.publishedAt}.`);
}

async function upsertSnapshots(rows: ScoreObservation[], asOf: string) {
  const url = supabaseBaseUrl();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) throw new Error("Snapshot upsert requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY. Nothing was published.");
  if (rows.length === 0) throw new Error("No score snapshots to persist. Nothing was published.");
  const payload = rows.map((row) => ({
    symbol: row.symbol,
    as_of: asOf,
    methodology_version: "5",
    company_name: row.name,
    industry_group: row.industryGroup,
    score: row.score,
    value_score: row.value,
    growth_score: row.growth,
    quality_score: row.quality,
    health_score: row.health,
    momentum_score: row.momentum,
  }));
  // One request is one statement, so PostgREST persists every row or none.
  const response = await fetch(`${url}/rest/v1/score_snapshots?on_conflict=symbol,as_of,methodology_version&select=symbol`, {
    method: "POST",
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=representation",
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(`Snapshot upsert returned ${response.status}. Nothing was published.`);
  const stored = (await response.json().catch(() => null)) as unknown;
  if (!Array.isArray(stored) || stored.length !== payload.length) {
    throw new Error(`Snapshot upsert stored ${Array.isArray(stored) ? stored.length : "no"} of ${payload.length} rows. Nothing was published.`);
  }
  console.log(`Upserted ${payload.length} score snapshots.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Ranking publish failed.");
  process.exit(1);
});
