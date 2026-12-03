import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { secJson } from "../shadow/sec/client.ts";
import { classifyDebtCase, equivalentDebtConcept, type DebtOutcome, type DebtPresentation } from "../shadow/sec/debt-mapping.ts";
import { conceptFacts, extractFacts, isInstant, type SecFact } from "../shadow/sec/facts.ts";
import { calculateMetrics } from "../shadow/sec/metrics.ts";
import { industryGroupFor } from "../src/lib/score.ts";

type Published = { symbol: string; name: string; sector?: string | null; industry?: string | null; debtToEquity: number | null; currentRatio: number | null };

const LEASE_TAGS = ["LongTermDebtAndCapitalLeaseObligations", "LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities", "DebtAndCapitalLeaseObligations", "FinanceLeaseLiability", "OperatingLeaseLiability"];
const CURRENT_ASSETS = ["AssetsCurrent", "CurrentAssets"];
const CURRENT_LIABILITIES = ["LiabilitiesCurrent", "CurrentLiabilities"];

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
    } else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r") continue;
      cells.push(current);
      rows.push(cells);
      cells = [];
      current = "";
    } else current += char;
  }
  if (current.length || cells.length) {
    cells.push(current);
    rows.push(cells);
  }
  const header = rows[0];
  return rows.slice(1).filter((row) => row.length > 1).map((row) => Object.fromEntries(header.map((name, index) => [name, row[index] ?? ""])));
}

function agrees(left: number | null, right: number | null) {
  if (left == null || right == null) return false;
  const gap = Math.abs(left - right);
  return gap <= 0.005 || (right !== 0 && gap / Math.abs(right) <= 0.015);
}

function onDate(facts: SecFact[], concept: string, end: string, unit: string) {
  const found = conceptFacts(facts, [concept]);
  const rows = (found?.facts ?? []).filter((fact) => isInstant(fact) && fact.end === end && fact.unit === unit);
  return rows.sort((left, right) => right.filed.localeCompare(left.filed))[0] ?? null;
}

function presentations(facts: SecFact[], end: string, unit: string, equity: number): DebtPresentation[] {
  const single = ["LongTermDebt", "DebtLongtermAndShorttermCombinedAmount", "Borrowings", ...LEASE_TAGS].flatMap((concept) => {
    const fact = onDate(facts, concept, end, unit);
    return fact ? [{ concept, value: fact.value, unit, end, filed: fact.filed, accession: fact.accession, form: fact.form, equivalent: equivalentDebtConcept(concept) }] : [];
  });
  const noncurrent = onDate(facts, "LongTermDebtNoncurrent", end, unit);
  const currentTags = ["DebtCurrent", "LongTermDebtCurrent", "ShortTermBorrowings"].flatMap((name) => {
    const fact = onDate(facts, name, end, unit);
    return fact ? [name] : [];
  });
  if (noncurrent && currentTags.length === 0) {
    single.push({ concept: "LongTermDebtNoncurrent", value: noncurrent.value, unit, end, filed: noncurrent.filed, accession: noncurrent.accession, form: noncurrent.form, equivalent: true });
  }
  for (const name of currentTags) {
    const current = onDate(facts, name, end, unit);
    if (!noncurrent || !current) continue;
    single.push({
      concept: `LongTermDebtNoncurrent+${name}`,
      value: noncurrent.value + current.value,
      unit,
      end,
      filed: noncurrent.filed,
      accession: noncurrent.accession,
      form: noncurrent.form,
      equivalent: true,
    });
  }
  return single.filter((row) => equity !== 0);
}

function extensionNames(tree: { facts?: Record<string, Record<string, unknown>> }, end: string) {
  const names: string[] = [];
  for (const [taxonomy, concepts] of Object.entries(tree.facts ?? {})) {
    if (taxonomy === "us-gaap" || taxonomy === "ifrs-full" || taxonomy === "dei") continue;
    for (const concept of Object.keys(concepts)) {
      if (/Debt|Borrow/i.test(concept) && !/Lease|Member|Axis|Abstract|LineItems/i.test(concept)) names.push(`${taxonomy}:${concept}`);
    }
  }
  return names.slice(0, 12);
}

