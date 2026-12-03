import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { industryGroupFor, type IndustryGroup } from "../../src/lib/score";
import { secJson } from "./client";
import { compareCompany } from "./compare";
import { extractFacts, isAnnual, isInstant, type SecFact } from "./facts";
import { calculateMetrics, growthPillar, healthPillar, qualityPillar, type MetricResult } from "./metrics";
import type { PublishedRow } from "./select";

type TickerFile = Record<string, { cik_str: number; ticker: string; title: string }>;
type CompanyFacts = { cik?: number; entityName?: string; facts?: Record<string, Record<string, { units?: Record<string, unknown[]> }>> };
type Submissions = {
  name?: string;
  tickers?: string[];
  filings?: { recent?: { form?: string[]; filingDate?: string[]; reportDate?: string[] } };
};

const ANNUAL_FORMS = new Set(["10-K", "10-K/A", "20-F", "20-F/A", "40-F", "40-F/A"]);

function csvCell(value: string | number | boolean | null | undefined) {
  const text = value == null ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function omitted(group: IndustryGroup, pillar: "growth" | "quality" | "health") {
  if (group === "reit" && pillar !== "growth") return true;
  if ((group === "bank" || group === "insurance") && pillar !== "growth") return true;
  return false;
}

function statusFor(flags: Array<boolean | "omitted">) {
  const required = flags.filter((flag) => flag !== "omitted");
  const got = required.filter(Boolean).length;
  if (got === required.length && required.length > 0) return required.length === 3 ? "A" : required.length === 2 ? "B" : "A";
  if (got >= 2) return "B";
  if (got === 1) return "C";
  return "D";
}

function close(left: number | null, right: number | null) {
  if (left == null || right == null) return false;
  const gap = Math.abs(left - right);
  return gap <= 0.005 || gap <= Math.abs(right) * 0.015;
}

function recentConcepts(facts: SecFact[], pattern: RegExp, annual: boolean) {
  const names = new Set<string>();
  for (const fact of facts) {
    if (fact.end < "2024-06-01" || !pattern.test(fact.concept)) continue;
    if (annual ? !isAnnual(fact) : !isInstant(fact)) continue;
    names.add(`${fact.taxonomy}:${fact.concept}`);
    if (names.size >= 8) break;
  }
  return [...names];
}

function pillarScore(name: "growth" | "quality" | "health", metrics: Map<string, MetricResult>, equity: number | null) {
  const growth = metrics.get("revenue_growth");
  const margin = metrics.get("net_margin");
  const revenue = metrics.get("annual_revenue");
  const operating = metrics.get("operating_income");
  const current = metrics.get("current_ratio");
  const debt = metrics.get("debt_to_equity");
  if (name === "growth") return growth?.reliable ? growthPillar(growth.accepted) : null;
  if (name === "quality") {
    return margin?.reliable ? qualityPillar(margin.accepted, revenue?.accepted ?? null, operating?.reliable ? operating.accepted : null) : null;
  }
  const debtMissing = debt?.reliable !== true && !debt?.reason?.includes("negative equity");
  if (debtMissing) return null;
  if (!current?.reliable && !debt?.reliable && !debt?.reason?.includes("negative equity")) return null;
  return healthPillar(current?.reliable ? current.accepted : null, debt?.reliable ? debt.accepted : null, equity);
}

async function main() {
  const reportDir = path.join(process.cwd(), "shadow", "sec", "reports");
  await mkdir(reportDir, { recursive: true });
  const dataset = JSON.parse(await readFile(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8")) as { universe: PublishedRow[] };
  const tickers = await secJson<TickerFile>("https://www.sec.gov/files/company_tickers.json", "company_tickers.json");
  const cikByTicker = new Map<string, { cik: string; title: string }>();
  for (const row of Object.values(tickers.data)) {
    cikByTicker.set(row.ticker.toUpperCase(), { cik: String(row.cik_str).padStart(10, "0"), title: row.title });
  }

  const header = [
    "symbol", "name", "sector", "industry", "group", "cik", "registrant", "ticker_on_registrant",
    "latest_annual_form", "latest_annual_filed", "latest_annual_period", "taxonomy", "currency", "fiscal_end",
    "revenue_concept", "revenue_end", "revenue_filed", "status",
    "growth_supportable", "quality_supportable", "health_supportable",
    "growth_cause", "quality_cause", "health_cause",
    "growth_score_delta", "quality_score_delta", "health_score_delta",
    "growth_metric_match", "margin_metric_match", "current_ratio_metric_match", "debt_metric_match",
    "published_growth", "sec_growth", "published_margin", "sec_margin", "published_current", "sec_current", "published_debt", "sec_debt",
    "headline_effect", "score_gate",
  ];
  const rows: Array<Array<string | number | boolean | null>> = [header];
  let requests = tickers.fromCache ? 0 : 1;
  const seenCik = new Set<string>();

  for (const company of dataset.universe) {
    const group = industryGroupFor(company.sector, company.industry);
    const mapped = cikByTicker.get(company.symbol.toUpperCase());
    if (!mapped) {
      rows.push([
        company.symbol, company.name, company.sector ?? "", company.industry ?? "", group, "", "", "no",
        "", "", "", "", "", "", "", "", "", "D",
        false, omitted(group, "quality") ? "omitted" : false, omitted(group, "health") ? "omitted" : false,
        "no CIK in the SEC ticker file", "no CIK in the SEC ticker file", "no CIK in the SEC ticker file",
        "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", false,
      ]);
      continue;
    }
    try {
      const submissions = await secJson<Submissions>(`https://data.sec.gov/submissions/CIK${mapped.cik}.json`, path.join("submissions", `${mapped.cik}.json`));
      const factsResponse = await secJson<CompanyFacts>(`https://data.sec.gov/api/xbrl/companyfacts/CIK${mapped.cik}.json`, path.join("companyfacts", `${mapped.cik}.json`));
      if (!seenCik.has(mapped.cik)) {
        if (!submissions.fromCache) requests += 1;
        if (!factsResponse.fromCache) requests += 1;
        seenCik.add(mapped.cik);
      }
      const filing = latestAnnual(submissions.data);
      const facts = extractFacts(factsResponse.data, company.symbol);
      const metrics = calculateMetrics(facts, group);
      const byName = new Map(metrics.map((metric) => [metric.metric, metric]));
      const comparison = compareCompany(company, "universe", group, metrics);
      const equity = byName.get("shareholders_equity");
      const growth = byName.get("revenue_growth");
      const margin = byName.get("net_margin");
      const current = byName.get("current_ratio");
      const debt = byName.get("debt_to_equity");
      const revenue = byName.get("annual_revenue");
      const growthScore = pillarScore("growth", byName, equity?.accepted ?? null);
      const qualityScore = pillarScore("quality", byName, equity?.accepted ?? null);
      const healthScore = pillarScore("health", byName, equity?.accepted ?? null);
      const growthOn = Boolean(growth?.reliable && growthScore != null);
      const qualityOn = Boolean(margin?.reliable && qualityScore != null);
      const healthOn = healthScore != null;
      const flags: Array<boolean | "omitted"> = [
        growthOn,
        omitted(group, "quality") ? "omitted" : qualityOn,
        omitted(group, "health") ? "omitted" : healthOn,
      ];
      const tickerListed = (submissions.data.tickers ?? []).map((item) => item.toUpperCase()).includes(company.symbol.toUpperCase());
      rows.push([
        company.symbol, company.name, company.sector ?? "", company.industry ?? "", group, mapped.cik,
        submissions.data.name ?? factsResponse.data.entityName ?? mapped.title,
        tickerListed ? "yes" : "no",
        filing.form, filing.filed, filing.period,
        revenue?.taxonomy ?? "", revenue?.currency ?? "", revenue?.end?.slice(5) ?? "",
        revenue?.concept ?? "", revenue?.end ?? "", revenue?.filed ?? "",
        statusFor(flags),
        growthOn, omitted(group, "quality") ? "omitted" : qualityOn, omitted(group, "health") ? "omitted" : healthOn,
        cause("growth", growthOn, growth, facts),
        omitted(group, "quality") ? "omitted by the current methodology" : cause("quality", qualityOn, margin, facts),
        omitted(group, "health") ? "omitted by the current methodology" : cause("health", healthOn, debt, facts),
        delta(company.growth, growthScore), delta(company.quality, qualityScore), delta(company.health, healthScore),
        matchCell(growth?.accepted ?? null, company.revenueGrowth),
        matchCell(margin?.accepted ?? null, company.netMargin),
        matchCell(current?.accepted ?? null, company.currentRatio),
        matchCell(debt?.accepted ?? null, company.debtToEquity),
        company.revenueGrowth, growth?.accepted ?? "", company.netMargin, margin?.accepted ?? "",
        company.currentRatio, current?.accepted ?? "", company.debtToEquity, debt?.accepted ?? "",
        comparison.headlineEffect, comparison.reliable,
      ]);
      console.error(`${rows.length - 1} ${company.symbol} ${statusFor(flags)}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "fetch failed";
      rows.push([
        company.symbol, company.name, company.sector ?? "", company.industry ?? "", group, mapped.cik, mapped.title, "",
        "", "", "", "", "", "", "", "", "", "D",
        false, omitted(group, "quality") ? "omitted" : false, omitted(group, "health") ? "omitted" : false,
        message, message, message,
        "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", false,
      ]);
      console.error(`${company.symbol} failed ${message}`);
    }
  }

  const body = rows.slice(1);
  const summary = summarize(body);
  summary.secRequestsThisRun = requests;
  summary.estimatedMonthlyCostUsd = 0;
  await writeFile(path.join(reportDir, "universe-coverage.csv"), rows.map((row) => row.map(csvCell).join(",")).join("\n") + "\n");
  await writeFile(path.join(reportDir, "universe-summary.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary));
}

function latestAnnual(submissions: Submissions) {
  const recent = submissions.filings?.recent;
  let best: { form: string; filed: string; period: string } = { form: "", filed: "", period: "" };
  for (let index = 0; index < (recent?.form?.length ?? 0); index += 1) {
    const form = recent?.form?.[index] ?? "";
    if (!ANNUAL_FORMS.has(form)) continue;
    const filed = recent?.filingDate?.[index] ?? "";
    if (filed >= best.filed) best = { form, filed, period: recent?.reportDate?.[index] ?? "" };
  }
  return best;
}

function cause(pillar: "growth" | "quality" | "health", supportable: boolean, metric: MetricResult | undefined, facts: SecFact[]) {
  if (supportable) return "calculated from the filing";
  const reason = metric?.reason || "not calculated";
  if (pillar === "growth") {
    const concepts = recentConcepts(facts, /Revenue|SalesRevenue|InterestIncome|NoninterestIncome|PremiumsEarned/, true);
    return concepts.length ? `mapping did not accept a current concept: ${concepts.join("; ")}. ${reason}` : `no current annual revenue concept in companyfacts. ${reason}`;
  }
  if (pillar === "quality") {
    const concepts = recentConcepts(facts, /NetIncomeLoss|ProfitLoss/, true);
    return concepts.length ? `net income exists but was not accepted for the revenue period: ${concepts.join("; ")}. ${reason}` : `no current annual net-income concept in companyfacts. ${reason}`;
  }
  const concepts = recentConcepts(facts, /Debt|Borrowings|CapitalLeaseObligations/, false);
  return concepts.length ? `balance-sheet concepts exist but do not satisfy the current debt rule: ${concepts.join("; ")}. ${reason}` : `no current debt carrying-amount concept in companyfacts. ${reason}`;
}

function delta(published: number | null, sec: number | null) {
  if (published == null || sec == null) return "";
  return sec - published;
}

function matchCell(sec: number | null, published: number | null) {
  if (sec == null || published == null) return "";
  return close(sec, published);
}

function summarize(rows: Array<Array<string | number | boolean | null>>) {
  const index = (name: string) => ["symbol", "name", "sector", "industry", "group", "cik", "registrant", "ticker_on_registrant", "latest_annual_form", "latest_annual_filed", "latest_annual_period", "taxonomy", "currency", "fiscal_end", "revenue_concept", "revenue_end", "revenue_filed", "status", "growth_supportable", "quality_supportable", "health_supportable", "growth_cause", "quality_cause", "health_cause", "growth_score_delta", "quality_score_delta", "health_score_delta", "growth_metric_match", "margin_metric_match", "current_ratio_metric_match", "debt_metric_match", "published_growth", "sec_growth", "published_margin", "sec_margin", "published_current", "sec_current", "published_debt", "sec_debt", "headline_effect", "score_gate"].indexOf(name);
    const count = (predicate: (row: Array<string | number | boolean | null>) => boolean) => rows.filter(predicate).length;
    const scoreGateIndex = index("score_gate");
  const byGroup: Record<string, { companies: number; A: number; B: number; C: number; D: number }> = {};
  const bySector: Record<string, { companies: number; A: number; B: number; C: number; D: number }> = {};
  for (const row of rows) {
    const group = String(row[index("group")]);
    const sector = String(row[index("sector")] || "Unknown");
    const status = String(row[index("status")]);
    for (const [key, table] of [[group, byGroup], [sector, bySector]] as const) {
      table[key] ??= { companies: 0, A: 0, B: 0, C: 0, D: 0 };
      table[key].companies += 1;
      if (status === "A" || status === "B" || status === "C" || status === "D") table[key][status] += 1;
    }
  }
  const required = (row: Array<string | number | boolean | null>, pillar: "growth" | "quality" | "health") => row[index(`${pillar}_supportable`)] !== "omitted";
  const supported = (row: Array<string | number | boolean | null>, pillar: "growth" | "quality" | "health") => row[index(`${pillar}_supportable`)] === true;
  const scoreCompared = (row: Array<string | number | boolean | null>, column: string) => row[index(column)] !== "";
  const scoreWithin = (row: Array<string | number | boolean | null>, column: string) => scoreCompared(row, column) && Math.abs(Number(row[index(column)])) <= 2;
  return {
    companies: rows.length,
    statusA: count((row) => row[index("status")] === "A"),
    statusB: count((row) => row[index("status")] === "B"),
    statusC: count((row) => row[index("status")] === "C"),
    statusD: count((row) => row[index("status")] === "D"),
    tickerMissing: count((row) => row[index("cik")] === ""),
    tickerNotOnRegistrant: count((row) => row[index("ticker_on_registrant")] === "no" && row[index("cik")] !== ""),
    scoreGate: count((row) => row[scoreGateIndex] === true),
    byGroup,
    bySector,
    pillars: {
      growth: coverage(rows, "growth", required, supported, scoreCompared, scoreWithin, index),
      quality: coverage(rows, "quality", required, supported, scoreCompared, scoreWithin, index),
      health: coverage(rows, "health", required, supported, scoreCompared, scoreWithin, index),
    },
  };
}

function coverage(
  rows: Array<Array<string | number | boolean | null>>,
  pillar: "growth" | "quality" | "health",
  required: (row: Array<string | number | boolean | null>, pillar: "growth" | "quality" | "health") => boolean,
  supported: (row: Array<string | number | boolean | null>, pillar: "growth" | "quality" | "health") => boolean,
  scoreCompared: (row: Array<string | number | boolean | null>, column: string) => boolean,
  scoreWithin: (row: Array<string | number | boolean | null>, column: string) => boolean,
  index: (name: string) => number,
) {
  const needed = rows.filter((row) => required(row, pillar));
  const metricColumn = pillar === "growth" ? "growth_metric_match" : pillar === "quality" ? "margin_metric_match" : "debt_metric_match";
  const scoreColumn = `${pillar}_score_delta`;
  const withMetric = needed.filter((row) => row[index(metricColumn)] !== "");
  return {
    required: needed.length,
    supportable: needed.filter((row) => supported(row, pillar)).length,
    scoreCompared: needed.filter((row) => scoreCompared(row, scoreColumn)).length,
    scoreWithin2: needed.filter((row) => scoreWithin(row, scoreColumn)).length,
    metricCompared: withMetric.length,
    metricMatch: withMetric.filter((row) => row[index(metricColumn)] === true).length,
    missingInformation: needed.filter((row) => String(row[index(`${pillar}_cause`)]).startsWith("no ")).length,
    mappingNotAccepted: needed.filter((row) => String(row[index(`${pillar}_cause`)]).startsWith("mapping") || String(row[index(`${pillar}_cause`)]).startsWith("net income") || String(row[index(`${pillar}_cause`)]).startsWith("balance-sheet")).length,
  };
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "universe run failed");
  process.exitCode = 1;
});
