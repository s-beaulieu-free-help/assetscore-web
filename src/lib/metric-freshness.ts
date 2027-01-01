import { classFactCompatibility, type ClassFactCandidate, type SecurityIdentity } from "./security-identity";

export type FreshnessStatus =
  | "CURRENT"
  | "STALE"
  | "MISSING"
  | "CONFLICTING"
  | "WRONG_DIMENSION"
  | "WRONG_CLASS"
  | "INSUFFICIENT_HISTORY"
  | "UNVERIFIED";

export type FreshnessResult = {
  status: FreshnessStatus;
  reason: string;
};

export type FreshnessInput = {
  metric: string;
  concept: string | null;
  value: number | null;
  periodStart?: string | null;
  periodEnd?: string | null;
  filed?: string | null;
  form?: string | null;
  fiscalPeriod?: string | null;
  unit?: string | null;
  dimensions?: string[] | null;
  shareClassIdentifier?: string | null;
  identity?: SecurityIdentity | null;
  latestFiling?: { form: string; reportDate: string | null; filed: string } | null;
  retrievedAt?: string | null;
  requiredPeriodKind?: "annual" | "quarter" | "instant" | "ttm";
  discreteQuarterCount?: number | null;
  conflictingValues?: Array<number | null>;
  latestCompatiblePeriodEnd?: string | null;
};

const ANNUAL_FORMS = new Set(["10-K", "10-K/A", "20-F", "20-F/A", "40-F", "40-F/A"]);
const DAY_MS = 86_400_000;

function daysBetween(later: string, earlier: string) {
  return (Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`)) / DAY_MS;
}

function durationDays(start: string | null | undefined, end: string | null | undefined) {
  if (!start || !end || start === end) return null;
  return daysBetween(end, start);
}

/**
 * Per-metric freshness. A newer filing does not by itself invalidate an older
 * fact that remains the latest completed compatible period.
 */
export function evaluateMetricFreshness(input: FreshnessInput): FreshnessResult {
  if (input.value == null || !Number.isFinite(input.value) || !input.concept) {
    return { status: "MISSING", reason: "required fact is absent from the selected extract" };
  }
  if (input.requiredPeriodKind === "ttm" && (input.discreteQuarterCount ?? 0) < 4) {
    return { status: "INSUFFICIENT_HISTORY", reason: "fewer than four discrete quarters are available" };
  }
  const conflicts = (input.conflictingValues ?? []).filter((value): value is number => value != null && Number.isFinite(value));
  if (conflicts.length > 1 && new Set(conflicts).size > 1) {
    return { status: "CONFLICTING", reason: "compatible observations disagree" };
  }
  if (input.identity) {
    const candidate: ClassFactCandidate = {
      concept: input.concept,
      dimensions: input.dimensions,
      shareClassIdentifier: input.shareClassIdentifier,
      undimensioned: !input.shareClassIdentifier && !(input.dimensions ?? []).length,
    };
    const compatibility = classFactCompatibility(input.identity, candidate);
    if (compatibility.status !== "compatible") {
      return { status: compatibility.status, reason: compatibility.reason };
    }
  }
  if (input.form === "DEF 14A" && input.requiredPeriodKind === "annual") {
    return { status: "UNVERIFIED", reason: "DEF 14A is not authorized as the sole annual source" };
  }
  const span = durationDays(input.periodStart, input.periodEnd);
  if (input.requiredPeriodKind === "annual") {
    if (span != null && span < 280) {
      return { status: "UNVERIFIED", reason: "a quarterly fact is not substituted for an annual fact" };
    }
    if (input.form && !ANNUAL_FORMS.has(input.form) && input.form !== "DEF 14A") {
      return { status: "UNVERIFIED", reason: `form ${input.form} is not an accepted annual source` };
    }
  }
  if (input.requiredPeriodKind === "quarter" && span != null && (span < 70 || span > 120)) {
    return { status: "UNVERIFIED", reason: "period duration is not a discrete quarter" };
  }
  const latestPeriod = input.latestCompatiblePeriodEnd ?? input.latestFiling?.reportDate ?? null;
  if (input.periodEnd && latestPeriod && input.periodEnd < latestPeriod) {
    return { status: "STALE", reason: "selected period is older than the latest compatible reporting period" };
  }
  if (input.requiredPeriodKind === "annual" && input.periodEnd && input.latestFiling?.reportDate && input.periodEnd === input.latestFiling.reportDate) {
    return { status: "CURRENT", reason: "annual fact matches the latest completed annual reporting period" };
  }
  if (!input.periodEnd) {
    return { status: "UNVERIFIED", reason: "reporting period is missing" };
  }
  return { status: "CURRENT", reason: "fact is compatible with the latest available period and dimensions" };
}

export function missingCompanyfactsConcept(concept: string): FreshnessResult {
  return {
    status: "MISSING",
    reason: `${concept} is absent from Companyfacts; absence is not proof that the issuer did not disclose it`,
  };
}
