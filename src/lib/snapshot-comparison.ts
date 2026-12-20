import {
  fieldEligibility,
  historyEligibility,
  latestPriceEligibility,
  type Gate,
} from "@/lib/data-eligibility";
import type { FmpSnapshot } from "@/lib/fmp";
import { scoreSnapshot, type Pillar, type PillarLabel, type ScoreResult } from "@/lib/score";

export type DiffKind = "match" | "differs" | "missing-fmp" | "missing-validated" | "both-missing";

export type DiffCause =
  | "none"
  | "price-timing"
  | "reporting-period"
  | "definition"
  | "missing-sec-fact"
  | "eligibility"
  | "industry-omission"
  | "blocked-history"
  | "mapping-or-calculation"
  | "unknown";

export type FieldDiff = {
  field: string;
  fmp: number | null;
  validated: number | null;
  kind: DiffKind;
  absoluteGap: number | null;
  relativeGap: number | null;
  cause: DiffCause;
  note: string;
};

export type PillarDiff = {
  label: PillarLabel;
  fmp: number | null;
  validated: number | null;
  fmpOmitted: boolean;
  validatedOmitted: boolean;
  kind: DiffKind;
  cause: DiffCause;
  note: string;
};

export type EligibilitySummary = {
  latestPrice: Gate;
  history: Gate;
  revenueGrowth: Gate;
  netMargin: Gate;
  currentRatio: Gate;
  debtToEquity: Gate;
  sharesOutstanding: Gate;
};

export type SnapshotComparison = {
  ticker: string;
  category: string;
  eligibility: EligibilitySummary;
  fields: FieldDiff[];
  pillars: PillarDiff[];
  finalScore: {
    fmp: number | null;
    validated: number | null;
    kind: DiffKind;
    cause: DiffCause;
    note: string;
  };
  fmpStatementDate: string | null;
  validatedStatementDate: string | null;
  critical: string[];
};

export type ComparisonSample = {
  ticker: string;
  category: string;
};

/** Representative ~30-ticker sample for side-by-side validation. */
export const COMPARISON_SAMPLE: ComparisonSample[] = [
  { ticker: "AAPL", category: "large-tech" },
  { ticker: "MSFT", category: "large-tech" },
  { ticker: "GOOGL", category: "large-tech" },
  { ticker: "AMZN", category: "large-tech" },
  { ticker: "META", category: "large-tech" },
  { ticker: "NVDA", category: "large-tech" },
  { ticker: "NFLX", category: "large-tech" },
  { ticker: "TSLA", category: "large-tech" },
  { ticker: "JPM", category: "financial" },
  { ticker: "BAC", category: "financial" },
  { ticker: "WFC", category: "financial" },
  { ticker: "GS", category: "financial" },
  { ticker: "BNY", category: "financial-blocked-history" },
  { ticker: "O", category: "reit" },
  { ticker: "SPG", category: "reit" },
  { ticker: "PLD", category: "reit" },
  { ticker: "AMT", category: "reit" },
  { ticker: "MET", category: "insurance" },
  { ticker: "AIG", category: "insurance" },
  { ticker: "PRU", category: "insurance" },
  { ticker: "ALL", category: "insurance" },
  { ticker: "BA", category: "negative-or-stressed-earnings" },
  { ticker: "PFE", category: "negative-or-stressed-earnings" },
  { ticker: "ABBV", category: "debt-definition-mismatch" },
  { ticker: "FDX", category: "blocked-history" },
  { ticker: "HON", category: "blocked-history" },
  { ticker: "RTX", category: "blocked-history" },
  { ticker: "SPGI", category: "blocked-history" },
  { ticker: "MNST", category: "blocked-history" },
  { ticker: "UBER", category: "growth-name" },
];

const PRICE_ABS = 0.05;
const PRICE_REL = 0.005;
const RATIO_ABS = 0.005;
const RATIO_REL = 0.015;
const SCORE_ABS = 0;

