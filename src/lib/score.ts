import type { PricePoint } from "@/lib/fmp";

export type PillarLabel = "Value" | "Growth" | "Quality" | "Financial Health" | "Momentum";

export type Pillar = {
  label: PillarLabel;
  score: number | null;
  note: string;
  why: string | null;
  omitted?: boolean;
};

export type IndustryGroup = "general" | "bank" | "insurance" | "reit";

export type MethodologyVersion = "1" | "2" | "3" | "4" | "5";

export type UnscoredReason =
  | "incomplete-pillars"
  | "sector-metrics-unavailable"
  | "insufficient-inputs";

export const REQUIRED_PILLARS = ["Value", "Growth", "Quality", "Financial Health", "Momentum"] as const;

export const HEADLINE_SCORE_SUMMARY =
  "AssetScore uses five pillars: Value, Growth, Quality, Financial Health, and Momentum. An overall score is calculated only when all five pillars have sufficient valid inputs. Each pillar has the same weight. Each of those scores is moved 15% of the way toward the middle score of the group. The AssetScore is the rounded average of those adjusted scores. A missing pillar is left unavailable. It is not treated as zero, and its weight is not given to the other pillars.";

export type ScoreInput = {
  price: number;
  pe: number | null;
  revenueGrowth: number | null;
  netMargin: number | null;
  currentRatio: number | null;
  debtToEquity: number | null;
  yearLow: number | null;
  yearHigh: number | null;
  history: PricePoint[];
  sector?: string | null;
  industry?: string | null;
  statementDate?: string | null;
  revenue?: number | null;
  operatingIncome?: number | null;
  eps?: number | null;
  shareholdersEquity?: number | null;
  operatingCashFlow?: number | null;
  cash?: number | null;
  currentLiabilities?: number | null;
  totalDebt?: number | null;
  interestExpense?: number | null;
  exceptionalGainLoss?: number | null;
  inventory?: number | null;
  currentAssets?: number | null;
};

export type ScoreResult = {
  score: number | null;
  band: string | null;
  pillars: Pillar[];
  reasons: string[];
  methodologyVersion: MethodologyVersion;
  industryGroup: IndustryGroup;
  statementDate: string | null;
  unscoredReason: UnscoredReason | null;
  availablePillars: PillarLabel[];
  missingPillars: PillarLabel[];
  coverage: { available: number; required: 5 };
};

const INDUSTRY_OMITTED: Record<Exclude<IndustryGroup, "general">, Partial<Record<PillarLabel, string>>> = {
  bank: {
    Quality:
      "Quality is not scored for banks. Net profit margin is not comparable for a bank, and return on equity was not in the returned data.",
    "Financial Health":
      "Financial Health is not scored for banks. The current ratio and debt-to-equity are not used, and capital ratios were not in the returned data.",
  },
  insurance: {
    Quality:
      "Quality is not scored for insurers. Net profit margin is not used, and underwriting results were not in the returned data.",
    "Financial Health":
      "Financial Health is not scored for insurers. The current ratio and debt-to-equity are not used, and insurance capital measures were not in the returned data.",
  },
  reit: {
    Value:
      "Value is not scored for real estate investment trusts. Trailing price-to-earnings is not used, and funds from operations were not in the returned data.",
    Quality: "Quality is not scored for real estate investment trusts. Net profit margin is not used.",
    "Financial Health":
      "Financial Health is not scored for real estate investment trusts. The current ratio and debt-to-equity are not used.",
  },
};

export function industryGroupFor(sector?: string | null, industry?: string | null): IndustryGroup {
  const industryText = (industry ?? "").toLowerCase();
  const text = `${sector ?? ""} ${industry ?? ""}`.toLowerCase();
  if (/\breit\b|real estate investment trust/.test(text)) return "reit";
  if (industryText.includes("insurance")) return "insurance";
  if (/\bbanks?\b|\bbanking\b|\bthrifts?\b/.test(industryText)) return "bank";
  return "general";
}

