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
  methodology4HistoryAppend,
  type PublishedScoreRow,
} from "../src/lib/ranking-publication";
import { rankingPublicationGate } from "./ranking-publication-gate";

const REFRESH_GAP_MS = 20 * 60 * 60 * 1000;

const TOP_COUNT = 8;

function finite(value: number | null | undefined) {
  return value != null && Number.isFinite(value) ? value : null;
}

async function rest<T>(pathAndQuery: string): Promise<T[]> {
  const url = process.env.SUPABASE_URL?.replace(/\/$/, "").replace(/\/rest\/v1$/, "");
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

async function storedSnapshot(symbol: string) {
  const latestRows = await rest<{ close: number; trading_date: string; exchange: string | null }>(
    `latest_prices?select=close,trading_date,exchange&ticker=eq.${symbol}&validation_status=eq.valid`,
  );
  const latest = latestRows[0];
  const price = finite(latest ? Number(latest.close) : null);
  if (!latest || price == null) return null;
  const bars = await rest<{ trading_date: string; high: number | null; low: number | null; close: number }>(
    `normalized_price_bars?select=trading_date,high,low,close&ticker=eq.${symbol}&validation_status=eq.valid&normalization_version=eq.1&order=trading_date.asc`,
  );
  const facts = await rest<{ concept: string; value: number | null; period_end: string; validation_status: string }>(
    `sec_statement_facts?select=concept,value,period_end,validation_status&ticker=eq.${symbol}&concept=like.metric:*`,
  );
  const metric = (name: string) => {
    const rows = facts
      .filter((row) => row.concept === `metric:${name}`)
      .sort((left, right) => right.period_end.localeCompare(left.period_end));
    const latestPeriod = rows[0]?.period_end;
    const current = rows.find((row) => row.period_end === latestPeriod && row.validation_status === "valid" && row.value != null);
    return current?.value == null ? null : Number(current.value);
  };
  const highs = bars.map((bar) => bar.high).filter((value): value is number => value != null);
  const lows = bars.map((bar) => bar.low).filter((value): value is number => value != null);
  const history = bars.flatMap((bar) => (bar.close > 0 ? [{ date: bar.trading_date, price: Number(bar.close) }] : []));
  const eps = metric("ttm_diluted_eps");
  const shares = metric("shares_outstanding");
  return {
    price,
    pe: eps != null && eps > 0 ? price / eps : null,
    annualPe: null as number | null,
    revenueGrowth: metric("revenue_growth"),
    netMargin: metric("net_margin"),
    currentRatio: metric("current_ratio"),
    debtToEquity: metric("debt_to_equity"),
    revenue: metric("annual_revenue"),
    operatingIncome: metric("operating_income"),
    shareholdersEquity: metric("shareholders_equity"),
    operatingCashFlow: metric("operating_cash_flow"),
    cash: metric("cash"),
    currentLiabilities: metric("current_liabilities"),
    currentAssets: metric("current_assets"),
    inventory: metric("inventory"),
    totalDebt: metric("total_debt"),
    interestExpense: metric("interest_expense"),
    exceptionalGainLoss: metric("exceptional_gain_loss"),
    yearLow: lows.length ? Math.min(...lows) : null,
    yearHigh: highs.length ? Math.max(...highs) : null,
    history,
    marketCap: shares != null && shares > 0 ? shares * price : null,
    name: symbol,
  };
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
      score: number;
      band: string;
      indexes: string[];
      price: number | null;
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
      methodologyVersion: "4";
      scoreStatus: "current";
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
      statementDate: null,
    });
    if (result.score != null && result.band) {
      const pillar = (label: string) => result.pillars.find((item) => item.label === label)?.score ?? null;
      scored.set(symbol, {
        symbol,
        name: nameByMarket.get(symbol) || stored.name || symbol,
        score: result.score,
        band: result.band,
        indexes: indexesByMarket.get(symbol) ?? [],
        price,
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
        methodologyVersion: "4",
        scoreStatus: "current",
      });
    } else {
      console.log(`${index}/${symbols.length} ${symbol} has no new score, membership retained`);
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
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, `${JSON.stringify(published, null, 2)}\n`);
  const asOf = published.publishedAt.slice(0, 10);
  const historyDestination = path.join(process.cwd(), "src", "data", "score-history.json");
  let existing: ScoreObservation[] = [];
  try {
    existing = (JSON.parse(readFileSync(historyDestination, "utf8")) as { observations?: ScoreObservation[] }).observations ?? [];
  } catch {
    existing = [];
  }
  const observations = methodology4HistoryAppend(existing, published.universe, asOf) as ScoreObservation[];
  writeFileSync(historyDestination, `${JSON.stringify({ observations }, null, 2)}\n`);
  const today = observations.filter((row) => row.asOf === asOf && row.methodologyVersion === "4");
  await upsertSnapshots(today, asOf).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Snapshot upsert failed. The JSON files were still written.");
  });
  for (const list of published.lists) {
    console.log(`${list.name}: published ${list.entries.length}`);
  }
  console.log(`Published from stored Marketstack and SEC data at ${published.publishedAt}.`);
}

async function upsertSnapshots(rows: ScoreObservation[], asOf: string) {
  const url = process.env.SUPABASE_URL?.replace(/\/$/, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    console.log("Supabase snapshot upsert skipped. Score history is in the JSON file.");
    return;
  }
  const payload = rows.map((row) => ({
    symbol: row.symbol,
    as_of: asOf,
    methodology_version: "4",
    company_name: row.name,
    industry_group: row.industryGroup,
    score: row.score,
    value_score: row.value,
    growth_score: row.growth,
    quality_score: row.quality,
    health_score: row.health,
    momentum_score: row.momentum,
  }));
  for (let index = 0; index < payload.length; index += 200) {
    const chunk = payload.slice(index, index + 200);
    const response = await fetch(`${url}/rest/v1/score_snapshots?on_conflict=symbol,as_of,methodology_version`, {
      method: "POST",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates",
      },
      body: JSON.stringify(chunk),
    });
    if (!response.ok) throw new Error(`Snapshot upsert returned ${response.status}.`);
  }
  console.log(`Upserted ${payload.length} score snapshots.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Ranking publish failed.");
  process.exit(1);
});
