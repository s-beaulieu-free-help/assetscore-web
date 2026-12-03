import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { historyStatus, latestPriceStatus, normalizationStatus, rangeStatus } from "../src/lib/coverage-status.ts";
import { scoreSnapshot, type ScoreInput } from "../src/lib/score.ts";
import { requireAdmin } from "./ingest-db.ts";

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

type Fact = { ticker: string; concept: string; value: number | null; validation_status: string; period_end: string; limitation: string | null };

function csvCell(value: string | number | null | undefined) {
  const text = value == null ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function csv(rows: Array<Array<string | number | null>>) {
  return rows.map((row) => row.map(csvCell).join(",")).join("\n") + "\n";
}

async function pages<T>(db: SupabaseClient, table: string, columns: string, build: (query: ReturnType<SupabaseClient["from"]>) => ReturnType<SupabaseClient["from"]>) {
  const rows: T[] = [];
  for (let from = 0; ; from += 1000) {
    const query = build(db.from(table).select(columns)).range(from, from + 999);
    const { data, error } = await query;
    if (error) throw new Error(`${table}: ${error.message}`);
    rows.push(...(data as T[]));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

function agreement(left: number | null, right: number | null, absolute: number, relative: number) {
  if (left == null && right == null) return "both-missing";
  if (left == null || right == null) return "one-missing";
  const gap = Math.abs(left - right);
  if (gap <= absolute || (right !== 0 && gap / Math.abs(right) <= relative)) return "match";
  return "differs";
}

function pillarGap(left: number | null, right: number | null) {
  if (left == null && right == null) return "both-missing";
  if (left == null || right == null) return "one-missing";
  return left === right ? "match" : String(left - right);
}

async function main() {
  const db = requireAdmin();
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
  const dataset = JSON.parse(readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8")) as { universe: Published[] };
  const latest = await pages<{ ticker: string; trading_date: string; close: number }>(db, "latest_prices", "ticker,trading_date,close", (query) => query);
  const decisions = await pages<{ ticker: string; action: string }>(db, "normalization_decisions", "ticker,action", (query) => query.eq("normalization_version", "1"));
  const facts = await pages<Fact>(db, "sec_statement_facts", "ticker,concept,value,validation_status,period_end,limitation", (query) => query.like("concept", "metric:%"));
  const latestByTicker = new Map(latest.map((row) => [row.ticker, row]));
  const actionsByTicker = new Map<string, string[]>();
  for (const row of decisions) {
    const list = actionsByTicker.get(row.ticker) ?? [];
    list.push(row.action);
    actionsByTicker.set(row.ticker, list);
  }
  const factsByTicker = new Map<string, Fact[]>();
  for (const row of facts) {
    const list = factsByTicker.get(row.ticker) ?? [];
    list.push(row);
    factsByTicker.set(row.ticker, list);
  }
  const coverage: Array<Array<string | number | null>> = [[
    "ticker", "latest_status", "latest_date", "history_status", "history_bars", "normalization_status", "range_status",
    "annual_revenue", "quarterly_revenue", "revenue_growth", "net_income", "net_margin", "current_ratio", "debt_to_equity", "shares_outstanding", "missing_metrics",
  ]];
  const scores: Array<Array<string | number | null>> = [[
    "ticker", "published_score", "shadow_score", "headline", "price", "revenue_growth", "net_margin", "current_ratio", "debt_to_equity", "pe",
    "value", "growth", "quality", "health", "momentum", "missing_pillars",
  ]];
  for (const company of dataset.universe) {
    const symbol = company.symbol.toUpperCase();
    const bars = await pages<{ trading_date: string; high: number | null; low: number | null; close: number }>(
      db,
      "normalized_price_bars",
      "trading_date,high,low,close",
      (query) => query.eq("ticker", symbol).eq("normalization_version", "1").order("trading_date"),
    );
    const quote = latestByTicker.get(symbol);
    const dates = bars.map((bar) => bar.trading_date);
    const last = bars.at(-1);
    const cutoff = last ? new Date(Date.parse(`${last.trading_date}T00:00:00Z`) - 365 * 86_400_000).toISOString().slice(0, 10) : "";
    const window = bars.filter((bar) => bar.trading_date >= cutoff);
    const highs = window.map((bar) => bar.high).filter((value): value is number => value != null);
    const lows = window.map((bar) => bar.low).filter((value): value is number => value != null);
    const high = highs.length ? Math.max(...highs) : null;
    const low = lows.length ? Math.min(...lows) : null;
    const companyFacts = factsByTicker.get(symbol) ?? [];
    const metric = (name: string) => companyFacts.filter((row) => row.concept === `metric:${name}` && row.validation_status === "valid" && row.value != null).sort((left, right) => right.period_end.localeCompare(left.period_end))[0] ?? null;
    const present = (name: string) => metric(name) ? "SAFE" : "UNSUPPORTED";
    const missing = ["annual_revenue", "quarterly_revenue", "revenue_growth", "net_income", "net_margin", "operating_income", "current_ratio", "debt_to_equity", "shareholders_equity", "shares_outstanding", "ttm_diluted_eps"].filter((name) => !metric(name));
    coverage.push([
      symbol,
      latestPriceStatus(quote?.trading_date ?? null, today),
      quote?.trading_date ?? "",
      historyStatus(dates),
      dates.length,
      normalizationStatus(actionsByTicker.get(symbol) ?? [], dates.length > 0),
      rangeStatus(high, low),
      present("annual_revenue"),
      present("quarterly_revenue"),
      present("revenue_growth"),
      present("net_income"),
      present("net_margin"),
      present("current_ratio"),
      present("debt_to_equity"),
      present("shares_outstanding"),
      missing.join("|"),
    ]);
    const price = last?.close ?? null;
    const eps = metric("ttm_diluted_eps")?.value ?? null;
    const input: ScoreInput = {
      price: price ?? Number.NaN,
      pe: price != null && eps != null && eps > 0 ? price / eps : null,
      revenueGrowth: metric("revenue_growth")?.value ?? null,
      netMargin: metric("net_margin")?.value ?? null,
      currentRatio: metric("current_ratio")?.value ?? null,
      debtToEquity: metric("debt_to_equity")?.value ?? null,
      yearLow: high != null && low != null && high > low ? low : null,
      yearHigh: high != null && low != null && high > low ? high : null,
      history: bars.map((bar) => ({ date: bar.trading_date, price: bar.close })),
      sector: company.sector,
      industry: company.industry,
      revenue: metric("annual_revenue")?.value ?? null,
      operatingIncome: metric("operating_income")?.value ?? null,
      eps,
      shareholdersEquity: metric("shareholders_equity")?.value ?? null,
    };
    const scored = price == null ? null : scoreSnapshot(input);
    const shadowPillar = (label: string) => scored?.pillars.find((pillar) => pillar.label === label)?.score ?? null;
    const missingPillars = scored ? scored.pillars.filter((pillar) => pillar.score == null).map((pillar) => pillar.label).join("|") : "all";
    scores.push([
      symbol,
      company.score,
      scored?.score ?? null,
      scored?.score == null || company.score == null ? "one-missing" : scored.score === company.score ? "match" : "differs",
      agreement(price, company.price, 0.05, 0.005),
      agreement(input.revenueGrowth, company.revenueGrowth, 0.005, 0.015),
      agreement(input.netMargin, company.netMargin, 0.005, 0.015),
      agreement(input.currentRatio, company.currentRatio, 0.005, 0.015),
      agreement(input.debtToEquity, company.debtToEquity, 0.005, 0.015),
      agreement(input.pe, company.pe, 0.05, 0.015),
      pillarGap(shadowPillar("Value"), company.value),
      pillarGap(shadowPillar("Growth"), company.growth),
      pillarGap(shadowPillar("Quality"), company.quality),
      pillarGap(shadowPillar("Financial Health"), company.health),
      pillarGap(shadowPillar("Momentum"), company.momentum),
      missingPillars,
    ]);
  }
  const directory = path.join(process.cwd(), "shadow", "marketstack", "reports");
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "validated-coverage.csv"), csv(coverage));
  writeFileSync(path.join(directory, "shadow-scores.csv"), csv(scores));
  console.log(`wrote coverage and shadow scores for ${dataset.universe.length} companies from Supabase`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "report failed");
  process.exitCode = 1;
});