export function industryGroupLabel(group: IndustryGroup) {
  if (group === "bank") return "bank";
  if (group === "insurance") return "insurer";
  if (group === "reit") return "real estate investment trust";
  return "operating company";
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function roundScore(value: number) {
  return Math.round(clamp(value, 0, 100));
}

function median(values: number[]) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle];
  return (sorted[middle - 1] + sorted[middle]) / 2;
}

export function headlineScore(values: Array<number | null | undefined>) {
  if (values.length !== REQUIRED_PILLARS.length) return null;
  if (!values.every((value): value is number => typeof value === "number" && Number.isFinite(value))) return null;
  const middle = median(values);
  const adjusted = values.map((score) => score + 0.15 * (middle - score));
  return roundScore(adjusted.reduce((sum, score) => sum + score, 0) / adjusted.length);
}

export function completePillarScores(values: Array<number | null | undefined>) {
  return values.length === REQUIRED_PILLARS.length && values.every((value) => typeof value === "number" && Number.isFinite(value));
}

export function bandFor(score: number) {
  if (score >= 90) return "Exceptional";
  if (score >= 80) return "Strong";
  if (score >= 70) return "Solid";
  if (score >= 60) return "Mixed";
  return "Weak";
}

const SCORE_STEPS = [90, 80, 70, 60, 50, 40, 30, 20, 10, 0] as const;

const SCORE_TEXT = {
  90: "text-score-90",
  80: "text-score-80",
  70: "text-score-70",
  60: "text-score-60",
  50: "text-score-50",
  40: "text-score-40",
  30: "text-score-30",
  20: "text-score-20",
  10: "text-score-10",
  0: "text-score-0",
} as const;

const SCORE_FILL = {
  90: "bg-score-90",
  80: "bg-score-80",
  70: "bg-score-70",
  60: "bg-score-60",
  50: "bg-score-50",
  40: "bg-score-40",
  30: "bg-score-30",
  20: "bg-score-20",
  10: "bg-score-10",
  0: "bg-score-0",
} as const;

export function scoreStep(score: number | null | undefined) {
  if (typeof score !== "number" || !Number.isFinite(score)) return null;
  const bounded = Math.min(100, Math.max(0, score));
  return SCORE_STEPS.find((step) => bounded >= step) ?? 0;
}

export function scoreTextClass(score: number | null | undefined) {
  const step = scoreStep(score);
  return step == null ? "text-muted" : SCORE_TEXT[step];
}

export function scoreFillClass(score: number | null | undefined) {
  const step = scoreStep(score);
  return step == null ? "bg-white/15" : SCORE_FILL[step];
}

function percent(value: number, digits = 1) {
  const scaled = value * 100;
  const sign = scaled > 0 ? "+" : "";
  return `${sign}${scaled.toFixed(digits)}%`;
}

function number(value: number, digits = 1) {
  return value.toFixed(digits);
}

function valueWhy(score: number, pe: number) {
  if (pe <= 0) {
    return `Earnings are negative, so the multiple of ${number(pe)} cannot support a high value reading. It stays at ${score}.`;
  }
  if (score >= 75) {
    return `At ${number(pe)} times earnings, the price still leaves room. Value is a support at ${score}, not the constraint.`;
  }
  if (score >= 50) {
    return `Paying ${number(pe)} times earnings is a middle reading. Value neither rescues the score nor sinks it, and lands at ${score}.`;
  }
  return `The market is paying ${number(pe)} times earnings. That is the expensive part of the profile, and it holds value down at ${score}.`;
}

function operatingLoss(input: ScoreInput) {
  return typeof input.operatingIncome === "number" && Number.isFinite(input.operatingIncome) && input.operatingIncome < 0;
}

function negativeEquity(input: ScoreInput) {
  if (typeof input.shareholdersEquity === "number" && Number.isFinite(input.shareholdersEquity)) {
    return input.shareholdersEquity < 0;
  }
  return typeof input.debtToEquity === "number" && Number.isFinite(input.debtToEquity) && input.debtToEquity < 0;
}

