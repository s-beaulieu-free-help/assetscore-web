import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { conceptFacts, extractFacts, instantSeries, type SecFact } from "./facts";

type Row = Record<string, string>;

const EQUITY = [
  "StockholdersEquity",
  "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest",
  "Equity",
  "EquityAttributableToOwnersOfParent",
];
const CURRENT_DEBT = ["DebtCurrent", "LongTermDebtCurrent", "ShortTermBorrowings"];

function parse(text: string): Row[] {
  const lines = text.trim().split(/\n/);
  const rows: string[][] = [];
  for (const line of lines) {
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
    rows.push(cells);
  }
  const header = rows[0];
  return rows.slice(1).map((cells) => Object.fromEntries(header.map((key, index) => [key, cells[index] ?? ""])));
}

function csvCell(value: string) {
  return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function num(value: string) {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function close(left: number | null, right: number | null) {
  if (left == null || right == null) return false;
  const gap = Math.abs(left - right);
  return gap <= 0.005 || gap <= Math.abs(right) * 0.015;
}

function daysBetween(left: string, right: string) {
  return Math.abs(Date.parse(`${left}T00:00:00Z`) - Date.parse(`${right}T00:00:00Z`)) / 86_400_000;
}

function onDate(facts: SecFact[], name: string, end: string) {
  const found = conceptFacts(facts, [name]);
  if (!found) return null;
  return instantSeries(found.facts).find((row) => row.latest.end === end)?.latest ?? null;
}

function currentEquity(facts: SecFact[]) {
  const series = EQUITY.map((name) => {
    const found = conceptFacts(facts, [name]);
    const rows = found ? instantSeries(found.facts) : [];
    return found && rows.length ? { concept: name, row: rows[0].latest } : null;
  }).filter((item): item is NonNullable<typeof item> => item != null);
  if (!series.length) return null;
  const newest = series.map((item) => item.row.end).sort().at(-1) ?? "";
  const pool = series.filter((item) => daysBetween(item.row.end, newest) <= 120);
  return EQUITY.map((name) => pool.find((item) => item.concept === name)).find((item) => item != null) ?? null;
}

function debtProbe(facts: SecFact[], published: number) {
  const equity = currentEquity(facts);
  if (!equity || equity.row.value === 0) return { equity: equity?.concept ?? "", end: equity?.row.end ?? "", match: "", note: equity ? "equity is zero" : "no current equity fact" };
  const end = equity.row.end;
  const value = (name: string) => onDate(facts, name, end)?.value ?? null;
  const noncurrent = value("LongTermDebtNoncurrent");
  const current = CURRENT_DEBT.map(value).find((item) => item != null) ?? null;
  const currentName = CURRENT_DEBT.find((name) => value(name) != null) ?? "";
  const candidates: Array<[string, number | null]> = [
    ["LongTermDebt", value("LongTermDebt")],
    ["LongTermDebtNoncurrent+" + currentName, noncurrent != null && current != null ? noncurrent + current : null],
    ["LongTermDebtAndCapitalLeaseObligations", value("LongTermDebtAndCapitalLeaseObligations")],
    ["LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities", value("LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities")],
    ["DebtAndCapitalLeaseObligations", value("DebtAndCapitalLeaseObligations")],
    ["DebtLongtermAndShorttermCombinedAmount", value("DebtLongtermAndShorttermCombinedAmount")],
    ["Borrowings", value("Borrowings")],
  ];
  const ratios = candidates
    .filter((item): item is [string, number] => item[1] != null && equity.row.value > 0)
    .map(([name, amount]) => ({ name, ratio: amount / equity.row.value }));
  const hit = ratios.find((item) => close(item.ratio, published));
  const nearZero = Math.abs(published) <= 0.005 && ratios.length === 0;
  return {
    equity: `${equity.concept} ${end}`,
    end,
    match: hit ? `${hit.name} = ${hit.ratio}` : "",
    note: hit ? "another carrying amount matches the published ratio" : nearZero ? "published ratio is about zero and no interest-bearing carrying amount is on the equity date" : ratios.length ? `no tested carrying amount matches; nearest ${ratios.map((item) => `${item.name} ${item.ratio.toFixed(4)}`).slice(0, 3).join("; ")}` : "no interest-bearing carrying amount is on the equity date",
  };
}

function main() {
  const coverage = parse(readFileSync("shadow/sec/reports/universe-coverage.csv", "utf8"));
  if (coverage.length !== 518) throw new Error(`expected 518 rows, found ${coverage.length}`);
  const groups = { general: 0, bank: 0, insurance: 0, reit: 0 };
  for (const row of coverage) groups[row.group as keyof typeof groups] += 1;
  const reitD = coverage.filter((row) => row.group === "reit" && row.status === "D").map((row) => row.symbol);
  const gate = coverage.filter((row) => row.score_gate === "true");
  const gateFail = coverage.filter((row) => row.score_gate !== "true");

  const out: string[][] = [[
    "ticker", "company_name", "industry_group", "industry", "filing_cik", "latest_filing_date",
    "available_pillars", "unavailable_inputs", "figure_agreement", "score_agreement",
    "classification", "explanation", "debt_investigation",
  ]];
  const debtCounts = { examined: 0, alternateMatch: 0, noCarryingAmount: 0, nearZeroNoDebt: 0, negativeEquity: 0, definitionGap: 0 };
  const alternate: string[] = [];

  for (const row of coverage) {
    const ordinary = row.group === "general";
    const growthOn = row.growth_supportable === "true";
    const qualityOn = row.quality_supportable === "true";
    const healthOn = row.health_supportable === "true";
    const qualityOmitted = row.quality_supportable === "omitted";
    const healthOmitted = row.health_supportable === "omitted";
    const available = [
      growthOn ? "Growth" : "",
      qualityOmitted ? "" : qualityOn ? "Quality" : "",
      healthOmitted ? "" : healthOn ? "Health" : "",
    ].filter(Boolean).join("; ");
    const unavailable = [
      growthOn ? "" : "Growth",
      qualityOmitted || qualityOn ? "" : "Quality",
      healthOmitted || healthOn ? "" : "Health",
    ].filter(Boolean).join("; ");
    const figures = [
      figureBit("growth", row.growth_metric_match),
      ordinary ? figureBit("margin", row.margin_metric_match) : "",
      ordinary ? figureBit("current ratio", row.current_ratio_metric_match) : "",
      ordinary ? figureBit("debt to equity", row.debt_metric_match) : "",
    ].filter(Boolean).join("; ");
    const scores = [
      scoreBit("growth", row.growth_score_delta, !qualityOmitted || true),
      qualityOmitted ? "" : scoreBit("quality", row.quality_score_delta, true),
      healthOmitted ? "" : scoreBit("health", row.health_score_delta, true),
      row.headline_effect === "" ? "" : `headline ${row.headline_effect}`,
      `statement gate ${row.score_gate}`,
    ].filter(Boolean).join("; ");

    const publishedDebt = num(row.published_debt);
    const secDebt = num(row.sec_debt);
    const debtDisagrees = ordinary && publishedDebt != null && !close(secDebt, publishedDebt);
    let debtNote = "";
    if (debtDisagrees) {
      debtCounts.examined += 1;
      if (publishedDebt < 0 && (row.health_cause.includes("negative equity") || (secDebt == null && healthOn))) {
        debtCounts.negativeEquity += 1;
        debtNote = "published debt ratio is negative; the current rule scores that half of Health as zero and does not treat the ratio as low debt";
      } else {
        const tree = JSON.parse(readFileSync(path.join("shadow/sec/cache/companyfacts", `${row.cik}.json`), "utf8"));
        const probe = debtProbe(extractFacts(tree, row.symbol), publishedDebt);
        debtNote = `${probe.note}. Equity used: ${probe.equity}.`;
        if (probe.match) {
          debtCounts.alternateMatch += 1;
          alternate.push(`${row.symbol}: ${probe.match}`);
          debtNote = `${probe.match}. This concept is not adopted, because the production ratio remains the delivered field. Equity used: ${probe.equity}.`;
        } else if (probe.note.startsWith("published ratio is about zero")) debtCounts.nearZeroNoDebt += 1;
        else if (probe.note.startsWith("no interest-bearing")) debtCounts.noCarryingAmount += 1;
        else debtCounts.definitionGap += 1;
      }
    }

    const noAnnual = row.latest_annual_form === "";
    const requiredUnavailable = !growthOn || (ordinary && !qualityOn) || (ordinary && !healthOn);
    const growthFigureOk = row.published_growth === "" || row.growth_metric_match === "true";
    const marginFigureOk = !ordinary || row.published_margin === "" || row.margin_metric_match === "true";
    const currentFigureOk = !ordinary || row.published_current === "" || row.current_ratio_metric_match === "true";
    const debtFigureOk = !ordinary || publishedDebt == null || (publishedDebt < 0 && (secDebt == null || secDebt < 0)) || row.debt_metric_match === "true";
    const requiredFiguresDiffer = !growthFigureOk || !marginFigureOk || !currentFigureOk || !debtFigureOk;
    let classification = "A";
    let explanation = "Every required input is present and the figures match the current methodology within 0.005 or 1.5 percent.";
    if (noAnnual || row.cik === "") {
      classification = "D";
      explanation = noAnnual
        ? `The current registrant has no 10-K, 20-F, or 40-F in its submissions list. ${row.registrant}, CIK ${row.cik}.`
        : "No CIK in the SEC ticker file.";
    } else if (requiredUnavailable) {
      classification = "C";
      explanation = `Required input unavailable: ${unavailable}. ${[!growthOn ? row.growth_cause : "", !qualityOmitted && !qualityOn ? row.quality_cause : "", !healthOmitted && !healthOn ? row.health_cause : ""].filter(Boolean).join(" ")}`;
    } else if (requiredFiguresDiffer) {
      classification = "B";
      const differed = [
        growthFigureOk ? "" : "revenue growth",
        marginFigureOk ? "" : "net margin",
        currentFigureOk ? "" : "current ratio",
        debtFigureOk ? "" : "debt to equity",
      ].filter(Boolean).join(", ");
      explanation = `Inputs were calculated. These figures do not match the published inputs: ${differed}. ${debtNote}`.trim();
    } else if (row.taxonomy === "ifrs-full" || (row.currency !== "USD" && row.currency !== "")) {
      explanation = `Figures match. Taxonomy ${row.taxonomy || "unlabeled"}, currency ${row.currency || "unlabeled"}.`;
    }
    if (classification === "A" && debtNote) explanation = `${explanation} ${debtNote}`;

    out.push([
      row.symbol, row.name, row.group, row.industry, row.cik, row.latest_annual_filed,
      available, unavailable, figures, scores, classification, explanation, debtNote,
    ]);
  }

  const counts = { A: 0, B: 0, C: 0, D: 0 };
  const byGroup: Record<string, Record<string, number>> = {};
  for (const row of out.slice(1)) {
    counts[row[10] as "A" | "B" | "C" | "D"] += 1;
    byGroup[row[2]] ??= { A: 0, B: 0, C: 0, D: 0, companies: 0 };
    byGroup[row[2]][row[10]] += 1;
    byGroup[row[2]].companies += 1;
  }
  const summary = {
    rows: coverage.length,
    groups,
    groupSum: Object.values(groups).reduce((sum, value) => sum + value, 0),
    reitStatusD: reitD,
    priorStatusCellsWithoutReitD: 516,
    statementGate: {
      denominator: 518,
      passes: gate.length,
      failures: gateFail.length,
      criteria: "For every statement pillar the methodology scores, the published pillar and the SEC pillar are both empty or both within 2 points. A published pillar with no SEC pillar fails. An SEC pillar with no published pillar fails. If debt is missing and the published Health pillar exists, Health is not scored. Value and Momentum stay on the published pillars. A headline difference above 2 points also fails.",
    },
    classification: counts,
    byGroup,
    debt: debtCounts,
    alternateMatches: alternate,
  };
  writeFileSync("shadow/sec/reports/universe-classification.csv", out.map((row) => row.map(csvCell).join(",")).join("\n") + "\n");
  writeFileSync("shadow/sec/reports/universe-readiness.json", JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

function figureBit(name: string, value: string) {
  if (value === "") return `${name} not compared`;
  return `${name} ${value === "true" ? "matches" : "differs"}`;
}

function scoreBit(name: string, delta: string, include: boolean) {
  if (!include || delta === "") return `${name} score not compared`;
  return `${name} score ${Math.abs(Number(delta)) <= 2 ? "within 2" : "outside 2"} (${delta})`;
}

main();
