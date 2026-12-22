import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { secJson } from "../shadow/sec/client.ts";
import { annualSeriesInOneCurrency, conceptFacts, discreteQuarters, extractFacts, type SecFact } from "../shadow/sec/facts.ts";
import { calculateMetrics } from "../shadow/sec/metrics.ts";
import { industryGroupFor } from "../src/lib/score.ts";
import { finishRun, loadLocalEnv, requireAdmin, startRun } from "./ingest-db.ts";
import { resolveSupabaseProjectUrl } from "../src/lib/supabase/project-url.ts";
import { PRODUCTION_PROJECT_REF } from "../src/lib/sec-ticker-production.ts";
import {
  addSecIngestCounts,
  classifyInvalidFiledCandidates,
  classifySecIngestBatch,
  collapseDuplicateSubmittedKeys,
  emptySecIngestCounts,
  formatPostgrestError,
  formatSecIngestRunSummary,
  partitionInvalidFiledCandidates,
  representationComplete,
  SEC_FACT_ACCOUNTING_COLUMNS,
  secFactKey,
  type SecIngestRow,
} from "../src/lib/sec-ingest-accounting.ts";

const CONCEPTS = [
  "Revenues", "SalesRevenueNet", "RevenueFromContractWithCustomerExcludingAssessedTax", "RevenueFromContractWithCustomerIncludingAssessedTax", "Revenue",
  "RealEstateRevenueNet", "InterestIncomeExpenseNet", "NoninterestIncome", "NetIncomeLoss", "ProfitLoss", "OperatingIncomeLoss", "OperatingProfitLoss",
  "RevenuesNetOfInterestExpense", "RegulatedAndUnregulatedOperatingRevenue", "OperatingLeasesIncomeStatementLeaseRevenue", "OperatingLeaseLeaseIncome",
  "Assets", "AssetsCurrent", "CurrentAssets", "Liabilities", "LiabilitiesCurrent", "CurrentLiabilities",
  "StockholdersEquity", "Equity", "LongTermDebt", "LongTermDebtNoncurrent", "DebtCurrent", "LongTermDebtCurrent", "ShortTermBorrowings",
  "CashAndCashEquivalentsAtCarryingValue", "Cash", "NetCashProvidedByUsedInOperatingActivities", "CommonStockSharesOutstanding", "EntityCommonStockSharesOutstanding",
  "EarningsPerShareDiluted", "WeightedAverageNumberOfDilutedSharesOutstanding", "InventoryNet", "InterestExpense",
  "GainLossOnExtinguishmentOfDebt", "GainsLossesOnExtinguishmentOfDebt", "GainsLossesOnRestructuringOfDebt", "GainLossOnRestructuringOfDebt", "RestrictedCashAndCashEquivalentsAtCarryingValue",
];

const CHECKPOINT = path.join(process.cwd(), "shadow", "sec", "cache", "ingest-sec.json");

type Published = { symbol: string; sector?: string | null; industry?: string | null };

function checkpoint() {
  if (!existsSync(CHECKPOINT)) return new Set<string>();
  const parsed = JSON.parse(readFileSync(CHECKPOINT, "utf8")) as { done?: string[] };
  return new Set(parsed.done ?? []);
}

