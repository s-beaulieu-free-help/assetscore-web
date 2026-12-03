import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { requireAdmin } from "./ingest-db.ts";

type Stored = {
  ticker: string;
  concept: string;
  period_end: string;
  value: number | null;
  unit: string | null;
  method: string;
  validation_status: string;
  limitation: string | null;
  accession: string | null;
  filed: string | null;
};

type RawFact = { end?: string; accn?: string; filed?: string; val?: number; form?: string; start?: string };
type CompanyFacts = { facts?: Record<string, Record<string, { units?: Record<string, RawFact[]> }>> };

function cell(value: string | number | null | undefined) {
  const text = value == null ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function matches(tree: CompanyFacts, concept: string, periodEnd: string) {
  const hits: Array<{ accession: string; filed: string }> = [];
  for (const taxonomy of ["us-gaap", "ifrs-full", "dei"]) {
    const units = tree.facts?.[taxonomy]?.[concept]?.units ?? {};
    for (const rows of Object.values(units)) {
      for (const row of rows) {
        if (row.end === periodEnd && row.accn && row.filed) hits.push({ accession: row.accn, filed: row.filed });
      }
    }
  }
  return hits;
}

async function main() {
  const db = requireAdmin();
  const stored: Stored[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db
      .from("sec_statement_facts")
      .select("ticker,concept,period_end,value,unit,method,validation_status,limitation,accession,filed")
      .or("accession.is.null,filed.is.null")
      .range(from, from + 999);
    if (error) throw new Error(error.message);
    stored.push(...((data ?? []) as Stored[]));
    if (!data || data.length < 1000) break;
  }
  const tickers = JSON.parse(readFileSync("shadow/sec/cache/company_tickers.json", "utf8")) as Record<string, { cik_str: number; ticker: string }>;
  const cikByTicker = new Map<string, string>();
  for (const row of Object.values(tickers)) cikByTicker.set(row.ticker.toUpperCase(), String(row.cik_str).padStart(10, "0"));
  const lines = [[
    "ticker", "cik", "concept", "period_end", "value", "unit", "method", "validation_status", "limitation",
    "stored_accession", "stored_filed", "recovery_status", "recovered_accession", "recovered_filed", "evidence",
  ]];
  let recovered = 0;
  for (const row of stored.sort((left, right) => left.ticker.localeCompare(right.ticker))) {
    const cik = cikByTicker.get(row.ticker) ?? "";
    let evidence = "No company-facts cache was available, so no accession was assigned.";
    const file = cik ? path.join("shadow", "sec", "cache", "companyfacts", `${cik}.json`) : "";
    try {
      const tree = JSON.parse(readFileSync(file, "utf8")) as CompanyFacts;
      const direct = matches(tree, row.concept, row.period_end);
      const income = [...matches(tree, "NetIncomeLoss", row.period_end), ...matches(tree, "ProfitLoss", row.period_end)];
      const accessions = new Set(income.map((item) => item.accession));
      evidence = direct.length
        ? `Company facts contain ${direct.length} ${direct.length === 1 ? "row" : "rows"} for this exact concept and period. They were not copied because this stored row has a null value.`
        : `This stored row is a calculated metric with a null value. Company facts have ${income.length} net-income ${income.length === 1 ? "row" : "rows"} for ${row.period_end} across ${accessions.size} ${accessions.size === 1 ? "accession" : "accessions"}. Those accessions belong to a different concept and were not copied.`;
    } catch {
      evidence = `Company facts for CIK ${cik || "unknown"} were not in the local cache. No accession was assigned.`;
    }
    lines.push([
      row.ticker, cik, row.concept, row.period_end, row.value, row.unit, row.method, row.validation_status, row.limitation,
      row.accession, row.filed, "missing-provenance", "", "", evidence,
    ]);
  }
  writeFileSync("shadow/marketstack/reports/sec-fact-provenance-repair.csv", lines.map((line) => line.map(cell).join(",")).join("\n") + "\n");
  console.log(JSON.stringify({ rows: stored.length, recovered }));
}

main();
