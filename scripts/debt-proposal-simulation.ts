import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { secJson } from "../shadow/sec/client.ts";
import { extractFacts } from "../shadow/sec/facts.ts";
import { calculateMetrics } from "../shadow/sec/metrics.ts";
import { DEBT_PROPOSALS, verifiedDebtProposals } from "../shadow/sec/debt-proposals.ts";
import { headlineScore, industryGroupFor, scoreSnapshot } from "../src/lib/score.ts";

type Published = {
  symbol: string;
  name: string;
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

function agrees(left: number | null, right: number | null) {
  if (left == null || right == null) return false;
  const gap = Math.abs(left - right);
  return gap <= 0.005 || (right !== 0 && gap / Math.abs(right) <= 0.015);
}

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

function scored(company: Published, debt: number | null, negative: boolean) {
  const result = scoreSnapshot({
    price: company.price ?? 0,
    pe: company.pe,
    revenueGrowth: company.revenueGrowth,
    netMargin: company.netMargin,
    currentRatio: company.currentRatio,
    debtToEquity: debt,
    shareholdersEquity: negative ? -1 : 1,
    yearLow: null,
    yearHigh: null,
    history: [],
    sector: company.sector,
    industry: company.industry,
  });
  const health = result.pillars.find((pillar) => pillar.label === "Financial Health")?.score ?? null;
  const headline = headlineScore([company.value, company.growth, company.quality, health, company.momentum]);
  return { health, headline };
}

async function main() {
  const published = JSON.parse(readFileSync("src/data/top-rated.json", "utf8")) as { universe: Published[] };
  const debtCsv = parseCsv(readFileSync("shadow/marketstack/reports/health-debt.csv", "utf8"));
  const prior = JSON.parse(readFileSync("shadow/marketstack/reports/health-debt-mapping-review.json", "utf8")) as { counts: Record<string, number>; companies: Array<{ ticker: string; outcome: string; previousClass: string }> };
  const byTicker = new Map(debtCsv.map((row) => [row.ticker, row]));
  const tickers = await secJson<Record<string, { cik_str: number; ticker: string }>>("https://www.sec.gov/files/company_tickers.json", "company_tickers.json");
  const cikByTicker = new Map<string, string>();
  for (const row of Object.values(tickers.data)) cikByTicker.set(row.ticker.toUpperCase(), String(row.cik_str).padStart(10, "0"));
  const baselineRows = [];
  const regressed: string[] = [];
  let classA = 0;
  for (const company of published.universe) {
    const symbol = company.symbol.toUpperCase();
    const row = byTicker.get(symbol);
    const cik = cikByTicker.get(symbol);
    if (!cik || !row) throw new Error(`${symbol} is missing from the baseline inputs`);
    const file = await secJson<{ facts?: unknown }>(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, path.join("companyfacts", `${cik}.json`));
    const metrics = calculateMetrics(extractFacts(file.data, symbol), industryGroupFor(company.sector, company.industry));
    const equity = metrics.find((item) => item.metric === "shareholders_equity");
    const debt = metrics.find((item) => item.metric === "debt_to_equity");
    const sec = debt?.accepted ?? null;
    if (row.class === "A") {
      classA += 1;
      if (!agrees(sec, company.debtToEquity) || debt?.concept !== row.concepts || debt?.end !== row.period_end) regressed.push(symbol);
    }
    const equityValue = equity?.reported ?? null;
    baselineRows.push({
      ticker: symbol,
      company: company.name,
      class: row.class,
      concept: debt?.concept ?? "none",
      debt: sec != null && equityValue ? sec * equityValue : null,
      equity: equityValue,
      periodEnd: equity?.end ?? null,
      accession: debt?.accession ?? null,
      currency: equity?.currency ?? null,
      unit: equity?.unit ?? null,
      secRatio: sec,
      publishedRatio: company.debtToEquity,
      difference: sec != null && company.debtToEquity != null ? sec - company.debtToEquity : null,
      negativeEquity: equityValue != null && equityValue < 0,
    });
  }
  if (classA !== 89 || regressed.length) {
    console.log(JSON.stringify({ classA, regressed }, null, 2));
    throw new Error("The 89 accepted debt mappings did not reproduce. The proposals were not simulated.");
  }
  const accepted = new Set(baselineRows.filter((row) => row.class === "A").map((row) => row.ticker));
  function debtFor(ticker: string, extra: Set<string>) {
    if (accepted.has(ticker)) return published.universe.find((row) => row.symbol.toUpperCase() === ticker)?.debtToEquity ?? null;
    const proposal = extra.has(ticker) ? DEBT_PROPOSALS.find((row) => row.ticker === ticker) : null;
    return proposal?.calculatedRatio ?? null;
  }
  function run(name: string, extra: string[]) {
    const added = new Set(extra);
    let healthChanges = 0;
    let headlineChanges = 0;
    let healthAvailable = 0;
    const affected = [];
    for (const company of published.universe) {
      const symbol = company.symbol.toUpperCase();
      const baseRow = baselineRows.find((row) => row.ticker === symbol);
      const before = scored(company, debtFor(symbol, new Set()), baseRow?.negativeEquity ?? false);
      const after = scored(company, debtFor(symbol, added), baseRow?.negativeEquity ?? false);
      if (after.health != null) healthAvailable += 1;
      if (before.health !== after.health) healthChanges += 1;
      if (before.headline !== after.headline) headlineChanges += 1;
      if (added.has(symbol)) {
        affected.push({
          ticker: symbol,
          company: company.name,
          oldDebtInput: debtFor(symbol, new Set()),
          proposedDebtInput: debtFor(symbol, added),
          oldRatio: debtFor(symbol, new Set()),
          newRatio: debtFor(symbol, added),
          oldHealth: before.health,
          newHealth: after.health,
          oldHeadline: before.headline,
          newHeadline: after.headline,
          explanation: DEBT_PROPOSALS.find((row) => row.ticker === symbol)?.reason ?? "",
        });
      }
    }
    return {
      name,
      acceptedDebt: accepted.size + extra.length,
      classB: baselineRows.filter((row) => row.class === "B").length,
      classC: baselineRows.filter((row) => row.class === "C").length - extra.length,
      healthAvailable,
      healthChanges,
      headlineChanges,
      affected,
    };
  }
  const verified = verifiedDebtProposals().map((row) => row.ticker);
  const scenarios = [
    run("Baseline", []),
    run("A PYPL", ["PYPL"]),
    run("B PGR", ["PGR"]),
    run("C TRV", ["TRV"]),
    run("D verified only", verified),
  ];
  const untouched = {
    definitionMismatches: prior.counts.DEFINITION_MISMATCH,
    noDebtFact: prior.companies.filter((row) => row.previousClass === "C" && row.outcome === "NO_ACCEPTED_VALUE").length,
    negativeEquity: baselineRows.filter((row) => row.class === "D").length,
    unresolved: prior.companies.filter((row) => row.outcome === "INSUFFICIENT_EVIDENCE").length,
    proposalsActivated: verified,
  };
  const report = {
    baseline: { companies: baselineRows.length, classA, classAStillMatch: classA - regressed.length, regressed, rows: baselineRows },
    proposals: DEBT_PROPOSALS,
    scenarios,
    untouched,
  };
  writeFileSync("shadow/marketstack/reports/health-debt-three-proposals.json", JSON.stringify(report));
  const lines = [
    "# Three proposed debt mappings",
    "",
    `Baseline companies: ${baselineRows.length}. Class A still matching: ${classA - regressed.length} of ${classA}.`,
    "",
    "None of the three proposals is verified. No mapping is active.",
    "",
    ...DEBT_PROPOSALS.map((row) => `## ${row.ticker} ${row.company}\n\n${row.verdict}. ${row.reason} Debt ${row.debt} and equity ${row.equity} on ${row.periodEnd}, accession ${row.accession}, ${row.currency}. Ratio ${row.calculatedRatio}.`),
    "",
    "## Scenarios",
    "",
    ...scenarios.map((row) => `- ${row.name}: accepted debt ${row.acceptedDebt}, class C remaining ${row.classC}, class B ${row.classB}, Financial Health available ${row.healthAvailable}, Health changes ${row.healthChanges}, headline changes ${row.headlineChanges}.`),
    "",
    "Scenario D adds only verified proposals, so it matches the baseline.",
    "",
    `Untouched: ${untouched.definitionMismatches} definition mismatches, ${untouched.noDebtFact} companies with no debt fact, ${untouched.negativeEquity} negative-equity companies, ${untouched.unresolved} unresolved earlier-period or second-assembly cases.`,
    "",
  ];
  writeFileSync("shadow/marketstack/reports/health-debt-three-proposals.md", lines.join("\n"));
  console.log(JSON.stringify(scenarios.map((row) => ({ name: row.name, accepted: row.acceptedDebt, healthChanges: row.healthChanges, headlineChanges: row.headlineChanges, affected: row.affected })), null, 2));
}

main();
