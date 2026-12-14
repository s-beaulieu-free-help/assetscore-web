import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { secJson } from "../shadow/sec/client.ts";
import { annualSeriesInOneCurrency, conceptFacts, discreteQuarters, extractFacts, type SecFact } from "../shadow/sec/facts.ts";
import { calculateMetrics } from "../shadow/sec/metrics.ts";
import { industryGroupFor } from "../src/lib/score.ts";
import { finishRun, requireAdmin, startRun } from "./ingest-db.ts";

const CONCEPTS = [
  "Revenues", "SalesRevenueNet", "RevenueFromContractWithCustomerExcludingAssessedTax", "RevenueFromContractWithCustomerIncludingAssessedTax", "Revenue",
  "RealEstateRevenueNet", "InterestIncomeExpenseNet", "NoninterestIncome", "NetIncomeLoss", "ProfitLoss", "OperatingIncomeLoss", "OperatingProfitLoss",
  "Assets", "AssetsCurrent", "CurrentAssets", "Liabilities", "LiabilitiesCurrent", "CurrentLiabilities",
  "StockholdersEquity", "Equity", "LongTermDebt", "LongTermDebtNoncurrent", "DebtCurrent", "LongTermDebtCurrent", "ShortTermBorrowings",
  "CashAndCashEquivalentsAtCarryingValue", "NetCashProvidedByUsedInOperatingActivities", "CommonStockSharesOutstanding", "EntityCommonStockSharesOutstanding",
  "EarningsPerShareDiluted",
];

const CHECKPOINT = path.join(process.cwd(), "shadow", "sec", "cache", "ingest-sec.json");

type Published = { symbol: string; sector?: string | null; industry?: string | null };

function checkpoint() {
  if (!existsSync(CHECKPOINT)) return new Set<string>();
  const parsed = JSON.parse(readFileSync(CHECKPOINT, "utf8")) as { done?: string[] };
  return new Set(parsed.done ?? []);
}

function factRow(ticker: string, fact: SecFact, method: string, retrievedAt: string) {
  return {
    ticker,
    concept: fact.concept,
    period_end: fact.end,
    value: fact.value,
    unit: fact.unit,
    form: fact.form,
    accession: fact.accession,
    filed: fact.filed || null,
    method,
    retrieved_at: retrievedAt,
    validation_status: "valid",
    limitation: null,
  };
}

function limitArg() {
  const flag = process.argv.find((item) => item.startsWith("--limit="));
  if (!flag) return null;
  const value = Number(flag.slice("--limit=".length));
  return Number.isInteger(value) && value > 0 ? value : null;
}

async function main() {
  const refresh = process.argv.includes("--refresh");
  const limit = limitArg();
  const db = requireAdmin();
  const { error: ready } = await db.from("sec_statement_facts").select("ticker").limit(1);
  if (ready) throw new Error(`sec_statement_facts: ${ready.message}. Apply the validated-data migration before ingesting.`);
  const runId = await startRun(db, "sec", "backfill");
  const dataset = JSON.parse(readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8")) as { universe: Published[] };
  const companies = limit ? dataset.universe.slice(0, limit) : dataset.universe;
  const tickers = await secJson<Record<string, { cik_str: number; ticker: string }>>("https://www.sec.gov/files/company_tickers.json", "company_tickers.json");
  const cikByTicker = new Map<string, string>();
  for (const row of Object.values(tickers.data)) cikByTicker.set(row.ticker.toUpperCase(), String(row.cik_str).padStart(10, "0"));
  const done = refresh ? new Set<string>() : checkpoint();
  let written = 0;
  let requests = tickers.fromCache ? 0 : 1;
  const failures: string[] = [];
  try {
    for (const company of companies) {
      const symbol = company.symbol.toUpperCase();
      if (done.has(symbol)) continue;
      const cik = cikByTicker.get(symbol);
      if (!cik) {
        failures.push(`${symbol}: no CIK`);
        done.add(symbol);
        writeFileSync(CHECKPOINT, JSON.stringify({ done: [...done] }));
        continue;
      }
      try {
        const factsFile = await secJson<{ facts?: unknown }>(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, path.join("companyfacts", `${cik}.json`));
        if (!factsFile.fromCache) requests += 1;
        const extracted = extractFacts(factsFile.data, symbol);
        if (!extracted.length) {
          failures.push(`${symbol}: company facts were empty`);
          continue;
        }
        const retrievedAt = new Date().toISOString();
        const rows = new Map<string, ReturnType<typeof factRow>>();
        for (const name of CONCEPTS) {
          const found = conceptFacts(extracted, [name]);
          if (!found) continue;
          for (const period of annualSeriesInOneCurrency(found.facts)) {
            const row = factRow(symbol, period.latest, "annual_fact", retrievedAt);
            rows.set(`${row.concept}|${row.period_end}|${row.method}`, row);
          }
          for (const quarter of discreteQuarters(found.facts)) {
            const row = factRow(symbol, quarter.fact, quarter.method, retrievedAt);
            rows.set(`${row.concept}|${row.period_end}|${row.method}`, row);
          }
        }
        const metrics = calculateMetrics(extracted, industryGroupFor(company.sector, company.industry));
        for (const metric of metrics) {
          if (!metric.end) continue;
          const key = `metric:${metric.metric}|${metric.end}|${metric.method}`;
          rows.set(key, {
            ticker: symbol,
            concept: `metric:${metric.metric}`,
            period_end: metric.end,
            value: metric.accepted,
            unit: metric.unit,
            form: metric.form,
            accession: metric.accession,
            filed: metric.filed || null,
            method: metric.method,
            retrieved_at: retrievedAt,
            validation_status: metric.reliable && metric.accepted != null ? "valid" : "unsupported",
            limitation: metric.reason || null,
          });
        }
        const payload = [...rows.values()].filter((row) => row.validation_status === "unsupported" || (row.value != null && Number.isFinite(row.value)));
        for (let index = 0; index < payload.length; index += 400) {
          const slice = payload.slice(index, index + 400);
          const { error } = await db.from("sec_statement_facts").upsert(slice, { onConflict: "ticker,concept,period_end,method" });
          if (error) throw new Error(error.message);
        }
        written += 1;
        done.add(symbol);
        writeFileSync(CHECKPOINT, JSON.stringify({ done: [...done] }));
        if (written % 25 === 0) console.log(`stored ${written} company fact sets`);
      } catch (error) {
        failures.push(`${symbol}: ${error instanceof Error ? error.message : "failed"}`);
      }
    }
    const expected = companies.length;
    await finishRun(db, runId, failures.length ? "completed-with-gaps" : "completed", expected, written, requests, failures.slice(0, 40).join(" | "));
    console.log(`sec backfill: wrote ${written} of ${expected}, requests ${requests}, gaps ${failures.length}`);
    if (expected > 0 && written / expected < 0.85) process.exitCode = 1;
    if (failures.length > Math.max(5, Math.floor(expected * 0.15))) process.exitCode = 1;
  } catch (error) {
    await finishRun(db, runId, "failed", companies.length, written, requests, error instanceof Error ? error.message : "failed");
    throw error;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "ingestion failed");
  process.exitCode = 1;
});