function valueScore(input: ScoreInput): Pillar {
  const pe = input.pe;
  if (pe == null || !Number.isFinite(pe) || pe <= 0) {
    return {
      label: "Value",
      score: null,
      note: "Trailing price-to-earnings is not available. Zero or negative trailing earnings are not treated as a cheap valuation.",
      why: null,
    };
  }
  if (operatingLoss(input)) {
    return {
      label: "Value",
      score: null,
      note: "The trailing price-to-earnings ratio is not used. Operating earnings are negative, so a low multiple is not treated as cheap.",
      why: null,
    };
  }
  const score = roundScore(100 - (pe - 8) * 1.6);
  return {
    label: "Value",
    score,
    note: `Trailing price-to-earnings is ${number(pe)}. A lower multiple scores higher.`,
    why: valueWhy(score, pe),
  };
}

function growthWhy(score: number, growth: number) {
  const pace = percent(growth);
  if (growth < 0) {
    return `Sales moved the wrong way, ${pace} from last year. That decline is why growth is only ${score}.`;
  }
  if (score >= 90) {
    return `Sales accelerated ${pace} from a year ago, fast enough to push growth to ${score}.`;
  }
  return `The top line grew ${pace} versus last year. That pace is respectable, and growth comes out at ${score}.`;
}

function growthScore(growth: number | null): Pillar {
  if (growth == null || !Number.isFinite(growth)) {
    return { label: "Growth", score: null, note: "Year-over-year revenue growth was not returned.", why: null };
  }
  const score = roundScore(50 + growth * 80);
  return {
    label: "Growth",
    score,
    note: `Revenue growth is ${percent(growth)} year over year.`,
    why: growthWhy(score, growth),
  };
}

function qualityWhy(score: number, margin: number) {
  const kept = percent(margin, 1).replace("+", "");
  if (margin < 0) {
    return `The business lost ${kept.replace("-", "")} of revenue. Profitability is the weak point, so quality is ${score}.`;
  }
  if (score >= 85) {
    return `Roughly ${kept} of revenue is retained as profit. That is a wide margin, and quality reflects it at ${score}.`;
  }
  return `Profit takes ${kept} of revenue. Quality treats that as a ${score}, solid without being exceptional.`;
}

function operatingMarginOf(input: ScoreInput) {
  if (
    typeof input.revenue === "number" &&
    input.revenue > 0 &&
    typeof input.operatingIncome === "number" &&
    Number.isFinite(input.operatingIncome)
  ) {
    return input.operatingIncome / input.revenue;
  }
  return null;
}

function materialExceptionalGain(input: ScoreInput) {
  return (
    typeof input.exceptionalGainLoss === "number" &&
    Number.isFinite(input.exceptionalGainLoss) &&
    input.exceptionalGainLoss > 0 &&
    typeof input.revenue === "number" &&
    input.revenue > 0 &&
    input.exceptionalGainLoss / input.revenue >= 0.1
  );
}

function qualityScore(input: ScoreInput): Pillar {
  const margin = input.netMargin;
  const operatingMargin = operatingMarginOf(input);
  const reported =
    margin != null && Number.isFinite(margin) ? ` Reported net margin is ${percent(margin, 1).replace("+", "")}.` : "";
  if (margin != null && Number.isFinite(margin) && margin > 0 && operatingLoss(input) && operatingMargin != null) {
    const score = roundScore(35 + operatingMargin * 140);
    return {
      label: "Quality",
      score,
      note: `Annual operating margin is ${percent(operatingMargin, 1).replace("+", "")}.${reported} The reported net margin is not used, because operating earnings are negative.`,
      why: qualityWhy(score, operatingMargin),
    };
  }
  if (margin != null && Number.isFinite(margin) && margin > 0 && operatingLoss(input)) {
    return {
      label: "Quality",
      score: null,
      note: "The reported net margin is not used, because operating earnings are negative.",
      why: null,
    };
  }
  if (materialExceptionalGain(input) && operatingMargin != null) {
    const score = Math.min(79, roundScore(35 + operatingMargin * 140));
    return {
      label: "Quality",
      score,
      note: `Annual operating margin is ${percent(operatingMargin, 1).replace("+", "")}.${reported} A material debt-extinguishment or similar exceptional gain is identified, so Quality uses operating profitability rather than reported net income.`,
      why: qualityWhy(score, operatingMargin),
    };
  }
  if (margin == null || !Number.isFinite(margin)) {
    return { label: "Quality", score: null, note: "Annual net profit margin was not returned.", why: null };
  }
  const unsupportedCash =
    margin > 0 && typeof input.operatingCashFlow === "number" && Number.isFinite(input.operatingCashFlow) && input.operatingCashFlow < 0;
  const unverifiedHighMargin = margin >= 0.4 && (input.operatingIncome == null || !Number.isFinite(input.operatingIncome));
  let score = roundScore(35 + margin * 140);
  if ((unsupportedCash || unverifiedHighMargin) && score > 79) score = 79;
  const limitation = unsupportedCash
    ? " Operating cash flow is negative, so the reported profit is not treated as cash-supported."
    : unverifiedHighMargin
      ? " Operating income was not available, so a high reported net margin cannot produce an excellent Quality score."
      : "";
  return {
    label: "Quality",
    score,
    note: `Annual net profit margin is ${percent(margin, 1).replace("+", "")}.${limitation}`,
    why: qualityWhy(score, margin),
  };
}

