import { readFileSync } from "node:fs";
import path from "node:path";

export const BLOCKED_HISTORY = ["BNY", "FDX", "HON", "MNST", "ODFL", "RTX", "SPGI", "SNDK", "SKYD", "TRI", "SPCX"] as const;

export type Gate = "SAFE" | "LIMITED" | "BLOCKED" | "UNAVAILABLE";

const blocked = new Set<string>(BLOCKED_HISTORY);

type Row = Record<string, string>;

function readCsv(file: string): Row[] {
  const lines = readFileSync(path.join(process.cwd(), file), "utf8").trim().split(/\r?\n/);
  const header = lines[0].split(",");
  return lines.slice(1).map((line) => {
    const cells: string[] = [];
    let current = "";
    let quoted = false;
    for (const char of line) {
      if (char === '"') quoted = !quoted;
      else if (char === "," && !quoted) {
        cells.push(current);
        current = "";
      } else current += char;
    }
    cells.push(current);
    return Object.fromEntries(header.map((name, index) => [name, cells[index] ?? ""]));
  });
}

const coverage = new Map(readCsv("shadow/marketstack/reports/validated-coverage.csv").map((row) => [row.ticker, row]));
const debt = new Map(readCsv("shadow/marketstack/reports/health-debt.csv").map((row) => [row.ticker, row.class]));
const currentRatio = new Map(readCsv("shadow/marketstack/reports/health-current-ratio.csv").map((row) => [row.ticker, row.class]));

function tickerOf(ticker: string) {
  return ticker.trim().toUpperCase();
}

export function historyEligibility(ticker: string): Gate {
  const symbol = tickerOf(ticker);
  if (blocked.has(symbol)) return "BLOCKED";
  const status = coverage.get(symbol)?.history_status;
  if (status === "SAFE") return "SAFE";
  if (status === "LIMITED" || status === "UNSUPPORTED") return "LIMITED";
  return "BLOCKED";
}

export function latestPriceEligibility(ticker: string): Gate {
  const status = coverage.get(tickerOf(ticker))?.latest_status;
  if (status === "SAFE") return "SAFE";
  if (status === "LIMITED") return "LIMITED";
  if (status === "STALE") return "LIMITED";
  return "UNAVAILABLE";
}

export function fieldEligibility(ticker: string, field: "revenue_growth" | "net_margin" | "current_ratio" | "debt_to_equity" | "shares_outstanding"): Gate {
  const symbol = tickerOf(ticker);
  if (field === "debt_to_equity") {
    const kind = debt.get(symbol);
    if (kind === "A") return "SAFE";
    if (kind === "C") return "UNAVAILABLE";
    return "BLOCKED";
  }
  if (field === "current_ratio") {
    const kind = currentRatio.get(symbol);
    if (kind === "A") return "SAFE";
    if (kind === "C") return "UNAVAILABLE";
    return "BLOCKED";
  }
  const status = coverage.get(symbol)?.[field];
  if (status === "SAFE") return "SAFE";
  return "UNAVAILABLE";
}

export function acceptSecDebt(ticker: string, value: number | null): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  if (fieldEligibility(ticker, "debt_to_equity") !== "SAFE") return null;
  return value;
}

export function acceptSecCurrentRatio(ticker: string, value: number | null): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  if (fieldEligibility(ticker, "current_ratio") !== "SAFE") return null;
  return value;
}

export function finitePrice(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

export function barsForMomentum<T>(ticker: string, bars: T[]): T[] {
  return historyEligibility(ticker) === "BLOCKED" ? [] : bars;
}

export function barsForChart<T>(ticker: string, bars: T[]): T[] {
  return historyEligibility(ticker) === "BLOCKED" ? [] : bars;
}

export function barsForPortfolioHistory<T>(ticker: string, bars: T[]): T[] {
  return historyEligibility(ticker) === "BLOCKED" ? [] : bars;
}

export function nextAuditVersion(existing: string[]): string {
  const numbers = existing.map((version) => Number(version)).filter((version) => Number.isInteger(version) && version > 0);
  if (!existing.includes("1")) return "1";
  return String(Math.max(...numbers, 1) + 1);
}

export function reproducibleDebtTickers() {
  return [...debt.entries()].filter((entry) => entry[1] === "A").map((entry) => entry[0]);
}

export function reproducibleCurrentTickers() {
  return [...currentRatio.entries()].filter((entry) => entry[1] === "A").map((entry) => entry[0]);
}
