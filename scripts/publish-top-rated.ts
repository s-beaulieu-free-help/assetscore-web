import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { INDEX_LISTS, membersFromDataset } from "./index-constituents";
import { loadLastKnownGoodMembership, uniqueMembershipSymbols } from "../src/lib/index-membership";
import { assembleRankingPublication, type PublishedScoreRow } from "../src/lib/ranking-publication";
import { scoreSnapshot } from "../src/lib/score";
import { preservePublishedSectors, rankSectors } from "../src/lib/sectors";
import type { ScoreObservation } from "../src/lib/score-history";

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
      .filter((row) => row.concept === `metric:${name}` && row.validation_status === "valid" && row.value != null)
      .sort((left, right) => right.period_end.localeCompare(left.period_end));
    return rows[0]?.value == null ? null : Number(rows[0].value);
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
  const membership = loadLastKnownGoodMembership(process.cwd(), cachedRaw);
  const previousClassification = new Map<string, { sector: string | null; industry: string | null }>();
  for (const member of membership) {
    previousClassification.set(marketSymbol(member.symbol), {
      sector: member.sector,
      industry: member.industry,
    });
  }
  try {
    const parsed = JSON.parse(cachedRaw ?? "") as {
      universe?: Array<{ symbol?: string; sector?: string | null; industry?: string | null }>;
      membership?: Array<{ symbol?: string; sector?: string | null; industry?: string | null }>;
    };
    for (const row of [...(parsed.membership ?? []), ...(parsed.universe ?? [])]) {
      const symbol = String(row.symbol ?? "").trim().toUpperCase();
      if (!symbol) continue;
      const existing = previousClassification.get(marketSymbol(symbol)) ?? { sector: null, industry: null };
      previousClassification.set(marketSymbol(symbol), {
        sector: existing.sector ?? (typeof row.sector === "string" && row.sector.trim() ? row.sector.trim() : null),
        industry: existing.industry ?? (typeof row.industry === "string" && row.industry.trim() ? row.industry.trim() : null),
      });
    }
  } catch {
    // Keep last-known-good membership classification when the published dataset cannot be read.
  }
  const lists = [];
  for (const list of INDEX_LISTS) {
    const members = membership
      .filter((member) => member.indexes.includes(list.id))
      .map((member) => ({ symbol: member.symbol, name: member.name }));
    if (members.length === 0) {
      lists.push({ ...list, members: membersFromDataset(cachedRaw, list) });
    } else {
      lists.push({ ...list, members });
    }
    console.log(`${list.name}: ${lists[lists.length - 1]?.members.length ?? 0} constituents from last-known-good membership`);
  }
  if (process.argv.includes("--probe")) return;

  const symbols = uniqueMembershipSymbols(membership).map(marketSymbol);
  console.log(`Unique symbols: ${symbols.length}`);

  const nameByMarket = new Map<string, string>();
  const indexesByMarket = new Map<string, string[]>();
  for (const member of membership) {
    const key = marketSymbol(member.symbol);
    if (!nameByMarket.has(key)) nameByMarket.set(key, member.name);
    indexesByMarket.set(key, [...member.indexes]);
  }

  const scored = new Map<string, PublishedScoreRow>();
  const unavailableReasons = new Map<string, string>();
  let index = 0;
  for (const symbol of symbols) {
    index += 1;
    let stored: Awaited<ReturnType<typeof storedSnapshot>> = null;
    try {
      stored = await storedSnapshot(symbol);
    } catch {
      unavailableReasons.set(symbol, "provider-failure");
      console.log(`${index}/${symbols.length} ${symbol} unavailable, provider failure`);
      continue;
    }
    const price = stored?.price ?? null;
    if (!stored || price == null) {
      unavailableReasons.set(symbol, "missing-price");
      console.log(`${index}/${symbols.length} ${symbol} unavailable, no price`);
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
        methodologyVersion: "3",
      });
    } else {
      const missingFundamentals =
        stored.pe == null &&
        stored.revenueGrowth == null &&
        stored.netMargin == null &&
        stored.currentRatio == null &&
        stored.debtToEquity == null;
      unavailableReasons.set(symbol, missingFundamentals ? "missing-fundamentals" : "missing-score");
      console.log(`${index}/${symbols.length} ${symbol} unavailable, no valid score`);
    }
    if (index % 25 === 0) console.log(`${index}/${symbols.length} scored ${scored.size}`);
  }

  if (scored.size === 0) {
    console.log("No scored companies. The last published rankings were left unchanged.");
    return;
  }
  let previousSectors: ReturnType<typeof rankSectors> | null = null;
  try {
    const parsed = JSON.parse(cachedRaw ?? "") as { sectors?: ReturnType<typeof rankSectors> };
    previousSectors = Array.isArray(parsed.sectors) ? parsed.sectors : null;
  } catch {
    previousSectors = null;
  }
  const sectors = preservePublishedSectors(previousSectors, rankSectors([...scored.values()]));
  const assembled = assembleRankingPublication({
    publishedAt: new Date().toISOString(),
    members: membership.map((member) => ({ ...member, symbol: marketSymbol(member.symbol) })),
    scored: [...scored.values()],
    reasons: unavailableReasons,
  });
  const published = {
    publishedAt: assembled.publishedAt,
    sectors,
    lists: lists.map((list) => {
      const entries = list.members
        .flatMap((member) => {
          const row = scored.get(marketSymbol(member.symbol));
          return row ? [row] : [];
        })
        .sort((left, right) => right.score - left.score || left.symbol.localeCompare(right.symbol))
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
    membership: assembled.membership,
    unavailable: assembled.unavailable,
    universe: assembled.universe,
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
  const seen = new Set(existing.map((row) => `${row.symbol}|${row.asOf}|${row.methodologyVersion}`));
  const observations = [...existing];
  for (const row of published.universe) {
    const key = `${row.symbol}|${asOf}|3`;
    if (seen.has(key)) continue;
    observations.push({
      symbol: row.symbol,
      name: row.name,
      asOf,
      methodologyVersion: "3",
      industryGroup: row.industryGroup === "bank" || row.industryGroup === "insurance" || row.industryGroup === "reit" ? row.industryGroup : "general",
      score: row.score,
      value: row.value,
      growth: row.growth,
      quality: row.quality,
      health: row.health,
      momentum: row.momentum,
    });
  }
  writeFileSync(historyDestination, `${JSON.stringify({ observations }, null, 2)}\n`);
  console.log(`Score history stored in JSON. Membership retained ${assembled.membership.length} constituents.`);
  for (const row of assembled.unavailable) {
    console.log(`${row.symbol} remains in membership as unavailable (${row.reason}).`);
  }
  for (const list of published.lists) {
    console.log(`${list.name}: published ${list.entries.length}`);
  }
  console.log(`Published from stored Marketstack and SEC data at ${published.publishedAt}.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Ranking publish failed.");
  process.exit(1);
});