function currentRatioPart(currentRatio: number) {
  return roundScore(Math.min(80, 20 + currentRatio * 40));
}

function liquidityEvidence(input: ScoreInput) {
  if (input.currentRatio != null && Number.isFinite(input.currentRatio)) return true;
  if (
    typeof input.cash === "number" &&
    Number.isFinite(input.cash) &&
    typeof input.currentLiabilities === "number" &&
    input.currentLiabilities > 0
  ) {
    return true;
  }
  return (
    typeof input.currentAssets === "number" &&
    typeof input.inventory === "number" &&
    typeof input.currentLiabilities === "number" &&
    input.currentLiabilities > 0
  );
}

function leverageEvidence(input: ScoreInput) {
  if (negativeEquity(input)) return true;
  if (input.debtToEquity != null && Number.isFinite(input.debtToEquity) && input.debtToEquity >= 0) return true;
  return typeof input.totalDebt === "number" && Number.isFinite(input.totalDebt);
}

function healthScore(input: ScoreInput): Pillar {
  const currentRatio = input.currentRatio;
  const debtToEquity = input.debtToEquity;
  if (!liquidityEvidence(input) || !leverageEvidence(input)) {
    return {
      label: "Financial Health",
      score: null,
      note: "Financial Health needs both a liquidity measure and a leverage measure. One incidental balance-sheet figure is not enough.",
      why: null,
    };
  }
  const parts: number[] = [];
  const bits: string[] = [];
  if (currentRatio != null && Number.isFinite(currentRatio)) {
    parts.push(currentRatioPart(currentRatio));
    bits.push(`current ratio ${number(currentRatio, 2)}`);
  }
  if (
    typeof input.cash === "number" &&
    Number.isFinite(input.cash) &&
    typeof input.currentLiabilities === "number" &&
    input.currentLiabilities > 0
  ) {
    const cashCoverage = input.cash / input.currentLiabilities;
    parts.push(roundScore(Math.min(85, 20 + cashCoverage * 30)));
    bits.push(`unrestricted cash covers current liabilities ${number(cashCoverage, 2)} times`);
  } else if (
    typeof input.currentAssets === "number" &&
    typeof input.inventory === "number" &&
    typeof input.currentLiabilities === "number" &&
    input.currentLiabilities > 0
  ) {
    const quick = (input.currentAssets - input.inventory) / input.currentLiabilities;
    parts.push(roundScore(Math.min(80, 20 + quick * 25)));
    bits.push(`quick ratio ${number(quick, 2)}`);
  }
  const leverageKnown =
    negativeEquity(input) ||
    (debtToEquity != null && Number.isFinite(debtToEquity) && debtToEquity >= 0) ||
    (typeof input.totalDebt === "number" && Number.isFinite(input.totalDebt));
  if (negativeEquity(input)) {
    parts.push(0);
    bits.push("negative shareholders' equity");
  } else if (debtToEquity != null && Number.isFinite(debtToEquity) && debtToEquity >= 0) {
    parts.push(roundScore(88 - debtToEquity * 18));
    bits.push(`debt to equity ${number(debtToEquity, 2)}`);
  } else if (typeof input.totalDebt === "number" && Number.isFinite(input.totalDebt) && input.totalDebt > 0) {
    parts.push(25);
    bits.push(`total debt ${Math.round(input.totalDebt).toLocaleString("en-US")}`);
  } else if (typeof input.totalDebt === "number" && input.totalDebt === 0) {
    parts.push(88);
    bits.push("no reported debt");
  }
  if (typeof input.operatingCashFlow === "number" && Number.isFinite(input.operatingCashFlow)) {
    if (input.operatingCashFlow < 0) {
      const burn =
        typeof input.cash === "number" && input.cash > 0
          ? roundScore(clamp(30 + (input.operatingCashFlow / input.cash) * 25, 0, 40))
          : 12;
      parts.push(burn);
      bits.push("negative operating cash flow");
    } else {
      parts.push(roundScore(Math.min(90, 65 + Math.min(25, input.operatingCashFlow > 0 ? 15 : 0))));
      bits.push("positive operating cash flow");
    }
  }
  if (
    typeof input.interestExpense === "number" &&
    input.interestExpense > 0 &&
    typeof input.operatingIncome === "number" &&
    Number.isFinite(input.operatingIncome)
  ) {
    const coverage = input.operatingIncome / input.interestExpense;
    parts.push(coverage < 1 ? 10 : roundScore(Math.min(90, 40 + coverage * 10)));
    bits.push(`interest coverage ${number(coverage, 2)}`);
  }
  if (parts.length === 0) {
    return {
      label: "Financial Health",
      score: null,
      note: "Current ratio, debt, cash, and operating cash flow were not returned.",
      why: null,
    };
  }
  let score = Math.round(parts.reduce((sum, value) => sum + value, 0) / parts.length);
  if (!leverageKnown) score = Math.min(score, 70);
  if (!(typeof input.operatingCashFlow === "number" && Number.isFinite(input.operatingCashFlow))) score = Math.min(score, 90);
  if (score >= 100 && (!leverageKnown || input.operatingCashFlow == null)) score = 90;
  const coverage =
    currentRatio != null && Number.isFinite(currentRatio)
      ? `short-term assets cover liabilities ${number(currentRatio, 2)} times`
      : null;
  const leverage = negativeEquity(input)
    ? "shareholders' equity is negative, so debt-to-equity is not used as a sign of low debt"
    : debtToEquity != null && Number.isFinite(debtToEquity) && debtToEquity >= 0
      ? `debt is ${number(debtToEquity, 2)} times equity`
      : typeof input.totalDebt === "number"
        ? "long-term debt is included even when debt-to-equity is unavailable"
        : "debt was not returned, so a high current ratio cannot produce a perfect reading";
  const cashFlow =
    typeof input.operatingCashFlow === "number"
      ? input.operatingCashFlow < 0
        ? "operating cash flow is negative"
        : "operating cash flow is positive"
      : "operating cash flow was not returned";
  const picture = [coverage, leverage, cashFlow].filter(Boolean).join(", and ");
  return {
    label: "Financial Health",
    score,
    note: `Latest annual ${bits.join(" and ")}.`,
    why: `The balance sheet reads as follows: ${picture}. Financial health scores ${score} on that mix.`,
  };
}