export function classifyNumeric(
  fmp: number | null | undefined,
  validated: number | null | undefined,
  absolute = RATIO_ABS,
  relative = RATIO_REL,
): { kind: DiffKind; absoluteGap: number | null; relativeGap: number | null } {
  const left = fmp == null || !Number.isFinite(fmp) ? null : fmp;
  const right = validated == null || !Number.isFinite(validated) ? null : validated;
  if (left == null && right == null) return { kind: "both-missing", absoluteGap: null, relativeGap: null };
  if (left == null) return { kind: "missing-fmp", absoluteGap: null, relativeGap: null };
  if (right == null) return { kind: "missing-validated", absoluteGap: null, relativeGap: null };
  const absoluteGap = Math.abs(left - right);
  const relativeGap = right === 0 ? (left === 0 ? 0 : null) : absoluteGap / Math.abs(right);
  if (absoluteGap <= absolute || (relativeGap != null && relativeGap <= relative)) {
    return { kind: "match", absoluteGap, relativeGap };
  }
  return { kind: "differs", absoluteGap, relativeGap };
}

function operatingMargin(snapshot: FmpSnapshot): number | null {
  if (snapshot.revenue == null || snapshot.operatingIncome == null) return null;
  if (!Number.isFinite(snapshot.revenue) || snapshot.revenue === 0) return null;
  if (!Number.isFinite(snapshot.operatingIncome)) return null;
  return snapshot.operatingIncome / snapshot.revenue;
}

function eligibilityFor(ticker: string): EligibilitySummary {
  return {
    latestPrice: latestPriceEligibility(ticker),
    history: historyEligibility(ticker),
    revenueGrowth: fieldEligibility(ticker, "revenue_growth"),
    netMargin: fieldEligibility(ticker, "net_margin"),
    currentRatio: fieldEligibility(ticker, "current_ratio"),
    debtToEquity: fieldEligibility(ticker, "debt_to_equity"),
    sharesOutstanding: fieldEligibility(ticker, "shares_outstanding"),
  };
}

function causeForField(
  field: string,
  kind: DiffKind,
  eligibility: EligibilitySummary,
  fmp: FmpSnapshot,
  validated: FmpSnapshot,
): { cause: DiffCause; note: string } {
  if (kind === "match" || kind === "both-missing") return { cause: "none", note: "No material difference." };

  if (field === "price" || field === "change") {
    if (kind === "missing-validated" && eligibility.latestPrice !== "SAFE" && eligibility.latestPrice !== "LIMITED") {
      return { cause: "eligibility", note: `Latest-price gate is ${eligibility.latestPrice}.` };
    }
    if (kind === "differs") {
      return { cause: "price-timing", note: "Closes may reflect different sessions or delayed Marketstack updates." };
    }
  }

  if (field === "yearLow" || field === "yearHigh" || field === "historyPoints") {
    if (eligibility.history === "BLOCKED") {
      return { cause: "blocked-history", note: "Validated history is cleared by the blocked-history gate." };
    }
    if (kind === "missing-validated") {
      return { cause: "missing-sec-fact", note: "Validated range/history unavailable after gates." };
    }
    if (kind === "differs") {
      return { cause: "price-timing", note: "52-week window or bar set differs between sources." };
    }
  }

  if (field === "debtToEquity") {
    if (eligibility.debtToEquity !== "SAFE") {
      return {
        cause: "eligibility",
        note: `Debt gate is ${eligibility.debtToEquity}; unapproved mappings stay excluded.`,
      };
    }
    if (kind === "differs") {
      return { cause: "definition", note: "Debt definitions often differ between FMP ratios and SEC constructs." };
    }
  }

  if (field === "currentRatio" && eligibility.currentRatio !== "SAFE") {
    return { cause: "eligibility", note: `Current-ratio gate is ${eligibility.currentRatio}.` };
  }

  if (field === "revenueGrowth" && eligibility.revenueGrowth !== "SAFE") {
    return { cause: "eligibility", note: `Revenue-growth gate is ${eligibility.revenueGrowth}.` };
  }

  if (field === "netMargin" && eligibility.netMargin !== "SAFE") {
    return { cause: "eligibility", note: `Net-margin gate is ${eligibility.netMargin}.` };
  }

  if (
    kind === "missing-validated" &&
    ["revenue", "revenueGrowth", "netMargin", "operatingIncome", "operatingMargin", "eps", "pe", "currentRatio", "debtToEquity"].includes(
      field,
    )
  ) {
    return { cause: "missing-sec-fact", note: "Validated adapter has no eligible SEC metric for this field." };
  }

  if (
    kind === "differs" &&
    fmp.statementDate &&
    validated.statementDate &&
    fmp.statementDate !== validated.statementDate &&
    ["revenue", "revenueGrowth", "netMargin", "operatingIncome", "operatingMargin", "eps", "pe", "currentRatio", "debtToEquity"].includes(
      field,
    )
  ) {
    return {
      cause: "reporting-period",
      note: `Statement dates differ (FMP ${fmp.statementDate} vs validated ${validated.statementDate}).`,
    };
  }

  if (kind === "differs" && ["revenueGrowth", "netMargin", "currentRatio", "pe", "eps", "operatingMargin"].includes(field)) {
    return { cause: "definition", note: "Sources may use different accounting constructs or trailing windows." };
  }

  if (kind === "differs") {
    return { cause: "mapping-or-calculation", note: "Residual numeric gap after period and eligibility checks." };
  }

  if (kind === "missing-fmp") {
    return { cause: "unknown", note: "FMP did not return this field." };
  }

  return { cause: "unknown", note: "Unclassified difference." };
}