async function main() {
  const published = JSON.parse(readFileSync("src/data/top-rated.json", "utf8")) as { universe: Published[] };
  const debtCsv = parseCsv(readFileSync("shadow/marketstack/reports/health-debt.csv", "utf8"));
  const currentCsv = parseCsv(readFileSync("shadow/marketstack/reports/health-current-ratio.csv", "utf8"));
  const debtClass = new Map(debtCsv.map((row) => [row.ticker, row.class]));
  const currentClass = new Map(currentCsv.map((row) => [row.ticker, row.class]));
  const tickers = await secJson<Record<string, { cik_str: number; ticker: string }>>("https://www.sec.gov/files/company_tickers.json", "company_tickers.json");
  const cikByTicker = new Map<string, string>();
  for (const row of Object.values(tickers.data)) cikByTicker.set(row.ticker.toUpperCase(), String(row.cik_str).padStart(10, "0"));
  const names = new Map(published.universe.map((row) => [row.symbol.toUpperCase(), row.name]));
  const companies: Array<Record<string, unknown>> = [];
  const currentNotes: Array<Record<string, unknown>> = [];
  const counts: Record<DebtOutcome, number> = { EXACT_EQUIVALENT: 0, PERIOD_OR_FILING_ERROR: 0, UNIT_OR_CURRENCY_ERROR: 0, ALTERNATIVE_TAG_EQUIVALENT: 0, DEFINITION_MISMATCH: 0, NO_ACCEPTED_VALUE: 0, INSUFFICIENT_EVIDENCE: 0 };
  const tagFailures: Record<string, number> = {};
  let classA = 0;
  let classARegressed: string[] = [];
  const proposals: Array<Record<string, unknown>> = [];
  for (const company of published.universe) {
    const symbol = company.symbol.toUpperCase();
    const kind = debtClass.get(symbol) ?? "";
    const cik = cikByTicker.get(symbol);
    if (!cik) continue;
    const file = await secJson<{ facts?: Record<string, Record<string, unknown>>; entityName?: string }>(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, path.join("companyfacts", `${cik}.json`));
    const facts = extractFacts(file.data, symbol);
    const metrics = calculateMetrics(facts, industryGroupFor(company.sector, company.industry));
    const equity = metrics.find((item) => item.metric === "shareholders_equity");
    const debt = metrics.find((item) => item.metric === "debt_to_equity");
    const current = metrics.find((item) => item.metric === "current_ratio");
    const equityValue = equity?.reported ?? null;
    const negative = equityValue != null && equityValue < 0;
    const currentKind = currentClass.get(symbol);
    if (currentKind === "B" || currentKind === "C") {
      const currentEnd = current?.end || facts.filter((fact) => isInstant(fact) && CURRENT_ASSETS.includes(fact.concept)).sort((left, right) => right.end.localeCompare(left.end))[0]?.end || "";
      const currentUnit = equity?.unit || facts.find((fact) => fact.end === currentEnd && CURRENT_ASSETS.includes(fact.concept))?.unit || "";
      let outcome = "NO_ACCEPTED_VALUE";
      const assetFacts = CURRENT_ASSETS.flatMap((name) => {
        const fact = currentEnd && currentUnit ? onDate(facts, name, currentEnd, currentUnit) : null;
        return fact ? [{ name, value: fact.value }] : [];
      });
      const liabilityFacts = CURRENT_LIABILITIES.flatMap((name) => {
        const fact = currentEnd && currentUnit ? onDate(facts, name, currentEnd, currentUnit) : null;
        return fact ? [{ name, value: fact.value }] : [];
      });
      const alternate = assetFacts.flatMap((asset) => liabilityFacts.filter((liability) => liability.value !== 0).map((liability) => ({
        concept: `${asset.name}/${liability.name}`,
        ratio: asset.value / liability.value,
      }))).filter((row) => agrees(row.ratio, company.currentRatio) && row.concept !== (current?.concept ?? ""));
      if (current?.accepted != null && agrees(current.accepted, company.currentRatio)) outcome = "EXACT_EQUIVALENT";
      else if (alternate.length === 1 && current?.accepted == null) outcome = "ALTERNATIVE_TAG_EQUIVALENT";
      else if (alternate.length) outcome = "INSUFFICIENT_EVIDENCE";
      else if (assetFacts.length && liabilityFacts.length) outcome = "DEFINITION_MISMATCH";
      currentNotes.push({
        ticker: symbol,
        previousClass: currentKind,
        published: company.currentRatio,
        sec: current?.accepted ?? null,
        concept: current?.concept ?? "none",
        periodEnd: currentEnd || null,
        assets: assetFacts.map((row) => `${row.name} ${row.value}`),
        liabilities: liabilityFacts.map((row) => `${row.name} ${row.value}`),
        alternate: alternate.map((row) => row.concept),
        outcome,
      });
    }
    if (kind === "A") {
      classA += 1;
      if (!agrees(debt?.accepted ?? null, company.debtToEquity)) classARegressed.push(symbol);
      continue;
    }
    if (kind !== "B" && kind !== "C" && kind !== "D") continue;
    const end = equity?.end ?? "";
    const unit = equity?.unit ?? "";
    const rows = end && unit && equityValue != null ? presentations(facts, end, unit, equityValue) : [];
    let prior: DebtPresentation | null = null;
    if (equityValue != null && end && unit && company.debtToEquity != null) {
      const equityFacts = facts.filter((fact) => isInstant(fact) && ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest", "Equity", "EquityAttributableToOwnersOfParent"].includes(fact.concept) && fact.unit === unit && fact.end < end && fact.value > 0);
      const dates = [...new Set(equityFacts.map((fact) => fact.end))].sort().reverse();
      for (const date of dates) {
        const equityFact = equityFacts.filter((fact) => fact.end === date).sort((left, right) => right.filed.localeCompare(left.filed))[0];
        const candidate = presentations(facts, date, unit, equityFact.value).find((row) => row.equivalent && agrees(row.value / equityFact.value, company.debtToEquity));
        if (candidate) {
          prior = candidate;
          break;
        }
      }
    }
    const parts = (debt?.concept && debt.concept !== "none" ? debt.concept.split("+") : []);
    const debtUnit = parts.map((name) => end && unit ? onDate(facts, name, end, unit)?.unit : null).find((value) => value) ?? unit;
    const decision = classifyDebtCase({
      published: company.debtToEquity,
      currentConcept: debt?.concept && debt.concept !== "none" ? debt.concept : "none",
      currentRatio: debt?.accepted ?? null,
      currentUnit: debtUnit || null,
      equity: equityValue,
      equityUnit: unit || null,
      equityEnd: end || null,
      negativeEquity: negative,
      sameDate: rows,
      priorComplete: prior,
    });
    counts[decision.outcome] += 1;
    if (decision.outcome === "DEFINITION_MISMATCH" || decision.outcome === "INSUFFICIENT_EVIDENCE") {
      const tag = debt?.concept || "none";
      tagFailures[tag] = (tagFailures[tag] ?? 0) + 1;
    }
    const ratio = decision.proposed && equityValue ? decision.proposed.value / equityValue : null;
    const entry = {
      ticker: symbol,
      company: names.get(symbol) ?? file.data.entityName ?? symbol,
      previousClass: kind,
      outcome: decision.outcome,
      originalConcept: debt?.concept ?? "none",
      proposedConcept: decision.proposed?.concept ?? null,
      originalValue: debt?.reported ?? null,
      proposedValue: decision.proposed?.value ?? null,
      equity: equityValue,
      equityConcept: equity?.concept ?? null,
      periodEnd: end || null,
      accession: decision.proposed?.accession ?? debt?.accession ?? null,
      currency: equity?.currency ?? null,
      unit: unit || null,
      calculatedRatio: ratio,
      published: company.debtToEquity,
      difference: ratio != null && company.debtToEquity != null ? ratio - company.debtToEquity : null,
      explanation: decision.reason,
      evidence: rows.map((row) => `${row.concept} ${row.value} ${row.form ?? ""} ${row.filed}`),
      extensions: extensionNames(file.data, end),
      confidence: decision.proposed ? "high" : "not proposed",
    };
    companies.push(entry);
    if (decision.proposed) proposals.push(entry);
  }
  const report = {
    referenceGroup: { classA, stillMatch: classA - classARegressed.length, regressed: classARegressed },
    counts,
    proposals: proposals.length,
    tagFailures,
    companies,
  };
  writeFileSync("shadow/marketstack/reports/health-debt-mapping-review.json", JSON.stringify(report, null, 2));
  const currentCounts = currentNotes.reduce<Record<string, number>>((total, row) => {
    const key = String(row.outcome);
    total[key] = (total[key] ?? 0) + 1;
    return total;
  }, {});
  writeFileSync("shadow/marketstack/reports/health-current-ratio-mapping-review.md", [
    "# Current ratio mapping review",
    "",
    "Only AssetsCurrent, CurrentAssets, LiabilitiesCurrent, and CurrentLiabilities were compared. No other asset or liability definition was substituted.",
    "",
    ...Object.entries(currentCounts).map(([name, count]) => `- ${name}: ${count}`),
    "",
    `Standard pairs that match the published ratio while the selected pair does not: ${currentNotes.filter((row) => Array.isArray(row.alternate) && row.alternate.length).length}.`,
    "",
    "Those matches were not adopted. The selected tags are already the current-asset and current-liability concepts. Choosing the other tag because it is closer to the published ratio would change the metric. Where neither tag exists, the input stays null.",
    "",
  ].join("\n"));
  console.log(JSON.stringify({ classA, regressed: classARegressed, counts, proposals: proposals.length, current: currentCounts }, null, 2));
}

main();
