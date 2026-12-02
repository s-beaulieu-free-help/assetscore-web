import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { headlineScore, industryGroupFor } from "../../src/lib/score";
import { annualSeries, extractFacts, instantSeries, isAnnual, latestPeriods, type SecFact } from "./facts";
import { growthPillar, healthPillar, qualityPillar } from "./metrics";

type Published = {
  symbol: string;
  name: string;
  score: number;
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

function parseCsv(text: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else if (character === '"') quoted = false;
      else cell += character;
    } else if (character === '"') quoted = true;
    else if (character === ",") {
      row.push(cell);
      cell = "";
    } else if (character === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += character;
  }
  return rows.filter((item) => item[0]);
}

function relevantRevenue(concept: string) {
  return /^(Revenues|SalesRevenueNet|Revenue$|RevenueFromContractWithCustomer|InterestIncomeExpenseNet|InterestAndDividendIncomeOperating|NoninterestIncome|PremiumsEarnedNet|NetInvestmentIncome|RealEstateRevenueNet|OperatingLeasesIncomeStatementLeaseRevenue)/.test(concept);
}

function recent(end: string) {
  return end >= "2024-06-01";
}

function close(left: number | null, right: number | null, relative = 0.015, absolute = 0.002) {
  if (left == null || right == null) return false;
  return Math.abs(left - right) <= Math.max(absolute, Math.abs(right) * relative);
}

function seriesValue(facts: SecFact[], concept: string, kind: "annual" | "instant") {
  const rows = facts.filter((fact) => fact.concept === concept);
  const series = kind === "annual" ? annualSeries(rows) : instantSeries(rows);
  return series;
}

const DEBT_PARTS = [
  "LongTermDebt",
  "LongTermDebtNoncurrent",
  "DebtCurrent",
  "LongTermDebtCurrent",
  "ShortTermBorrowings",
  "CommercialPaper",
  "LongTermDebtAndCapitalLeaseObligations",
  "LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities",
  "FinanceLeaseLiabilityCurrent",
  "FinanceLeaseLiabilityNoncurrent",
  "OperatingLeaseLiabilityCurrent",
  "OperatingLeaseLiabilityNoncurrent",
  "Liabilities",
  "LiabilitiesCurrent",
  "AssetsCurrent",
];

function atEnd(series: ReturnType<typeof instantSeries>, end: string) {
  return series.find((item) => item.latest.end === end)?.latest.value ?? null;
}

function debtCandidates(facts: SecFact[], equityEnd: string) {
  const values = new Map<string, number | null>();
  for (const concept of DEBT_PARTS) values.set(concept, atEnd(instantSeries(facts.filter((fact) => fact.concept === concept)), equityEnd));
  const pick = (...names: string[]) => {
    const parts = names.map((name) => values.get(name) ?? null);
    if (parts.some((part) => part == null)) return null;
    return parts.reduce((sum, part) => sum + (part ?? 0), 0);
  };
  return [
    ["LongTermDebt", values.get("LongTermDebt") ?? null],
    ["LongTermDebtNoncurrent+DebtCurrent", pick("LongTermDebtNoncurrent", "DebtCurrent")],
    ["LongTermDebtNoncurrent+LongTermDebtCurrent", pick("LongTermDebtNoncurrent", "LongTermDebtCurrent")],
    ["LongTermDebtNoncurrent+ShortTermBorrowings", pick("LongTermDebtNoncurrent", "ShortTermBorrowings")],
    ["LongTermDebt+ShortTermBorrowings", pick("LongTermDebt", "ShortTermBorrowings")],
    ["LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities", values.get("LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities") ?? null],
    ["LongTermDebtAndCapitalLeaseObligations", values.get("LongTermDebtAndCapitalLeaseObligations") ?? null],
    ["noncurrent+current+finance leases", (() => {
      const base = pick("LongTermDebtNoncurrent", "DebtCurrent");
      if (base == null) return null;
      return base + (values.get("FinanceLeaseLiabilityCurrent") ?? 0) + (values.get("FinanceLeaseLiabilityNoncurrent") ?? 0);
    })()],
    ["long-term debt plus operating leases", (() => {
      const base = values.get("LongTermDebt") ?? values.get("LongTermDebtNoncurrent");
      if (base == null) return null;
      return base + (values.get("OperatingLeaseLiabilityCurrent") ?? 0) + (values.get("OperatingLeaseLiabilityNoncurrent") ?? 0) + (values.get("DebtCurrent") ?? values.get("ShortTermBorrowings") ?? 0);
    })()],
    ["Liabilities", values.get("Liabilities") ?? null],
  ] as Array<[string, number | null]>;
}