function fieldDiff(
  field: string,
  fmpValue: number | null,
  validatedValue: number | null,
  eligibility: EligibilitySummary,
  fmp: FmpSnapshot,
  validated: FmpSnapshot,
  absolute?: number,
  relative?: number,
): FieldDiff {
  const classified = classifyNumeric(fmpValue, validatedValue, absolute, relative);
  const { cause, note } = causeForField(field, classified.kind, eligibility, fmp, validated);
  return {
    field,
    fmp: fmpValue,
    validated: validatedValue,
    kind: classified.kind,
    absoluteGap: classified.absoluteGap,
    relativeGap: classified.relativeGap,
    cause,
    note,
  };
}

function pillarLookup(pillars: Pillar[], label: PillarLabel): Pillar | undefined {
  return pillars.find((pillar) => pillar.label === label);
}

function pillarDiff(
  label: PillarLabel,
  fmpScore: ScoreResult,
  validatedScore: ScoreResult,
  eligibility: EligibilitySummary,
): PillarDiff {
  const left = pillarLookup(fmpScore.pillars, label);
  const right = pillarLookup(validatedScore.pillars, label);
  const fmpValue = left?.score ?? null;
  const validatedValue = right?.score ?? null;
  const classified = classifyNumeric(fmpValue, validatedValue, SCORE_ABS, 0);
  let cause: DiffCause = "none";
  let note = "No material difference.";

  if (classified.kind === "match" || classified.kind === "both-missing") {
    // keep defaults
  } else if (left?.omitted || right?.omitted) {
    cause = "industry-omission";
    note = "Industry rules omit this pillar for one or both snapshots.";
  } else if (label === "Momentum" && eligibility.history === "BLOCKED") {
    cause = "blocked-history";
    note = "Validated Momentum has no history under the blocked-history gate.";
  } else if (label === "Financial Health" && eligibility.debtToEquity !== "SAFE" && eligibility.currentRatio !== "SAFE") {
    cause = "eligibility";
    note = "Health inputs are gated out on the validated path.";
  } else if (classified.kind === "missing-validated") {
    cause = "missing-sec-fact";
    note = "Validated pillar omitted because required inputs were null after gates.";
  } else if (classified.kind === "differs") {
    cause = "mapping-or-calculation";
    note = "Pillar inputs differ between sources; formulas are unchanged.";
  } else if (classified.kind === "missing-fmp") {
    cause = "unknown";
    note = "FMP pillar was omitted or null.";
  }

  return {
    label,
    fmp: fmpValue,
    validated: validatedValue,
    fmpOmitted: Boolean(left?.omitted),
    validatedOmitted: Boolean(right?.omitted),
    kind: classified.kind,
    cause,
    note,
  };
}

