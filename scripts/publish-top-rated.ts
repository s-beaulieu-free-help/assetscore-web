import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { INDEX_LISTS, loadIndexMembers } from "./index-constituents";
import { scoreSnapshot } from "../src/lib/score";
import { preservePublishedSectors, rankSectors } from "../src/lib/sectors";
import { trailingPriceToEarnings, type QuarterEps } from "../src/lib/trailing-pe";
import type { ScoreObservation } from "../src/lib/score-history";

const REFRESH_GAP_MS = 20 * 60 * 60 * 1000;

const BASE = "https://financialmodelingprep.com/stable";
const TOP_COUNT = 8;

type Quote = {
  symbol?: string;
  name?: string;
  price?: number;
  marketCap?: number;
  yearLow?: number;
  yearHigh?: number;
};
type Ratios = {
  priceToEarningsRatio?: number | null;
  netProfitMargin?: number | null;
  currentRatio?: number | null;
  debtToEquityRatio?: number | null;
};
type Growth = { growthRevenue?: number | null };
type Quarter = {
  date?: string;
  epsDiluted?: number | null;
  netIncome?: number | null;
  weightedAverageShsOutDil?: number | null;
  reportedCurrency?: string | null;
};
type Profile = { sector?: string; industry?: string };

const key = process.env.FMP_API_KEY;
let fmpCalls = 0;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fmp<T>(endpoint: string, params: Record<string, string> = {}): Promise<T> {
  const url = new URL(`${BASE}/${endpoint}`);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    let response: Response;
    try {
      fmpCalls += 1;
      response = await fetch(url, { headers: { apikey: key as string }, signal: controller.signal });
    } catch {
      clearTimeout(timer);
      if (attempt === 3) throw new Error(`${endpoint} could not be reached.`);
      await sleep(2000);
      continue;
    } finally {
      clearTimeout(timer);
    }
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get("retry-after"));
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 120_000) : 15_000;
      await sleep(wait);
      continue;
    }
    if (!response.ok) {
      throw new Error(`${endpoint} returned ${response.status}`);
    }
    return (await response.json()) as T;
  }
  throw new Error(`${endpoint} stayed rate limited.`);
}

function quarterRow(row: Quarter): QuarterEps[] {
  if (!row.date) return [];
  const diluted = finite(row.epsDiluted);
  const income = finite(row.netIncome);
  const shares = finite(row.weightedAverageShsOutDil);
  return [
    {
      date: row.date,
      epsDiluted: diluted ?? (income != null && shares != null && shares > 0 ? income / shares : null),
      currency: row.reportedCurrency ?? null,
    },
  ];
}

function finite(value: number | null | undefined) {
  return value != null && Number.isFinite(value) ? value : null;
}

function marketSymbol(symbol: string) {
  return symbol.replace(/\./g, "-");
}

async function optionalRows<T>(endpoint: string, params: Record<string, string>) {
  try {
    return await fmp<T[]>(endpoint, params);
  } catch (error) {
    if (error instanceof Error && /returned 402|returned 404/.test(error.message)) return [];
    throw error;
  }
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
  if (!key) throw new Error("FMP_API_KEY is not set.");
  let cachedRaw: string | null = null;
  try {
    cachedRaw = readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8");
  } catch {
    cachedRaw = null;
  }
  const lists = [];
  for (const list of INDEX_LISTS) {
    const loaded = await loadIndexMembers({ list, apiKey: key, cachedRaw });
    if (loaded.detail) console.log(`${list.name}: ${loaded.detail} Using the last-known-good cache.`);
    lists.push({ ...list, members: loaded.members });
    console.log(`${list.name}: ${loaded.members.length} constituents from ${loaded.source}`);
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
      methodologyVersion: "3";
    }
  >();
  let index = 0;
  for (const symbol of symbols) {
    index += 1;
    const quote = (await optionalRows<Quote>("quote", { symbol }))[0];
    await sleep(220);
    const price = finite(quote?.price);
    if (price == null) {
      console.log(`${index}/${symbols.length} ${symbol} skipped, no price`);
      continue;
    }
    const ratios = (await optionalRows<Ratios>("ratios", { symbol, limit: "1", period: "annual" }))[0];
    await sleep(220);
    const quarters = await optionalRows<Quarter>("income-statement", { symbol, limit: "4", period: "quarter" });
    await sleep(220);
    const pe = trailingPriceToEarnings(price, quarters.flatMap((row) => quarterRow(row)));
    const growth = (await optionalRows<Growth>("income-statement-growth", { symbol, limit: "1", period: "annual" }))[0];
    await sleep(220);
    const profile = (await optionalRows<Profile>("profile", { symbol }))[0];
    await sleep(220);
    const result = scoreSnapshot({
      price,
      pe,
      revenueGrowth: finite(growth?.growthRevenue),
      netMargin: finite(ratios?.netProfitMargin),
      currentRatio: finite(ratios?.currentRatio),
      debtToEquity: finite(ratios?.debtToEquityRatio),
      yearLow: finite(quote.yearLow),
      yearHigh: finite(quote.yearHigh),
      history: [],
      sector: profile?.sector ?? null,
      industry: profile?.industry ?? null,
      statementDate: null,
    });
    if (result.score != null && result.band) {
      const pillar = (label: string) => result.pillars.find((item) => item.label === label)?.score ?? null;
      scored.set(symbol, {
        symbol,
        name: nameByMarket.get(symbol) || quote.name || symbol,
        score: result.score,
        band: result.band,
        indexes: indexesByMarket.get(symbol) ?? [],
        price,
        marketCap: finite(quote.marketCap),
        pe,
        annualPe: finite(ratios?.priceToEarningsRatio),
        revenueGrowth: finite(growth?.growthRevenue),
        netMargin: finite(ratios?.netProfitMargin),
        currentRatio: finite(ratios?.currentRatio),
        debtToEquity: finite(ratios?.debtToEquityRatio),
        value: pillar("Value"),
        growth: pillar("Growth"),
        quality: pillar("Quality"),
        health: pillar("Financial Health"),
        momentum: pillar("Momentum"),
        sector: profile?.sector ?? null,
        industry: profile?.industry ?? null,
        industryGroup: result.industryGroup,
        methodologyVersion: "3",
      });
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
  const published = {
    publishedAt: new Date().toISOString(),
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
    universe: [...scored.values()],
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
  const today = observations.filter((row) => row.asOf === asOf && row.methodologyVersion === "3");
  await upsertSnapshots(today, asOf).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Snapshot upsert failed. The JSON files were still written.");
  });
  for (const list of published.lists) {
    console.log(`${list.name}: published ${list.entries.length}`);
  }
  console.log(`FMP calls this run: ${fmpCalls}. Published at ${published.publishedAt}.`);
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
    methodology_version: "3",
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