const dataset = JSON.parse(readFileSync("src/data/top-rated.json", "utf8")) as { universe: Published[] };
const bySymbol = new Map(dataset.universe.map((row) => [row.symbol, row]));
const comparisons = parseCsv(readFileSync("shadow/sec/reports/company-comparison.csv", "utf8")).slice(1);
const metrics = parseCsv(readFileSync("shadow/sec/reports/metric-comparison.csv", "utf8")).slice(1);
const metricFor = (symbol: string, name: string) => metrics.find((row) => row[0] === symbol && row[1] === name);

const tickerFile = JSON.parse(readFileSync("shadow/sec/cache/company_tickers.json", "utf8")) as Record<string, { cik_str: number; ticker: string }>;
const cikOf = new Map<string, string>();
for (const row of Object.values(tickerFile)) cikOf.set(row.ticker.toUpperCase(), String(row.cik_str).padStart(10, "0"));

type Failure = Record<string, string | number | null>;
const failures: Failure[] = [];
const classes = new Map<string, number>();

function addClass(key: string) {
  classes.set(key, (classes.get(key) ?? 0) + 1);
}

const debtCensus = new Map<string, number>();
let debtCompared = 0;
let debtUnmatched = 0;

for (const comparison of comparisons) {
  const symbol = comparison[0];
  const published = bySymbol.get(symbol);
  if (!published) continue;
  const group = industryGroupFor(published.sector, published.industry);
  const cik = cikOf.get(symbol);
  const tree = cik ? JSON.parse(readFileSync(path.join("shadow/sec/cache/companyfacts", `${cik}.json`), "utf8")) : null;
  const facts = tree ? extractFacts(tree, symbol) : [];
  const revenueFacts = facts.filter((fact) => /revenue|sales|interestincomeexpensenet|noninterestincome|premium/i.test(fact.concept));
  const revenueNames = [...new Set(revenueFacts.map((fact) => fact.concept))];
  const revenueMatches: string[] = [];
  for (const concept of revenueNames) {
    const rows = annualSeries(facts.filter((fact) => fact.concept === concept));
    if (rows.length < 2 || rows[1].latest.value === 0 || !recent(rows[0].latest.end) || !relevantRevenue(concept)) continue;
    const growth = (rows[0].latest.value - rows[1].latest.value) / rows[1].latest.value;
    if (close(growth, published.revenueGrowth, 0.01, 0.0015)) {
      revenueMatches.push(`${rows[0].latest.taxonomy}:${concept} ${rows[0].latest.end} filed ${rows[0].latest.filed} growth ${growth.toFixed(4)}`);
    }
  }
  const looseAnnual = latestPeriods(facts.filter((fact) => {
    if (!fact.start) return false;
    const span = (Date.parse(fact.end) - Date.parse(fact.start)) / 86_400_000;
    return span >= 300 && span <= 380 && relevantRevenue(fact.concept) && recent(fact.end);
  }));
  const looseNames = [...new Set(looseAnnual.map((item) => item.latest.concept))];
  const looseMatches: string[] = [];
  for (const concept of looseNames) {
    const rows = looseAnnual.filter((item) => item.latest.concept === concept).sort((left, right) => right.latest.end.localeCompare(left.latest.end));
    const unique = new Map<string, typeof rows[0]>();
    for (const row of rows) if (!unique.has(row.latest.end)) unique.set(row.latest.end, row);
    const ordered = [...unique.values()];
    if (ordered.length < 2 || ordered[1].latest.value === 0) continue;
    const growth = (ordered[0].latest.value - ordered[1].latest.value) / ordered[1].latest.value;
    if (close(growth, published.revenueGrowth, 0.03, 0.002)) looseMatches.push(`${concept} ${ordered[0].latest.form ?? "no-form"} ${ordered[0].latest.end}`);
  }

  const equityRows = instantSeries(facts.filter((fact) => fact.concept === "StockholdersEquity" || fact.concept === "Equity"));
  const equity = equityRows[0]?.latest ?? null;
  const debtMatches: string[] = [];
  if (equity && equity.value !== 0 && published.debtToEquity != null) {
    for (const [name, amount] of debtCandidates(facts, equity.end)) {
      if (amount == null) continue;
      const ratio = amount / equity.value;
      if (close(ratio, published.debtToEquity, 0.015, 0.005)) debtMatches.push(`${name} = ${ratio.toFixed(4)} at ${equity.end}`);
    }
    if (!debtMatches.length) {
      const seen = new Set<string>();
      for (const fact of facts) {
        if (fact.unit !== "USD" || fact.end !== equity.end || (fact.start && fact.start !== fact.end)) continue;
        const key = `${fact.taxonomy}:${fact.concept}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const ratio = fact.value / equity.value;
        if (close(ratio, published.debtToEquity, 0.01, 0.004)) debtMatches.push(`single fact ${key} = ${ratio.toFixed(4)}`);
      }
    }
    if (group === "general") {
      debtCompared += 1;
      if (!debtMatches.length) debtUnmatched += 1;
      for (const match of debtMatches) {
        const name = match.split(" = ")[0];
        debtCensus.set(name, (debtCensus.get(name) ?? 0) + 1);
      }
    }
  }
  if (comparison[4] === "true") continue;
  const asset = instantSeries(facts.filter((fact) => fact.concept === "AssetsCurrent"))[0]?.latest ?? null;
  const liability = asset ? instantSeries(facts.filter((fact) => fact.concept === "LiabilitiesCurrent")).find((item) => item.latest.end === asset.end)?.latest ?? null : null;
  const current = asset && liability && liability.value ? asset.value / liability.value : null;

  const usedRevenue = metricFor(symbol, "annual_revenue");
  const usedGrowth = metricFor(symbol, "revenue_growth");
  const usedMargin = metricFor(symbol, "net_margin");
  const usedDebt = metricFor(symbol, "debt_to_equity");
  const usedCurrent = metricFor(symbol, "current_ratio");
  const realDebtMatches = debtMatches.filter((match) => !match.startsWith("single fact") || /DebtAndCapital|DebtLongterm|LongTermDebt|Borrowings|CapitalLeaseObligations/.test(match));
  const reasons = comparison[8];
  const pillars = ["growth", "quality", "health"].filter((pillar) => reasons.includes(pillar));

  let category = "C";
  let correction = "no";
  let cause = reasons;
  if (pillars.includes("health") && !pillars.includes("growth") && !pillars.includes("quality")) {
    if (realDebtMatches.length) {
      category = "A";
      correction = "yes";
      cause = `Published debt-to-equity matches ${realDebtMatches[0]}. The shadow used ${usedDebt?.[14] || "no debt concept"} and got ${usedDebt?.[3] || "null"}.`;
    } else if (published.debtToEquity != null && !realDebtMatches.length && equity) {
      category = "C";
      correction = "decision";
      cause = `No standard interest-bearing debt tag reproduces ${published.debtToEquity.toFixed(4)}. Equity is ${equity.concept} ${equity.value} at ${equity.end}, filed ${equity.filed}.`;
    } else {
      category = "D";
      correction = "no";
      cause = usedDebt?.[16] || "debt fact missing";
    }
  } else if (pillars.includes("growth") && revenueMatches.length && usedGrowth?.[3] !== published.revenueGrowth?.toString()) {
    category = "A";
    correction = "yes";
    cause = `Published growth matches ${revenueMatches[0]}. The shadow used ${usedRevenue?.[13] || "nothing"} (${usedRevenue?.[16] || ""}).`;
  } else if (pillars.includes("growth") && !revenueMatches.length && looseMatches.length) {
    category = "B";
    correction = "yes";
    cause = `The matching revenue fact is outside the 10-K duration filter: ${looseMatches[0]}.`;
  } else if (pillars.includes("growth") && !revenueMatches.length) {
    category = group === "bank" ? "E" : facts.some((fact) => fact.taxonomy === "ifrs-full") ? "F" : "D";
    correction = "no";
    cause = revenueNames.length ? `No annual revenue concept reproduces published growth ${published.revenueGrowth}. Concepts present include ${revenueNames.slice(0, 6).join(", ")}.` : "No revenue concept in companyfacts.";
  } else if (pillars.includes("quality") && !pillars.includes("growth")) {
    category = "C";
    correction = "decision";
    cause = `Growth matched or was not the failure. Net margin published ${published.netMargin} versus shadow ${usedMargin?.[3] || "null"} (${usedMargin?.[16] || ""}).`;
  }
  if (pillars.length > 1 && revenueMatches.length && realDebtMatches.length) {
    category = "A";
    correction = "yes";
    cause = `Revenue match: ${revenueMatches[0]}. Debt match: ${debtMatches[0]}.`;
  }
  addClass(category);

  const shadowGrowth = usedGrowth?.[3] ? Number(usedGrowth[3]) : null;
  const shadowDebt = usedDebt?.[3] ? Number(usedDebt[3]) : null;
  const shadowMargin = usedMargin?.[3] ? Number(usedMargin[3]) : null;
  const shadowCurrent = usedCurrent?.[3] ? Number(usedCurrent[3]) : null;
  failures.push({
    symbol,
    name: published.name,
    industry: published.industry ?? "",
    group,
    pillars: pillars.join("|") || reasons,
    category,
    correction,
    cause,
    fmpGrowth: published.revenueGrowth,
    secGrowth: shadowGrowth,
    growthDifference: published.revenueGrowth != null && shadowGrowth != null ? shadowGrowth - published.revenueGrowth : null,
    revenueConcept: usedRevenue?.[13] || "",
    revenueTaxonomy: usedRevenue?.[12] || "",
    revenueEnd: usedRevenue?.[9] || "",
    revenueFiled: usedRevenue?.[10] || "",
    revenueForm: usedRevenue?.[11] || "",
    fmpMargin: published.netMargin,
    secMargin: shadowMargin,
    fmpCurrent: published.currentRatio,
    secCurrent: shadowCurrent ?? current,
    fmpDebt: published.debtToEquity,
    secDebt: shadowDebt,
    debtDifference: published.debtToEquity != null && shadowDebt != null ? shadowDebt - published.debtToEquity : null,
    debtConcept: usedDebt?.[13] || "",
    debtEnd: usedDebt?.[9] || equity?.end || "",
    debtFiled: usedDebt?.[10] || equity?.filed || "",
    currentMatch: current != null && published.currentRatio != null && close(current, published.currentRatio, 0.01, 0.01) ? "yes" : "no",
    revenueMatch: revenueMatches[0] || "",
    debtMatch: realDebtMatches.join(" || "),
    headlineEffect: comparison[7],
    storedScore: published.score,
    shadowScore: comparison[6],
  });
}

const header = Object.keys(failures[0]);
const csv = [header.join(","), ...failures.map((row) => header.map((key) => {
  const value = row[key] == null ? "" : String(row[key]);
  return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}).join(","))].join("\n");
writeFileSync("shadow/sec/reports/failure-diagnosis.csv", csv + "\n");

const pillarCounts = { growth: 0, quality: 0, health: 0 };
for (const row of failures) {
  for (const pillar of String(row.pillars).split("|")) if (pillar in pillarCounts) pillarCounts[pillar as "growth"] += 1;
}
const fixable = failures.filter((row) => row.category === "A" || row.category === "B");
writeFileSync("shadow/sec/reports/diagnosis-summary.json", JSON.stringify({
  failed: failures.length,
  classes: Object.fromEntries(classes),
  pillarCounts,
  fixable: fixable.length,
  debtCensus: Object.fromEntries(debtCensus),
  debtCompared,
  debtUnmatched,
}, null, 2));
console.log(JSON.stringify({ failed: failures.length, classes: Object.fromEntries(classes), pillarCounts, fixable: fixable.length, debtCensus: Object.fromEntries(debtCensus), debtCompared, debtUnmatched }, null, 2));