function criticalFindings(comparison: Omit<SnapshotComparison, "critical">): string[] {
  const findings: string[] = [];
  const price = comparison.fields.find((field) => field.field === "price");
  if (price && price.kind === "differs" && (price.relativeGap ?? 0) > 0.02) {
    findings.push("Latest price differs by more than 2%.");
  }
  if (comparison.finalScore.kind === "differs") {
    findings.push(
      `Final AssetScore differs (FMP ${comparison.finalScore.fmp} vs validated ${comparison.finalScore.validated}).`,
    );
  }
  for (const pillar of comparison.pillars) {
    if (pillar.kind === "differs" && pillar.fmp != null && pillar.validated != null && Math.abs(pillar.fmp - pillar.validated) >= 15) {
      findings.push(`${pillar.label} differs by ${Math.abs(pillar.fmp - pillar.validated)} points.`);
    }
  }
  const debt = comparison.fields.find((field) => field.field === "debtToEquity");
  if (debt && debt.kind === "differs" && debt.cause === "definition") {
    findings.push("Debt-to-equity differs under likely definition mismatch.");
  }
  return findings;
}

/**
 * Side-by-side comparison of an FMP snapshot and a validated snapshot.
 * Score formulas are invoked unchanged via scoreSnapshot.
 */
export function compareSnapshots(
  ticker: string,
  category: string,
  fmp: FmpSnapshot,
  validated: FmpSnapshot,
): SnapshotComparison {
  const eligibility = eligibilityFor(ticker);
  const fmpScore = scoreSnapshot({ ...fmp });
  const validatedScore = scoreSnapshot({ ...validated });

  const fields: FieldDiff[] = [
    fieldDiff("price", fmp.price, validated.price, eligibility, fmp, validated, PRICE_ABS, PRICE_REL),
    fieldDiff("revenue", fmp.revenue, validated.revenue, eligibility, fmp, validated),
    fieldDiff("revenueGrowth", fmp.revenueGrowth, validated.revenueGrowth, eligibility, fmp, validated),
    fieldDiff("operatingIncome", fmp.operatingIncome, validated.operatingIncome, eligibility, fmp, validated),
    fieldDiff("operatingMargin", operatingMargin(fmp), operatingMargin(validated), eligibility, fmp, validated),
    fieldDiff("eps", fmp.eps, validated.eps, eligibility, fmp, validated),
    fieldDiff("pe", fmp.pe, validated.pe, eligibility, fmp, validated, 0.05, 0.015),
    fieldDiff("currentRatio", fmp.currentRatio, validated.currentRatio, eligibility, fmp, validated),
    fieldDiff("debtToEquity", fmp.debtToEquity, validated.debtToEquity, eligibility, fmp, validated),
    fieldDiff("yearLow", fmp.yearLow, validated.yearLow, eligibility, fmp, validated, PRICE_ABS, PRICE_REL),
    fieldDiff("yearHigh", fmp.yearHigh, validated.yearHigh, eligibility, fmp, validated, PRICE_ABS, PRICE_REL),
    fieldDiff("historyPoints", fmp.history.length, validated.history.length, eligibility, fmp, validated, 0, 0),
  ];

  const pillars = (["Value", "Growth", "Quality", "Financial Health", "Momentum"] as PillarLabel[]).map((label) =>
    pillarDiff(label, fmpScore, validatedScore, eligibility),
  );

  const finalClassified = classifyNumeric(fmpScore.score, validatedScore.score, SCORE_ABS, 0);
  let finalCause: DiffCause = "none";
  let finalNote = "No material difference.";
  if (finalClassified.kind === "differs") {
    finalCause = "mapping-or-calculation";
    finalNote = "Headline differs because one or more pillar inputs differ; formulas are unchanged.";
  } else if (finalClassified.kind === "missing-validated") {
    finalCause = "missing-sec-fact";
    finalNote = "Validated headline unavailable after omissions/gates.";
  } else if (finalClassified.kind === "missing-fmp") {
    finalCause = "unknown";
    finalNote = "FMP headline unavailable.";
  } else if (finalClassified.kind === "both-missing") {
    finalCause = "none";
    finalNote = "Both headlines omitted.";
  }

  const draft: Omit<SnapshotComparison, "critical"> = {
    ticker,
    category,
    eligibility,
    fields,
    pillars,
    finalScore: {
      fmp: fmpScore.score,
      validated: validatedScore.score,
      kind: finalClassified.kind,
      cause: finalCause,
      note: finalNote,
    },
    fmpStatementDate: fmp.statementDate,
    validatedStatementDate: validated.statementDate,
  };

  return { ...draft, critical: criticalFindings(draft) };
}