function momentumScore(input: ScoreInput): Pillar {
  const { price, yearLow, yearHigh, history } = input;
  if (
    yearLow != null &&
    yearHigh != null &&
    Number.isFinite(yearLow) &&
    Number.isFinite(yearHigh) &&
    yearHigh > yearLow
  ) {
    const position = clamp((price - yearLow) / (yearHigh - yearLow), 0, 1);
    const score = roundScore(position * 100);
    const place = Math.round(position * 100);
    const why =
      place >= 70
        ? `The shares are ${place}% of the way up the 52-week span, close to the high. Momentum agrees with that strength at ${score}.`
        : place <= 35
          ? `Most of the past year's range has been given back. The price sits ${place}% of the way up from the low, so momentum is the soft spot at ${score}.`
          : `The price is mid-range for the year, ${place}% of the way from low to high. Momentum is neutral at ${score}.`;
    return {
      label: "Momentum",
      score,
      note: `The price is ${place}% of the way from the 52-week low to the high.`,
      why,
    };
  }

  const earlier = history.length >= 40 ? history[Math.max(0, history.length - 127)] : undefined;
  if (earlier && earlier.price > 0) {
    const change = price / earlier.price - 1;
    const score = roundScore(50 + change * 120);
    return {
      label: "Momentum",
      score,
      note: `The price is ${percent(change)} versus the close on ${earlier.date}.`,
      why: `Compared with the ${earlier.date} close, the shares are ${percent(change)}. That stretch of the chart is what sets momentum at ${score}.`,
    };
  }

  return { label: "Momentum", score: null, note: "A 52-week range was not returned.", why: null };
}

