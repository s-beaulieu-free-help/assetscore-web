import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { scoreSnapshot, type ScoreInput } from "../src/lib/score.ts";
import { requireAdmin } from "./ingest-db.ts";

const AS_OF = "2026-12-02";
const PUBLISHED_AT = "2026-12-03T08:49:04.673Z";

type Published = {
  symbol: string;
  name: string;
  score: number | null;
  price: number | null;
  pe: number | null;
  revenueGrowth: number | null;
  netMargin: number | null;
  currentRatio: number | null;
  debtToEquity: number | null;
  value: number | null;
  growth: number | null;
  quality: number | null;
  health: number | null;
  momentum: number | null;
  sector?: string | null;
  industry?: string | null;
};

type Fact = {
  ticker: string;
  concept: string;
  value: number | null;
  validation_status: string;
  period_end: string;
  filed: string | null;
};

type Bar = { trading_date: string; high: number | null; low: number | null; close: number };

function csvCell(value: string | number | null | undefined) {
  const text = value == null ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function numbersAgree(left: number | null, right: number | null) {
  if (left == null || right == null) return left == null && right == null ? "both-missing" : "one-missing";
  const gap = Math.abs(left - right);
  if (gap <= 0.005 || (right !== 0 && gap / Math.abs(right) <= 0.015)) return "match";
  return "differs";
}

function pricesAgree(left: number | null, right: number | null) {
  if (left == null || right == null) return "one-missing";
  const gap = Math.abs(left - right);
  if (gap <= 0.05 || (right !== 0 && gap / Math.abs(right) <= 0.005)) return "match";
  return "differs";
}

function pillarLabel(left: number | null, right: number | null) {
  if (left == null && right == null) return "both-missing";
  if (left == null || right == null) return "one-missing";
  return left === right ? "match" : "differs";
}

async function pages<T>(db: SupabaseClient, table: string, columns: string, build: (query: ReturnType<SupabaseClient["from"]>) => ReturnType<SupabaseClient["from"]>) {
  const rows: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(db.from(table).select(columns)).range(from, from + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    rows.push(...(data as T[]));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

async function main() {
  const db = requireAdmin();
  const published = JSON.parse(readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8")) as { publishedAt: string; universe: Published[] };
  if (published.publishedAt !== PUBLISHED_AT) throw new Error(`Published timestamp is ${published.publishedAt}, not the expected snapshot.`);
  const exceptions = new Set(
    readFileSync(path.join(process.cwd(), "shadow", "marketstack", "reports", "exception-companies.csv"), "utf8")
      .trim()
      .split(/\r?\n/)
      .slice(1)
      .map((line) => line.split(",")[0]),
  );
  const facts = await pages<Fact>(db, "sec_statement_facts", "ticker,concept,value,validation_status,period_end,filed", (query) => query.like("concept", "metric:%"));
  const byTicker = new Map<string, Fact[]>();
  for (const fact of facts) {
    if (fact.filed && fact.filed > AS_OF) continue;
    const list = byTicker.get(fact.ticker) ?? [];
    list.push(fact);
    byTicker.set(fact.ticker, list);
  }
  const testRaw = await db.from("raw_price_bars").select("ticker", { head: true, count: "exact" }).eq("ticker", "ZZTEST");
  const testNormalized = await db.from("normalized_price_bars").select("ticker", { head: true, count: "exact" }).eq("ticker", "ZZTEST");
  const rows: Array<Array<string | number | null>> = [[
    "ticker", "price_date", "price_agreement", "growth_input", "margin_input", "current_input", "debt_input", "pe_input",
    "value_replay", "growth_replay", "quality_replay", "health_replay",
    "value", "growth", "quality", "health", "momentum", "headline",
    "categories", "reason",
  ]];
  const counts = { headlineMatch: 0, inconclusive: 0, categories: {} as Record<string, number>, replay: { value: 0, growth: 0, quality: 0, health: 0 }, pillars: { value: 0, growth: 0, quality: 0, health: 0, momentum: 0 }, inputs: { price: 0, growth: 0, margin: 0, current: 0, debt: 0, pe: 0 } };
  for (const company of published.universe) {
    const symbol = company.symbol.toUpperCase();
    const replay = scoreSnapshot({
      price: company.price ?? Number.NaN,
      pe: company.pe,
      revenueGrowth: company.revenueGrowth,
      netMargin: company.netMargin,
      currentRatio: company.currentRatio,
      debtToEquity: company.debtToEquity,
      yearLow: null,
      yearHigh: null,
      history: [],
      sector: company.sector,
      industry: company.industry,
    });
    const replayPillar = (label: string) => replay.pillars.find((pillar) => pillar.label === label)?.score ?? null;
    const valueReplay = pillarLabel(replayPillar("Value"), company.value);
    const growthReplay = pillarLabel(replayPillar("Growth"), company.growth);
    const qualityReplay = pillarLabel(replayPillar("Quality"), company.quality);
    const healthReplay = pillarLabel(replayPillar("Financial Health"), company.health);
    if (valueReplay === "match") counts.replay.value += 1;
    if (growthReplay === "match") counts.replay.growth += 1;
    if (qualityReplay === "match") counts.replay.quality += 1;
    if (healthReplay === "match") counts.replay.health += 1;
    const bars = await pages<Bar>(db, "normalized_price_bars", "trading_date,high,low,close", (query) => query.eq("ticker", symbol).eq("normalization_version", "1").gte("trading_date", "2025-12-02").lte("trading_date", AS_OF).order("trading_date"));
    const last = bars.at(-1);
    const companyFacts = byTicker.get(symbol) ?? [];
    const metric = (name: string) => companyFacts.filter((fact) => fact.concept === `metric:${name}` && fact.validation_status === "valid" && fact.value != null).sort((left, right) => right.period_end.localeCompare(left.period_end))[0]?.value ?? null;
    const price = last?.close ?? null;
    const eps = metric("ttm_diluted_eps");
    const highs = bars.map((bar) => bar.high).filter((value): value is number => value != null);
    const lows = bars.map((bar) => bar.low).filter((value): value is number => value != null);
    const high = highs.length ? Math.max(...highs) : null;
    const low = lows.length ? Math.min(...lows) : null;
    const aligned = price == null ? null : scoreSnapshot({
      price,
      pe: eps != null && eps > 0 ? price / eps : null,
      revenueGrowth: metric("revenue_growth"),
      netMargin: metric("net_margin"),
      currentRatio: metric("current_ratio"),
      debtToEquity: metric("debt_to_equity"),
      yearLow: high != null && low != null && high > low ? low : null,
      yearHigh: high != null && low != null && high > low ? high : null,
      history: bars.map((bar) => ({ date: bar.trading_date, price: bar.close })),
      sector: company.sector,
      industry: company.industry,
      revenue: metric("annual_revenue"),
      operatingIncome: metric("operating_income"),
      eps,
      shareholdersEquity: metric("shareholders_equity"),
    } satisfies ScoreInput);
    const alignedPillar = (label: string) => aligned?.pillars.find((pillar) => pillar.label === label)?.score ?? null;
    const agreements = {
      price: pricesAgree(price, company.price),
      growth: numbersAgree(metric("revenue_growth"), company.revenueGrowth),
      margin: numbersAgree(metric("net_margin"), company.netMargin),
      current: numbersAgree(metric("current_ratio"), company.currentRatio),
      debt: numbersAgree(metric("debt_to_equity"), company.debtToEquity),
      pe: numbersAgree(eps != null && eps > 0 && price != null ? price / eps : null, company.pe),
      value: pillarLabel(alignedPillar("Value"), company.value),
      growthPillar: pillarLabel(alignedPillar("Growth"), company.growth),
      quality: pillarLabel(alignedPillar("Quality"), company.quality),
      health: pillarLabel(alignedPillar("Financial Health"), company.health),
      momentum: pillarLabel(alignedPillar("Momentum"), company.momentum),
      headline: aligned?.score == null || company.score == null ? "one-missing" : aligned.score === company.score ? "match" : "differs",
    };
    if (agreements.price === "match") counts.inputs.price += 1;
    if (agreements.growth === "match") counts.inputs.growth += 1;
    if (agreements.margin === "match") counts.inputs.margin += 1;
    if (agreements.current === "match") counts.inputs.current += 1;
    if (agreements.debt === "match") counts.inputs.debt += 1;
    if (agreements.pe === "match") counts.inputs.pe += 1;
    if (agreements.value === "match") counts.pillars.value += 1;
    if (agreements.growthPillar === "match") counts.pillars.growth += 1;
    if (agreements.quality === "match") counts.pillars.quality += 1;
    if (agreements.health === "match") counts.pillars.health += 1;
    if (agreements.momentum === "match") counts.pillars.momentum += 1;
    if (agreements.headline === "match") counts.headlineMatch += 1;
    const categories: string[] = [];
    if (!last || last.trading_date !== AS_OF) categories.push("A");
    if ([agreements.growth, agreements.margin, agreements.current, agreements.debt].includes("differs")) categories.push("B");
    if (agreements.price === "match" && agreements.momentum === "differs") categories.push(exceptions.has(symbol) ? "D" : "C");
    if ([agreements.growth, agreements.margin, agreements.current, agreements.debt, agreements.price].includes("one-missing") || aligned == null) categories.push("E");
    if (growthReplay === "differs" || (healthReplay === "differs" && company.debtToEquity != null && company.debtToEquity >= 0 && company.currentRatio != null)) categories.push("F");
    if (valueReplay === "differs" || (healthReplay === "differs" && !categories.includes("F"))) categories.push("inconclusive");
    if (categories.includes("inconclusive")) counts.inconclusive += 1;
    for (const category of new Set(categories.filter((item) => item !== "inconclusive"))) counts.categories[category] = (counts.categories[category] ?? 0) + 1;
    const reason = [
      last ? `price bar ${last.trading_date}` : "no price on or before the published session",
      agreements.price !== "match" ? `price ${agreements.price}` : null,
      agreements.debt === "differs" ? "debt ratio differs" : agreements.debt === "one-missing" ? "debt ratio missing" : null,
      agreements.current === "differs" ? "current ratio differs" : agreements.current === "one-missing" ? "current ratio missing" : null,
      agreements.momentum === "differs" ? "momentum differs; the published 52-week range was not stored" : null,
      growthReplay === "differs" ? "growth formula replay differs" : null,
    ].filter(Boolean).join("; ");
    rows.push([
      symbol, last?.trading_date ?? "", agreements.price, agreements.growth, agreements.margin, agreements.current, agreements.debt, agreements.pe,
      valueReplay, growthReplay, qualityReplay, healthReplay,
      agreements.value, agreements.growthPillar, agreements.quality, agreements.health, agreements.momentum, agreements.headline,
      categories.join("|"), reason,
    ]);
  }
  const directory = path.join(process.cwd(), "shadow", "marketstack", "reports");
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "date-aligned-scores.csv"), rows.map((row) => row.map(csvCell).join(",")).join("\n") + "\n");
  writeFileSync(path.join(directory, "date-aligned-summary.json"), JSON.stringify({
    publishedAt: published.publishedAt,
    alignedSession: AS_OF,
    companies: published.universe.length,
    headlineMatch: counts.headlineMatch,
    replayMatches: counts.replay,
    inputMatches: counts.inputs,
    pillarMatches: counts.pillars,
    companiesByCategory: counts.categories,
    inconclusiveStoredInputs: counts.inconclusive,
    zztestRawBars: testRaw.count,
    zztestNormalizedBars: testNormalized.count,
    missingFromPublishedFile: ["per-company price date", "52-week high", "52-week low", "statement period", "filing date", "shares outstanding date", "operating income", "shareholders equity"],
  }, null, 2));
  console.log(`date-aligned comparison wrote ${published.universe.length} companies`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "comparison failed");
  process.exitCode = 1;
});
