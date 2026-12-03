import { readFileSync, writeFileSync } from "node:fs";
import { DEBT_PROPOSALS } from "../shadow/sec/debt-proposals.ts";

const SPECIFICATION_VERSION = "sec-debt-mapping-1";
const CREATED = "2026-12-03T17:05:00.000Z";

type BaselineRow = {
  ticker: string;
  company: string;
  class: string;
  concept: string;
  debt: number | null;
  equity: number | null;
  periodEnd: string | null;
  accession: string | null;
  currency: string | null;
  unit: string | null;
  secRatio: number | null;
  publishedRatio: number | null;
  negativeEquity: boolean;
};

type ReviewCompany = { ticker: string; outcome: string; previousClass: string };

function parseCsv(text: string) {
  const rows: string[][] = [];
  let cells: string[] = [];
  let current = "";
  let quoted = false;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    else if (char === "," && !quoted) {
      cells.push(current);
      current = "";
    } else if (char === "\n" && !quoted) {
      cells.push(current);
      rows.push(cells);
      cells = [];
      current = "";
    } else if (char !== "\r") current += char;
  }
  const header = rows[0];
  return rows.slice(1).filter((row) => row.some(Boolean)).map((row) => Object.fromEntries(header.map((name, index) => [name, row[index] ?? ""])));
}

function cell(value: string | number | null) {
  const text = value == null ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function main() {
  const baseline = JSON.parse(readFileSync("shadow/marketstack/reports/health-debt-three-proposals.json", "utf8")) as { baseline: { rows: BaselineRow[]; classAStillMatch: number } };
  const review = JSON.parse(readFileSync("shadow/marketstack/reports/health-debt-mapping-review.json", "utf8")) as { companies: ReviewCompany[] };
  const csv = parseCsv(readFileSync("shadow/marketstack/reports/health-debt.csv", "utf8"));
  const tickers = JSON.parse(readFileSync("shadow/sec/cache/company_tickers.json", "utf8")) as Record<string, { cik_str: number; ticker: string }>;
  const cikByTicker = new Map(Object.values(tickers).map((row) => [row.ticker.toUpperCase(), String(row.cik_str).padStart(10, "0")]));
  const outcome = new Map(review.companies.map((row) => [row.ticker, row.outcome]));
  const rejected = new Set(DEBT_PROPOSALS.map((row) => row.ticker));
  const rows = baseline.baseline.rows.map((row) => {
    const kind = csv.find((item) => item.ticker === row.ticker)?.class;
    let status = "";
    if (rejected.has(row.ticker)) status = "rejected";
    else if (kind === "A") status = "approved";
    else if (kind === "D" || row.negativeEquity) status = "negative-equity";
    else if (outcome.get(row.ticker) === "INSUFFICIENT_EVIDENCE") status = "unresolved";
    else if (outcome.get(row.ticker) === "NO_ACCEPTED_VALUE") status = "unavailable";
    else if (outcome.get(row.ticker) === "DEFINITION_MISMATCH") status = "definition-mismatch";
    else throw new Error(`${row.ticker} has no frozen status`);
    return { ...row, status, cik: cikByTicker.get(row.ticker) ?? "" };
  });
  const counts = rows.reduce<Record<string, number>>((total, row) => {
    total[row.status] = (total[row.status] ?? 0) + 1;
    return total;
  }, {});
  const expected = { approved: 89, rejected: 3, "definition-mismatch": 297, unavailable: 11, "negative-equity": 31, unresolved: 87 };
  for (const [status, count] of Object.entries(expected)) {
    if (counts[status] !== count) throw new Error(`${status} is ${counts[status]}, expected ${count}`);
  }
  if (rows.length !== 518 || baseline.baseline.classAStillMatch !== 89) throw new Error("The frozen baseline is not the 518-company audit.");
  const approved = rows.filter((row) => row.status === "approved").map((row) => ({
    ticker: row.ticker,
    cik: row.cik,
    company: row.company,
    concept: row.concept,
    debtValue: row.debt,
    unit: row.unit,
    reportingDate: row.periodEnd,
    equityValue: row.equity,
    equityDate: row.periodEnd,
    accession: row.accession,
    currency: row.currency,
    calculatedRatio: row.secRatio,
    validationStatus: "approved",
    sourceAudit: "shadow/marketstack/reports/health-debt.csv class A; shadow/marketstack/reports/health-debt-three-proposals.json baseline",
  }));
  const spec = {
    specificationVersion: SPECIFICATION_VERSION,
    created: CREATED,
    productionStatus: "candidate",
    active: false,
    counts: expected,
    approved,
    rejected: DEBT_PROPOSALS.map((row) => ({ ...row, validationStatus: "rejected", active: false })),
  };
  writeFileSync("shadow/marketstack/reports/health-debt-approved-mapping-spec.json", JSON.stringify(spec, null, 2));
  const header = ["ticker", "company", "cik", "status", "concept", "reporting_date", "unit", "accession", "ratio"];
  const coverage = [header.join(",")].concat(rows.map((row) => [row.ticker, row.company, row.cik, row.status, row.concept, row.periodEnd, row.unit, row.accession, row.secRatio].map(cell).join(",")));
  writeFileSync("shadow/marketstack/reports/health-debt-coverage.csv", coverage.join("\n") + "\n");
  writeFileSync("shadow/marketstack/reports/health-debt-approved-mapping-spec.md", [
    "# SEC debt mapping specification sec-debt-mapping-1",
    "",
    `Frozen ${CREATED}. This is a production candidate. It is not active.`,
    "",
    "Approved mappings: 89. Rejected proposals: 3. Definition mismatches: 297. No debt fact: 11. Negative equity: 31. Unresolved: 87.",
    "",
    "The 89 approved mappings keep the concept, reporting date, unit, accession, and ratio from the baseline audit. PayPal, Progressive, and Travelers are rejected and cannot enter the approved set.",
    "",
    "PayPal's noncurrent tag omits principal due within twelve months and a larger carrying amount on the same filing. Progressive's combined tag is 53,000,000 below the carrying amount on the same filing. Travelers reports DebtCurrent of 300,000,000 and commercial paper of 100,000,000 beside the combined tag, and the filing does not show whether those amounts are inside it.",
    "",
    "An earlier period or a second debt assembly is not selected. A missing amount stays null. Negative equity keeps the existing rule.",
    "",
  ].join("\n"));
  console.log(JSON.stringify({ version: SPECIFICATION_VERSION, counts }));
}

main();