export function summarizeComparisons(rows: SnapshotComparison[]) {
  const fieldKinds: Record<DiffKind, number> = {
    match: 0,
    differs: 0,
    "missing-fmp": 0,
    "missing-validated": 0,
    "both-missing": 0,
  };
  const causes: Record<string, number> = {};
  let criticalTickers = 0;
  let finalMatches = 0;
  let finalDiffers = 0;

  for (const row of rows) {
    if (row.critical.length) criticalTickers += 1;
    if (row.finalScore.kind === "match") finalMatches += 1;
    if (row.finalScore.kind === "differs") finalDiffers += 1;
    for (const field of row.fields) {
      fieldKinds[field.kind] += 1;
      if (field.kind !== "match" && field.kind !== "both-missing") {
        causes[field.cause] = (causes[field.cause] ?? 0) + 1;
      }
    }
  }

  return {
    tickerCount: rows.length,
    finalMatches,
    finalDiffers,
    criticalTickers,
    fieldKinds,
    causes,
  };
}

export function renderComparisonMarkdown(rows: SnapshotComparison[]): string {
  const summary = summarizeComparisons(rows);
  const lines: string[] = [
    "# FMP vs validated snapshot comparison",
    "",
    `Tickers: ${summary.tickerCount}`,
    `Final score matches: ${summary.finalMatches}`,
    `Final score differs: ${summary.finalDiffers}`,
    `Tickers with critical flags: ${summary.criticalTickers}`,
    "",
    "## Field outcome counts",
    "",
    ...Object.entries(summary.fieldKinds).map(([kind, count]) => `- ${kind}: ${count}`),
    "",
    "## Difference cause counts",
    "",
    ...Object.entries(summary.causes).map(([cause, count]) => `- ${cause}: ${count}`),
    "",
  ];

  for (const row of rows) {
    lines.push(`## ${row.ticker} (${row.category})`);
    lines.push("");
    lines.push(
      `Eligibility: latest=${row.eligibility.latestPrice}, history=${row.eligibility.history}, growth=${row.eligibility.revenueGrowth}, margin=${row.eligibility.netMargin}, current=${row.eligibility.currentRatio}, debt=${row.eligibility.debtToEquity}`,
    );
    lines.push(`Statement dates: FMP ${row.fmpStatementDate ?? "—"} | validated ${row.validatedStatementDate ?? "—"}`);
    lines.push(
      `Final AssetScore: FMP ${row.finalScore.fmp ?? "—"} | validated ${row.finalScore.validated ?? "—"} | ${row.finalScore.kind} (${row.finalScore.cause})`,
    );
    if (row.critical.length) {
      lines.push(`Critical: ${row.critical.join(" ")}`);
    }
    lines.push("");
    lines.push("| Field | FMP | Validated | Kind | Cause | Note |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const field of row.fields) {
      lines.push(
        `| ${field.field} | ${field.fmp ?? "—"} | ${field.validated ?? "—"} | ${field.kind} | ${field.cause} | ${field.note} |`,
      );
    }
    lines.push("");
    lines.push("| Pillar | FMP | Validated | Kind | Cause | Note |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const pillar of row.pillars) {
      lines.push(
        `| ${pillar.label} | ${pillar.fmp ?? "—"} | ${pillar.validated ?? "—"} | ${pillar.kind} | ${pillar.cause} | ${pillar.note} |`,
      );
    }
    lines.push("");
  }

  lines.push("## Suitability note");
  lines.push("");
  lines.push(
    "Validated adapter remains preview-only. Prefer validated values when eligibility is SAFE and definitions align; prefer FMP (or omit) when validated is gated, missing, or definition-mismatched. Production default stays FMP.",
  );
  lines.push("");
  return lines.join("\n");
}