async function fetchTickerFacts(db: ReturnType<typeof requireAdmin>, ticker: string): Promise<SecIngestRow[]> {
  const rows: SecIngestRow[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db
      .from("sec_statement_facts")
      .select(SEC_FACT_ACCOUNTING_COLUMNS)
      .eq("ticker", ticker)
      .range(from, from + 999);
    if (error) throw new Error(error.message);
    const batch = (data ?? []) as SecIngestRow[];
    rows.push(...batch);
    if (batch.length < 1000) break;
  }
  return rows;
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

async function main() {
  const refresh = process.argv.includes("--refresh");
  loadLocalEnv();
  const projectUrl = resolveSupabaseProjectUrl(process.env).url;
  if (projectUrl.includes(PRODUCTION_PROJECT_REF)) {
    throw new Error("service-role curated ingestion is rejected for production");
  }
  const db = requireAdmin();
  const { error: ready } = await db.from("sec_statement_facts").select("ticker").limit(1);
  if (ready) throw new Error(`sec_statement_facts: ${ready.message}. Apply the validated-data migration before ingesting.`);
  const runId = await startRun(db, "sec", "backfill");
  const dataset = JSON.parse(readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8")) as { universe: Published[] };
  const tickers = await secJson<Record<string, { cik_str: number; ticker: string }>>("https://www.sec.gov/files/company_tickers.json", "company_tickers.json");
  const cikByTicker = new Map<string, string>();
  for (const row of Object.values(tickers.data)) cikByTicker.set(row.ticker.toUpperCase(), String(row.cik_str).padStart(10, "0"));
  const done = refresh ? new Set<string>() : checkpoint();
  let symbolsProcessed = 0;
  let requests = tickers.fromCache ? 0 : 1;
  const failures: string[] = [];
  const accounting = emptySecIngestCounts();
  try {
    for (const company of dataset.universe) {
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
        const { data: actionRows } = await db.from("corporate_actions").select("action_date,factor").eq("ticker", symbol);
        const splits = (actionRows ?? [])
          .filter((row) => row.factor != null && Number(row.factor) > 0)
          .map((row) => ({ date: String(row.action_date).slice(0, 10), factor: Number(row.factor) }));
        const metrics = calculateMetrics(extracted, industryGroupFor(company.sector, company.industry), splits);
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
        const collapsed = collapseDuplicateSubmittedKeys(
          [...rows.values()].filter((row) => row.validation_status === "unsupported" || (row.value != null && Number.isFinite(row.value))),
        );
        const { sendable: payload, invalidFiled } = partitionInvalidFiledCandidates(collapsed);
        addSecIngestCounts(accounting, classifyInvalidFiledCandidates(invalidFiled).counts);
        const existing = await fetchTickerFacts(db, symbol);
        const existingByKey = new Map(existing.map((row) => [secFactKey(row), row]));
        for (let index = 0; index < payload.length; index += 400) {
          const slice = payload.slice(index, index + 400);
          const snapshot = [...existingByKey.values()];
          const { data, error } = await db
            .from("sec_statement_facts")
            .upsert(slice, { onConflict: "ticker,concept,period_end,method" })
            .select(SEC_FACT_ACCOUNTING_COLUMNS);
          if (error) {
            addSecIngestCounts(accounting, classifySecIngestBatch({
              submitted: slice,
              existing: snapshot,
              returned: null,
              databaseError: true,
            }).counts);
            throw new Error(formatPostgrestError(error));
          }
          const returned = (data ?? []) as SecIngestRow[];
          const classified = classifySecIngestBatch({
            submitted: slice,
            existing: snapshot,
            returned,
          });
          addSecIngestCounts(accounting, classified.counts);
          if (!representationComplete(slice, returned)) {
            throw new Error(`sec_statement_facts upsert representation incomplete for ${symbol}`);
          }
          for (const row of returned) existingByKey.set(secFactKey(row), row);
        }
        symbolsProcessed += 1;
        done.add(symbol);
        writeFileSync(CHECKPOINT, JSON.stringify({ done: [...done] }));
        if (symbolsProcessed % 25 === 0) console.log(`processed ${symbolsProcessed} company fact sets`);
      } catch (error) {
        failures.push(`${symbol}: ${error instanceof Error ? error.message : "failed"}`);
      }
    }
    const accountingDetail = formatSecIngestRunSummary({
      symbolsProcessed,
      symbolsSeen: dataset.universe.length,
      counts: accounting,
    });
    const detail = [accountingDetail, failures.slice(0, 40).join(" | ")].filter(Boolean).join(" | ");
    // symbols_written remains the historical company-processed counter used by freshness.
    await finishRun(db, runId, failures.length ? "completed-with-gaps" : "completed", dataset.universe.length, symbolsProcessed, requests, detail);
    console.log(`sec backfill: processed ${symbolsProcessed} of ${dataset.universe.length} companies, requests ${requests}, gaps ${failures.length}`);
    console.log(`sec accounting: ${accountingDetail}`);
  } catch (error) {
    await finishRun(
      db,
      runId,
      "failed",
      dataset.universe.length,
      symbolsProcessed,
      requests,
      `${formatSecIngestRunSummary({ symbolsProcessed, symbolsSeen: dataset.universe.length, counts: accounting })} | ${error instanceof Error ? error.message : "failed"}`,
    );
    throw error;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "ingestion failed");
  process.exitCode = 1;
});
