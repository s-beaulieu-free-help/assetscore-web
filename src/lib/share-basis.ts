export type ConfirmedSplit = {
  date: string;
  factor: number;
};

export type BasisFact = {
  concept: string;
  value: number | null;
  validation_status: string;
  period_end: string;
  filed?: string | null;
  method?: string | null;
  limitation?: string | null;
};

const ALREADY_ADJUSTED = /split-adjusted|post-split basis|current share basis/i;

export function alreadyOnCurrentShareBasis(limitation: string | null | undefined): boolean {
  return Boolean(limitation && ALREADY_ADJUSTED.test(limitation));
}

export function confirmedSplitEvents(
  actions: Array<{ date: string; factor: number | null }>,
  decisions: Array<{ publishedDate: string; action: string }> = [],
): ConfirmedSplit[] {
  const blocked = new Set(
    decisions.filter((decision) => decision.action === "ambiguous" || decision.action === "ignored").map((decision) => decision.publishedDate),
  );
  return actions
    .filter((action) => action.factor != null && Number.isFinite(action.factor) && action.factor > 0 && action.factor !== 1)
    .filter((action) => (action.factor as number) >= 1.15 || (action.factor as number) <= 0.87)
    .filter((action) => !blocked.has(action.date))
    .map((action) => ({ date: action.date, factor: action.factor as number }))
    .sort((left, right) => left.date.localeCompare(right.date));
}

/** Cumulative split factor for events that became effective after the filing date. */
export function splitFactorAfterFiling(filed: string | null | undefined, splits: ConfirmedSplit[]): number | null {
  if (!splits.length) return 1;
  if (!filed) return null;
  return splits.filter((split) => filed < split.date).reduce((product, split) => product * split.factor, 1);
}

export function adjustPerShareValue(
  value: number,
  filed: string | null | undefined,
  splits: ConfirmedSplit[],
  limitation?: string | null,
): number | null {
  if (!Number.isFinite(value)) return null;
  if (alreadyOnCurrentShareBasis(limitation)) return value;
  const factor = splitFactorAfterFiling(filed, splits);
  if (factor == null || factor === 0) return null;
  return value / factor;
}

export function adjustShareCount(
  value: number,
  filed: string | null | undefined,
  splits: ConfirmedSplit[],
  limitation?: string | null,
): number | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  if (alreadyOnCurrentShareBasis(limitation)) return value;
  const factor = splitFactorAfterFiling(filed, splits);
  if (factor == null) return null;
  return value * factor;
}

function conceptName(concept: string) {
  return concept.replace(/^metric:/, "");
}

function discreteEpsQuarters(facts: BasisFact[]): BasisFact[] {
  const rows = facts.filter((fact) => {
    if (conceptName(fact.concept) !== "EarningsPerShareDiluted") return false;
    if (fact.validation_status !== "valid" || fact.value == null || !Number.isFinite(fact.value)) return false;
    const method = fact.method ?? "";
    return method !== "annual_fact" && method !== "annual";
  });
  const byPeriod = new Map<string, BasisFact>();
  for (const row of rows) {
    const prior = byPeriod.get(row.period_end);
    if (!prior || String(row.filed ?? "") >= String(prior.filed ?? "")) byPeriod.set(row.period_end, row);
  }
  return [...byPeriod.values()].sort((left, right) => right.period_end.localeCompare(left.period_end)).slice(0, 4);
}

export type NormalizedPerShare = {
  eps: number | null;
  shares: number | null;
  epsBasis: "reported" | "split-adjusted" | "unavailable";
  reason: string;
};

/**
 * Places trailing EPS and shares outstanding on the current share basis.
 * Statement totals are not inputs and are never rewritten here.
 */
export function normalizePerShareMetrics(facts: BasisFact[], splits: ConfirmedSplit[]): NormalizedPerShare {
  const epsRow = latestMetric(facts, "ttm_diluted_eps");
  const shareRow = latestMetric(facts, "shares_outstanding");
  const quarters = discreteEpsQuarters(facts);

  let eps: number | null = null;
  let epsBasis: NormalizedPerShare["epsBasis"] = "unavailable";
  let reason = "trailing EPS is unavailable";

  if (quarters.length === 4) {
    const adjusted = quarters.map((quarter) => adjustPerShareValue(quarter.value as number, quarter.filed, splits, quarter.limitation));
    if (adjusted.some((value) => value == null)) {
      reason = "quarterly EPS share basis cannot be established after a confirmed split";
    } else {
      const periods = new Set(quarters.map((quarter) => quarter.period_end));
      if (periods.size !== 4) {
        reason = "trailing EPS quarters are not four distinct periods";
      } else {
        eps = adjusted.reduce<number>((sum, value) => sum + (value as number), 0);
        const changed = quarters.some((quarter, index) => adjusted[index] !== quarter.value);
        epsBasis = changed ? "split-adjusted" : "reported";
        reason = changed
          ? "four discrete quarters reconstructed on the current share basis"
          : "four reported quarters already on the current share basis";
      }
    }
  } else if (epsRow?.value != null) {
    const adjusted = adjustPerShareValue(epsRow.value, epsRow.filed, splits, epsRow.limitation);
    if (adjusted == null) {
      reason = "trailing EPS share basis cannot be established after a confirmed split";
    } else {
      eps = adjusted;
      epsBasis = adjusted === epsRow.value ? "reported" : "split-adjusted";
      reason = epsBasis === "split-adjusted" ? "stored trailing EPS placed on the current share basis" : "stored trailing EPS accepted";
    }
  }

  let shares: number | null = null;
  if (shareRow?.value != null) {
    shares = adjustShareCount(shareRow.value, shareRow.filed, splits, shareRow.limitation);
  }

  return { eps, shares, epsBasis, reason };
}

function latestMetric(facts: BasisFact[], name: string): BasisFact | null {
  const matches = facts
    .filter((fact) => conceptName(fact.concept) === name && fact.period_end)
    .sort((left, right) => right.period_end.localeCompare(left.period_end));
  const latestPeriod = matches[0]?.period_end;
  if (!latestPeriod) return null;
  return (
    matches.find(
      (fact) => fact.period_end === latestPeriod && fact.validation_status === "valid" && fact.value != null && Number.isFinite(fact.value),
    ) ?? null
  );
}
