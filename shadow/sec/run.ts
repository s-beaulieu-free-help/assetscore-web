import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { secJson } from "./client";
import { compareCompany, reconcilePrior, type PriorRow } from "./compare";
import { extractFacts } from "./facts";
import { calculateMetrics } from "./metrics";
import { selectCompanies, type PublishedRow } from "./select";

type TickerFile = Record<string, { cik_str: number; ticker: string; title: string }>;
type CompanyFacts = { cik?: number; entityName?: string; facts?: Record<string, Record<string, { units?: Record<string, unknown[]> }>> };

function csvCell(value: string | number | boolean | null | undefined) {
  const text = value == null ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function csv(rows: Array<Array<string | number | boolean | null | undefined>>) {
  return rows.map((row) => row.map(csvCell).join(",")).join("\n") + "\n";
}

async function main() {
  const reportDir = path.join(process.cwd(), "shadow", "sec", "reports");
  await mkdir(reportDir, { recursive: true });
  const priorPath = process.env.PRIOR_COMPARISON ?? "C:/Users/Admin/AppData/Local/Temp/edgar-100-summary.json";
  try {
    const prior = JSON.parse(await readFile(priorPath, "utf8")) as { results: PriorRow[] };
    const reconciled = reconcilePrior(prior.results.filter((row) => row.scoreDelta != null || row.symbol));
    await writeFile(path.join(reportDir, "reconciliation-110.json"), JSON.stringify({
      companies: reconciled.companies,
      headlineWithin2: reconciled.headlineWithin2,
      headlineOffBy5OrMore: reconciled.headlineOffBy5OrMore,
      headlineShiftOf3Or4: reconciled.headlineShiftOf3Or4,
      pillarPass: reconciled.pillarPass,
      unchangedHeadline: reconciled.unchangedHeadline,
      additionCheck: reconciled.additionCheck,
    }, null, 2));
    await writeFile(path.join(reportDir, "reconciliation-110.csv"), csv([
      ["symbol", "bucket", "headline_within_2", "headline_off_by_5_or_more", "pillar_pass", "score_delta", "reason"],
      ...reconciled.companiesDetail.map((row) => [row.symbol, row.bucket, row.headlineWithin2, row.headlineOffBy5OrMore, row.pillarPass, row.scoreDelta, row.reason]),
    ]));
  } catch (error) {
    console.error(`prior comparison not rewritten: ${error instanceof Error ? error.message : "missing"}`);
  }

  const dataset = JSON.parse(await readFile(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8")) as { universe: PublishedRow[] };
  const selected = selectCompanies(dataset.universe);
  const tickers = await secJson<TickerFile>("https://www.sec.gov/files/company_tickers.json", "company_tickers.json");
  const cikByTicker = new Map<string, string>();
  for (const row of Object.values(tickers.data)) cikByTicker.set(row.ticker.toUpperCase(), String(row.cik_str).padStart(10, "0"));

  const quality: string[] = [];
  const companyRows: Array<Array<string | number | boolean | null>> = [[
    "symbol", "bucket", "industry_group", "cik", "reliable", "stored_score", "shadow_score", "headline_effect", "reasons",
  ]];
  const metricRows: Array<Array<string | number | boolean | null>> = [[
    "symbol", "metric", "published_value", "sec_accepted", "sec_reported", "unit", "currency", "period_start", "period_end", "filed", "form", "accession", "taxonomy", "concept", "method", "reliable", "reason",
  ]];
  let requests = tickers.fromCache ? 0 : 1;
  for (const company of selected) {
    const cik = cikByTicker.get(company.row.symbol);
    if (!cik) {
      quality.push(`${company.row.symbol}: no CIK in the SEC ticker file`);
      companyRows.push([company.row.symbol, company.bucket, company.industryGroup, "", false, company.row.score, "", "", "no CIK"]);
      continue;
    }
    try {
      const submissions = await secJson(`https://data.sec.gov/submissions/CIK${cik}.json`, path.join("submissions", `${cik}.json`));
      const facts = await secJson<CompanyFacts>(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, path.join("companyfacts", `${cik}.json`));
      if (!submissions.fromCache) requests += 1;
      if (!facts.fromCache) requests += 1;
      const extracted = extractFacts(facts.data, company.row.symbol);
      const metrics = calculateMetrics(extracted, company.industryGroup);
      const comparison = compareCompany(company.row, company.bucket, company.industryGroup, metrics);
      if (!comparison.reliable) quality.push(`${company.row.symbol}: ${comparison.reasons.join(" | ")}`);
      companyRows.push([
        company.row.symbol, company.bucket, company.industryGroup, cik, comparison.reliable,
        comparison.storedScore, comparison.shadowScore, comparison.headlineEffect, comparison.reasons.join(" | "),
      ]);
      const published: Record<string, number | null> = {
        revenue_growth: company.row.revenueGrowth,
        net_margin: company.row.netMargin,
        current_ratio: company.row.currentRatio,
        debt_to_equity: company.row.debtToEquity,
      };
      for (const metric of metrics) {
        metricRows.push([
          company.row.symbol, metric.metric, published[metric.metric] ?? "", metric.accepted, metric.reported, metric.unit,
          metric.currency, metric.start, metric.end, metric.filed, metric.form, metric.accession, metric.taxonomy,
          metric.concept, metric.method, metric.reliable, metric.reason,
        ]);
      }
      console.error(`${company.row.symbol} ${comparison.reliable ? "match" : "review"} ${comparison.headlineEffect ?? ""}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "fetch failed";
      quality.push(`${company.row.symbol}: ${message}`);
      companyRows.push([company.row.symbol, company.bucket, company.industryGroup, cik, false, company.row.score, "", "", message]);
    }
  }
  await writeFile(path.join(reportDir, "company-comparison.csv"), csv(companyRows));
  await writeFile(path.join(reportDir, "metric-comparison.csv"), csv(metricRows));
  await writeFile(path.join(reportDir, "quality.log"), quality.join("\n") + "\n");
  const reliable = companyRows.slice(1).filter((row) => row[4] === true).length;
  const summary = {
    companies: selected.length,
    reliable,
    review: selected.length - reliable,
    secRequestsThisRun: requests,
    estimatedMonthlyCostUsd: 0,
  };
  await writeFile(path.join(reportDir, "summary.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "shadow run failed");
  process.exitCode = 1;
});