function coverageOf(pillars: Pillar[]) {
  const availablePillars = pillars.filter((pillar) => pillar.score != null).map((pillar) => pillar.label);
  const missingPillars = pillars.filter((pillar) => pillar.score == null).map((pillar) => pillar.label);
  return {
    availablePillars,
    missingPillars,
    coverage: { available: availablePillars.length, required: 5 as const },
  };
}

function unscoredResult(
  input: ScoreInput,
  industryGroup: IndustryGroup,
  pillars: Pillar[],
  reason: UnscoredReason,
  message: string,
): ScoreResult {
  return {
    score: null,
    band: null,
    pillars,
    reasons: [message],
    methodologyVersion: "5",
    industryGroup,
    statementDate: input.statementDate ?? null,
    unscoredReason: reason,
    ...coverageOf(pillars),
  };
}

export function scoreSnapshot(input: ScoreInput): ScoreResult {
  const industryGroup = industryGroupFor(input.sector, input.industry);
  const omissions = industryGroup === "general" ? {} : INDUSTRY_OMITTED[industryGroup];
  const pillars = [
    valueScore(input),
    growthScore(input.revenueGrowth),
    qualityScore(input),
    healthScore(input),
    momentumScore(input),
  ].map((pillar) => {
    const note = omissions[pillar.label];
    if (!note) return pillar;
    return { label: pillar.label, score: null, note, why: null, omitted: true };
  });
  const scored = pillars.filter((pillar): pillar is Pillar & { score: number } => pillar.score != null);
  if (industryGroup !== "general") {
    return unscoredResult(
      input,
      industryGroup,
      pillars,
      "sector-metrics-unavailable",
      "This company stays in the universe, but it is unscored until sector-appropriate metrics are stored. General-company ratios are not used as substitutes.",
    );
  }
  if (scored.length === 0) {
    return unscoredResult(
      input,
      industryGroup,
      pillars,
      "insufficient-inputs",
      "The inputs used for a score were not returned.",
    );
  }
  const pillarScores = pillars.map((pillar) => pillar.score);
  const score = headlineScore(pillarScores);
  if (score == null) {
    return unscoredResult(
      input,
      industryGroup,
      pillars,
      "incomplete-pillars",
      "An overall AssetScore requires all five pillars. Missing pillars are left unavailable. Their weight is not given to the remaining pillars.",
    );
  }
  const band = bandFor(score);
  const strongest = [...scored].sort((left, right) => right.score - left.score)[0];
  const softest = [...scored].sort((left, right) => left.score - right.score)[0];
  const closing =
    strongest.label === softest.label
      ? `The pillars sit close together. The AssetScore is ${score}, which is the ${band} band.`
      : `${strongest.label} carries the result at ${strongest.score}. ${softest.label} is the drag at ${softest.score}. The AssetScore is ${score}, ${band}.`;
  return {
    score,
    band,
    pillars,
    reasons: [...scored.flatMap((pillar) => (pillar.why ? [pillar.why] : [])), closing],
    methodologyVersion: "5",
    industryGroup,
    statementDate: input.statementDate ?? null,
    unscoredReason: null,
    ...coverageOf(pillars),
  };
}
