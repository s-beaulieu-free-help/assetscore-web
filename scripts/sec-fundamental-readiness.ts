import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { secJson } from "../shadow/sec/client.ts";
import { extractFacts } from "../shadow/sec/facts.ts";
import { agrees, AUDIT_VERSION, classifyCalculated, CUTOFF, factsAsOf, type AuditClass } from "../shadow/sec/fundamental-audit.ts";
import { calculateMetrics, type MetricResult } from "../shadow/sec/metrics.ts";
import { requireAdmin } from "./ingest-db.ts";
import { headlineScore, industryGroupFor, scoreSnapshot } from "../src/lib/score.ts";

type Published = {
  symbol: string;
  name: string;
  score: number | null;
  price: number | null;
  marketCap: number | null;
  pe: number | null;
  revenueGrowth: number | null;
  netMargin: number | null;
  currentRatio: number | null;
  debtToEquity: number | null;
  value: number | null;
  growth: number | null;
  quality: number | null;
  momentum: number | null;
  sector?: string | null;
  industry?: string | null;
};

const METRICS = ["annual_revenue_growth", "quarterly_revenue_growth", "net_margin", "current_ratio", "debt_to_equity", "shares_outstanding", "market_cap", "value_pe"] as const;

function cell(value: string | number | null | undefined) {
  const text = value == null ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function csv(rows: Array<Array<string | number | null>>) {
  return rows.map((row) => row.map(cell).join(",")).join("\n") + "\n";
}

function metricOf(metrics: MetricResult[], name: string) {
  return metrics.find((item) => item.metric === name);
}

function days(left: string, right: string) {
  return (Date.parse(`${right}T00:00:00Z`) - Date.parse(`${left}T00:00:00Z`)) / 86_400_000;
}

function readiness(applicable: number, verified: number, unsupported: number) {
  if (applicable === 0) return "Not applicable";
  if (verified === applicable) return "Ready";
  if (verified >= applicable * 0.6 && unsupported <= applicable * 0.3) return "Ready with limitations";
  return "Blocked";
}

async function main() {
  const published = JSON.parse(readFileSync("src/data/top-rated.json", "utf8")) as { publishedAt: string; universe: Published[] };
  if (published.publishedAt !== "2026-12-03T08:49:04.673Z") throw new Error(`published baseline is ${published.publishedAt}`);
  const debtCoverage = readFileSync("shadow/marketstack/reports/health-debt-coverage.csv", "utf8").trim().split(/\n/).slice(1);
  const debtStatus = new Map(debtCoverage.map((line) => [line.split(",")[0], line.match(/,(approved|rejected|definition-mismatch|unavailable|negative-equity|unresolved),/)?.[1] ?? ""]));
  const debtSpec = JSON.parse(readFileSync("shadow/marketstack/reports/health-debt-approved-mapping-spec.json", "utf8")) as { active: boolean; approved: Array<{ ticker: string; calculatedRatio: number }> };
  if (debtSpec.active || debtSpec.approved.length !== 89) throw new Error("sec-debt-mapping-1 is not the inactive 89-company specification");
  const specRatio = new Map(debtSpec.approved.map((row) => [row.ticker, row.calculatedRatio]));
  const tickers = await secJson<Record<string, { cik_str: number; ticker: string }>>("https://www.sec.gov/files/company_tickers.json", "company_tickers.json");
  const cikByTicker = new Map<string, string>();
  for (const row of Object.values(tickers.data)) cikByTicker.set(row.ticker.toUpperCase(), String(row.cik_str).padStart(10, "0"));
  const db = requireAdmin();
  const prices = new Map<string, { close: number; trading_date: string }>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from("latest_prices").select("ticker,close,trading_date").range(from, from + 999);
    if (error) throw new Error(error.message);
    for (const row of data ?? []) prices.set(row.ticker, { close: row.close, trading_date: row.trading_date });
    if (!data || data.length < 1000) break;
  }
  const cikCount = new Map<string, number>();
  for (const company of published.universe) {
    const cik = cikByTicker.get(company.symbol.toUpperCase()) ?? "";
    cikCount.set(cik, (cikCount.get(cik) ?? 0) + 1);
  }
  const companyRows: Array<Array<string | number | null>> = [["ticker", "company", "cik", "group", "annual_growth_status", "annual_growth_reason", "quarterly_growth_status", "quarterly_growth_reason", "margin_status", "margin_reason", "current_status", "current_reason", "debt_status", "debt_reason", "shares_status", "shares_reason", "market_cap_status", "market_cap_reason", "value_status", "value_reason", "blocked_inputs"]];
  const issues: Array<Array<string | number | null>> = [["ticker", "metric", "status", "reason"]];
  const scores: Array<Array<string | number | null>> = [["ticker", "growth_input", "growth_pillar", "quality_input", "quality_pillar", "health_input", "health_pillar", "value_input", "value_pillar", "fundamental_headline", "headline_with_published_momentum", "published_headline", "published_growth", "published_quality", "published_health", "published_value", "published_momentum"]];
  const tally = Object.fromEntries(METRICS.map((name) => [name, { A: 0, B: 0, C: 0, D: 0, notApplicable: 0 }])) as Record<(typeof METRICS)[number], { A: number; B: number; C: number; D: number; notApplicable: number }>;
  const inputCompare = { growth: { match: 0, differs: 0, missing: 0 }, margin: { match: 0, differs: 0, missing: 0 }, current: { match: 0, differs: 0, missing: 0 }, debt: { match: 0, differs: 0, missing: 0 }, value: { match: 0, differs: 0, missing: 0 } };
  const pillarCompare = { growth: { match: 0, differs: 0, missing: 0 }, quality: { match: 0, differs: 0, missing: 0 }, health: { match: 0, differs: 0, missing: 0 }, value: { match: 0, differs: 0, missing: 0 }, fundamentalHeadline: { match: 0, differs: 0, missing: 0 }, headlineWithPublishedMomentum: { match: 0, differs: 0, missing: 0 } };
  let blockedCompanies = 0;
  let unverifiedCompanies = 0;
  let annualRevenue = 0;
  let quarterlyRevenue = 0;
  let capStale = 0;
  let capShareLimited = 0;
  let capDiffers = 0;
  let approvedUsed = 0;
  let approvedOmitted = 0;
  for (const company of published.universe) {
    const symbol = company.symbol.toUpperCase();
    const cik = cikByTicker.get(symbol) ?? "";
    const group = industryGroupFor(company.sector, company.industry);
    const file = cik ? await secJson<{ facts?: unknown }>(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, path.join("companyfacts", `${cik}.json`)) : null;
    const metrics = file ? calculateMetrics(factsAsOf(extractFacts(file.data, symbol)), group) : [];
    const revenue = metricOf(metrics, "annual_revenue");
    const growth = metricOf(metrics, "revenue_growth");
    const quarter = metricOf(metrics, "quarterly_revenue");
    const quarterGrowth = metricOf(metrics, "quarterly_revenue_growth");
    const margin = metricOf(metrics, "net_margin");
    const current = metricOf(metrics, "current_ratio");
    const shares = metricOf(metrics, "shares_outstanding");
    const eps = metricOf(metrics, "ttm_diluted_eps");
    const operating = metricOf(metrics, "operating_income");
    if (revenue?.reliable) annualRevenue += 1;
    if (quarter?.reliable) quarterlyRevenue += 1;
    const growthClass = classifyCalculated(growth?.accepted ?? null, company.revenueGrowth, growth?.reliable === true);
    const quarterClass: AuditClass = quarterGrowth?.reliable ? "A" : "C";
    const qualityApplies = group === "general";
    const marginClass: AuditClass | "NA" = qualityApplies ? classifyCalculated(margin?.accepted ?? null, company.netMargin, margin?.reliable === true) : "NA";
    const healthApplies = group === "general";
    const currentClass: AuditClass | "NA" = !healthApplies ? "NA" : classifyCalculated(current?.accepted ?? null, company.currentRatio, current?.reliable === true);
    const frozen = debtStatus.get(symbol) ?? "";
    const frozenRatio = specRatio.get(symbol) ?? null;
    let debtClass: AuditClass | "NA" = "NA";
    let debtReason = "Financial Health is omitted for this company.";
    let debtInput: number | null = null;
    if (!healthApplies) {
      debtClass = "NA";
      if (frozen === "approved") approvedOmitted += 1;
    } else if (frozen === "approved") {
      debtClass = classifyCalculated(frozenRatio, company.debtToEquity, frozenRatio != null);
      debtInput = debtClass === "A" ? frozenRatio : null;
      debtReason = `Frozen specification sec-debt-mapping-1 ratio ${frozenRatio}.`;
      approvedUsed += 1;
    } else if (frozen === "negative-equity") {
      debtClass = "D";
      debtReason = "Negative equity. The existing rule does not use the ratio.";
    } else if (frozen === "rejected") {
      debtClass = "D";
      debtReason = "Rejected proposal. The debt input stays null.";
    } else if (frozen === "unavailable") {
      debtClass = "C";
      debtReason = "No accepted debt fact on the equity date.";
    } else if (frozen === "unresolved") {
      debtClass = "B";
      debtReason = "An earlier period or a second debt assembly is closer and was not selected.";
    } else {
      debtClass = "B";
      debtReason = "The available debt carrying amount is not the approved mapping.";
    }
    const shareDate = shares?.end ?? "";
    const shareStale = !shareDate || days(shareDate, CUTOFF) > 120;
    const dual = (cikCount.get(cik) ?? 0) > 1;
    const split = shares?.reason === "a split-sized jump exists in the share series";
    const foreign = revenue?.form === "20-F" || revenue?.form === "40-F" || revenue?.form === "20-F/A" || revenue?.form === "40-F/A";
    let sharesClass: AuditClass = "C";
    let sharesReason = "No common shares outstanding fact.";
    if (shares?.reliable && split) {
      sharesClass = "B";
      sharesReason = `Share count on ${shareDate} has a split-sized jump in the stored series. Diluted weighted-average shares are not used.`;
    } else if (shares?.reliable && dual) {
      sharesClass = "B";
      sharesReason = `More than one ticker uses CIK ${cik}. The share count on ${shareDate} is not assigned to one class.`;
    } else if (shares?.reliable) {
      sharesClass = "A";
      sharesReason = `Common shares outstanding on ${shareDate}, not diluted weighted-average shares.${foreign ? ` Filing ${revenue?.form}.` : ""}`;
    }
    const price = prices.get(symbol);
    const cap = price && shares?.accepted ? price.close * shares.accepted : null;
    let capClass: AuditClass = "C";
    let capReason = price ? "No accepted share count." : "No validated latest price.";
    if (cap != null && sharesClass !== "A") {
      capClass = "B";
      capShareLimited += 1;
      capReason = `A market cap can be multiplied, but the share count is not a single common class. Price date ${price?.trading_date}. Share date ${shareDate}.`;
    } else if (cap != null && company.marketCap == null) {
      capClass = "B";
      capReason = `Price date ${price?.trading_date}. Share date ${shareDate}. No published market cap is stored.`;
    } else if (cap != null && shareStale) {
      capClass = "B";
      capStale += 1;
      capReason = `Price date ${price?.trading_date}. Share date ${shareDate} is more than 120 days earlier, so this is not an exact current market cap.`;
    } else if (cap != null && company.marketCap != null) {
      capClass = agrees(cap, company.marketCap) ? "A" : "B";
      if (capClass === "B") capDiffers += 1;
      capReason = capClass === "A" ? `Price date ${price?.trading_date} and share date ${shareDate}.` : `Reconstructed market cap differs from the published market cap. Price date ${price?.trading_date}. Share date ${shareDate}.`;
    }
    const pe = price && eps?.reliable && eps.accepted ? price.close / eps.accepted : null;
    const valueClass = classifyCalculated(pe, company.pe, pe != null);
    const valueReason = pe == null ? eps?.reason || "Trailing earnings or the latest price is unavailable." : valueClass === "A" ? "Price divided by four accepted quarters of diluted earnings." : "The reconstructed multiple differs from the published multiple.";
    const note = (status: AuditClass | "NA", reason: string, metric: (typeof METRICS)[number]) => {
      if (status === "NA") tally[metric].notApplicable += 1;
      else tally[metric][status] += 1;
      if (status === "B" || status === "C" || status === "D") issues.push([symbol, metric, status, reason]);
      return status;
    };
    const growthReason = growthClass === "A" ? `${growth?.concept} from ${growth?.start} to ${growth?.end}.` : growthClass === "C" ? growth?.reason || "Annual growth is unavailable." : `SEC growth ${growth?.accepted} and published growth ${company.revenueGrowth} use ${growth?.concept}.`;
    const quarterReason = quarterClass === "C" ? quarterGrowth?.reason || "Quarterly growth is unavailable." : `${quarterGrowth?.concept} ${quarterGrowth?.method} from ${quarterGrowth?.start} to ${quarterGrowth?.end}. No published quarterly growth is stored.`;
    const marginReason = marginClass === "NA" ? "Quality is omitted for this company." : marginClass === "A" ? `${margin?.concept} over ${revenue?.concept} for ${margin?.end}.` : marginClass === "C" ? margin?.reason || "Net margin is unavailable." : "Net income and revenue do not reproduce the published margin.";
    const currentReason = currentClass === "NA" ? "Financial Health is omitted for this company." : currentClass === "A" ? `${current?.concept} on ${current?.end}.` : currentClass === "C" ? current?.reason || "Current assets or current liabilities are unavailable." : "The current-asset and current-liability pair does not reproduce the published ratio.";
    note(growthClass, growthReason, "annual_revenue_growth");
    note(quarterClass, quarterReason, "quarterly_revenue_growth");
    if (marginClass !== "NA") note(marginClass, marginReason, "net_margin"); else tally.net_margin.notApplicable += 1;
    if (currentClass !== "NA") note(currentClass, currentReason, "current_ratio"); else tally.current_ratio.notApplicable += 1;
    if (debtClass !== "NA") note(debtClass, debtReason, "debt_to_equity"); else tally.debt_to_equity.notApplicable += 1;
    note(sharesClass, sharesReason, "shares_outstanding");
    note(capClass, capReason, "market_cap");
    note(valueClass, valueReason, "value_pe");
    const statuses = [growthClass, quarterClass, sharesClass, capClass, valueClass, marginClass, currentClass, debtClass];
    const blocked = statuses.filter((status) => status === "C" || status === "D").length;
    if (blocked) blockedCompanies += 1;
    if (statuses.some((status) => status === "B" || status === "C" || status === "D")) unverifiedCompanies += 1;
    const growthInput = growthClass === "A" ? growth?.accepted ?? null : null;
    const marginInput = marginClass === "A" ? margin?.accepted ?? null : null;
    const currentInput = currentClass === "A" ? current?.accepted ?? null : null;
    const valueInput = valueClass === "A" ? pe : null;
    const scored = scoreSnapshot({
      price: price?.close ?? company.price ?? 0,
      pe: valueInput,
      revenueGrowth: growthInput,
      netMargin: marginInput,
      currentRatio: currentInput,
      debtToEquity: debtInput,
      shareholdersEquity: debtClass === "D" && frozen === "negative-equity" ? -1 : 1,
      operatingIncome: operating?.accepted ?? null,
      yearLow: null,
      yearHigh: null,
      history: [],
      sector: company.sector,
      industry: company.industry,
    });
    const pillar = (label: string) => scored.pillars.find((item) => item.label === label)?.score ?? null;
    const fundamentalHeadline = headlineScore([pillar("Value"), pillar("Growth"), pillar("Quality"), pillar("Financial Health")]);
    const headlineWithMomentum = headlineScore([pillar("Value"), pillar("Growth"), pillar("Quality"), pillar("Financial Health"), company.momentum]);
    const bump = (bucket: { match: number; differs: number; missing: number }, left: number | null, right: number | null) => {
      if (left == null || right == null) bucket.missing += 1;
      else if (left === right || agrees(left, right)) bucket.match += 1;
      else bucket.differs += 1;
    };
    bump(inputCompare.growth, growth?.accepted ?? null, company.revenueGrowth);
    bump(inputCompare.margin, qualityApplies ? margin?.accepted ?? null : null, company.netMargin);
    bump(inputCompare.current, healthApplies ? current?.accepted ?? null : null, company.currentRatio);
    bump(inputCompare.debt, frozen === "approved" ? frozenRatio : null, company.debtToEquity);
    bump(inputCompare.value, pe, company.pe);
    bump(pillarCompare.growth, pillar("Growth"), company.growth);
    bump(pillarCompare.quality, pillar("Quality"), company.quality);
    bump(pillarCompare.health, pillar("Financial Health"), company.health);
    bump(pillarCompare.value, pillar("Value"), company.value);
    bump(pillarCompare.fundamentalHeadline, fundamentalHeadline, company.score);
    bump(pillarCompare.headlineWithPublishedMomentum, headlineWithMomentum, company.score);
    companyRows.push([symbol, company.name, cik, group, growthClass, growthReason, quarterClass, quarterReason, marginClass, marginReason, currentClass, currentReason, debtClass, debtReason, sharesClass, sharesReason, capClass, capReason, valueClass, valueReason, blocked]);
    scores.push([symbol, growthInput, pillar("Growth"), marginInput, pillar("Quality"), currentInput == null && debtInput == null ? null : 1, pillar("Financial Health"), valueInput, pillar("Value"), fundamentalHeadline, headlineWithMomentum, company.score, company.growth, company.quality, company.health, company.value, company.momentum]);
  }
  const metricRows: Array<Array<string | number | null>> = [["metric", "total", "verified", "calculable_not_equivalent", "unsupported", "special", "not_applicable", "readiness"]];
  for (const name of METRICS) {
    const row = tally[name];
    const applicable = row.A + row.B + row.C + row.D;
    const status = name === "debt_to_equity"
      ? "Blocked"
      : name === "quarterly_revenue_growth" || name === "market_cap"
        ? row.C + row.D < applicable ? "Ready with limitations" : "Blocked"
        : readiness(applicable, row.A, row.C + row.D);
    metricRows.push([name, 518, row.A, row.B, row.C, row.D, row.notApplicable, status]);
  }
  writeFileSync("shadow/marketstack/reports/sec-fundamental-company-coverage.csv", csv(companyRows));
  writeFileSync("shadow/marketstack/reports/sec-fundamental-metric-coverage.csv", csv(metricRows));
  writeFileSync("shadow/marketstack/reports/sec-fundamental-score-comparison.csv", csv(scores));
  writeFileSync("shadow/marketstack/reports/sec-fundamental-data-quality-issues.csv", csv(issues));
  const report = {
    auditVersion: AUDIT_VERSION,
    created: new Date().toISOString(),
    universe: published.universe.length,
    cutoff: CUTOFF,
    publishedAt: published.publishedAt,
    sources: ["SEC company facts cached through the cutoff", "Supabase latest_prices", "sec-debt-mapping-1", "src/data/top-rated.json"],
    annualRevenueFacts: annualRevenue,
    quarterlyRevenueFacts: quarterlyRevenue,
    metrics: Object.fromEntries(metricRows.slice(1).map((row) => [row[0], { verified: row[2], calculableNotEquivalent: row[3], unsupported: row[4], special: row[5], notApplicable: row[6], readiness: row[7] }])),
    companiesWithABlockedInput: blockedCompanies,
    companiesWithAnUnverifiedInput: unverifiedCompanies,
    debtEligible: 89,
    debtUsedByFinancialHealth: approvedUsed,
    debtApprovedButPillarOmitted: approvedOmitted,
    marketCapLimits: { exactCurrent: tally.market_cap.A, shareCountOlderThan120Days: capStale, shareCountNotASingleClass: capShareLimited, freshButDifferent: capDiffers },
    inputs: inputCompare,
    pillars: pillarCompare,
    limitations: [
      "Debt inputs used for a score are limited to the 89 frozen mappings. The specification is not active.",
      `${approvedOmitted} approved debt mappings belong to companies whose Financial Health pillar is omitted.`,
      "Quarterly growth is calculated from discrete quarters. No published quarterly growth is stored, so a quarterly number is not confirmed against a published figure.",
      "A share count older than 120 days can still be the latest common shares. It is not treated as an exact current market cap.",
      "A pillar or headline match is not treated as proof that the inputs match.",
      "Filings after 2026-12-02 are excluded.",
      "A later filed SEC fact can replace the stored fact. The database does not keep a separate snapshot of the replaced value.",
    ],
    blockers: [
      "Do not replace production fundamentals until debt, current ratio, margin, and growth gaps are accepted company by company.",
      "EchoStar still has no validated price, so its market cap cannot be reconstructed.",
      "Share counts more than 120 days old are not current market-cap inputs.",
      "Banks, insurers, and real estate investment trusts keep the existing omitted pillars.",
    ],
  };
  writeFileSync("shadow/marketstack/reports/sec-fundamental-readiness.json", JSON.stringify(report, null, 2));
  const lines = [
    "# SEC fundamental readiness",
    "",
    `Audit ${AUDIT_VERSION}. Universe ${published.universe.length}. Filings after ${CUTOFF} are excluded. Debt uses inactive specification sec-debt-mapping-1.`,
    "",
    `Companies with at least one unsupported or special-case input: ${blockedCompanies}.`,
    `Companies with at least one input that is not fully verified: ${unverifiedCompanies}.`,
    `Approved debt mappings: 89. Used by Financial Health: ${approvedUsed}. Approved but the pillar is omitted: ${approvedOmitted}.`,
    "",
    "Annual revenue facts and quarterly revenue facts are counted separately.",
    "",
    `Annual revenue available: ${annualRevenue}. Quarterly revenue available: ${quarterlyRevenue}.`,
    "",
    ...metricRows.slice(1).map((row) => `- ${row[0]}: verified ${row[2]}, different ${row[3]}, unsupported ${row[4]}, special ${row[5]}, not applicable ${row[6]}. Readiness: ${row[7]}.`),
    "",
    "Input and pillar comparisons count a missing value separately from a different value. A matching pillar score is not a matching input.",
    "",
    `Growth inputs match ${inputCompare.growth.match}, differ ${inputCompare.growth.differs}, missing ${inputCompare.growth.missing}.`,
    `Margin inputs match ${inputCompare.margin.match}, differ ${inputCompare.margin.differs}, missing ${inputCompare.margin.missing}.`,
    `Current-ratio inputs match ${inputCompare.current.match}, differ ${inputCompare.current.differs}, missing ${inputCompare.current.missing}.`,
    `Debt inputs match ${inputCompare.debt.match}, differ ${inputCompare.debt.differs}, missing ${inputCompare.debt.missing}.`,
    `Value multiples match ${inputCompare.value.match}, differ ${inputCompare.value.differs}, missing ${inputCompare.value.missing}.`,
    `Fundamental headlines, without Momentum, match ${pillarCompare.fundamentalHeadline.match}, differ ${pillarCompare.fundamentalHeadline.differs}, missing ${pillarCompare.fundamentalHeadline.missing}.`,
    `Headlines that keep the published Momentum pillar match ${pillarCompare.headlineWithPublishedMomentum.match}, differ ${pillarCompare.headlineWithPublishedMomentum.differs}, missing ${pillarCompare.headlineWithPublishedMomentum.missing}.`,
    `Market cap: exact and current ${tally.market_cap.A}, share count older than 120 days ${capStale}, share count is not a single class ${capShareLimited}, fresh but different ${capDiffers}.`,
    "",
  ];
  writeFileSync("shadow/marketstack/reports/sec-fundamental-readiness.md", lines.join("\n"));
    console.log(JSON.stringify({ annualRevenue, quarterlyRevenue, blockedCompanies, unverifiedCompanies, approvedUsed, approvedOmitted, metrics: report.metrics, inputs: inputCompare, pillars: pillarCompare }, null, 2));
}

main();
