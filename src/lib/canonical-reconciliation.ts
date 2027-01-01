import { extractFacts, type SecFact } from "../../shadow/sec/facts";
import { alternateConcepts, approvedConcepts, conceptRule, isIssuerExtension, REVENUE_CONCEPTS } from "./concept-precedence";
import {
  isAnnualDuration,
  isInstantContext,
  isPrimaryAnnualForm,
  isProxyForm,
  isQuarterDuration,
  isQuarterlyForm,
} from "./filing-form-policy";
import { observationContinuityDecision } from "./issuer-succession";
import { classFactCompatibility, companyfactsCikMatchesIssuer, filingObservationMatchesIssuer, isClassDependentConcept, normalizeCik, type SecurityIdentity } from "./security-identity";
import type { FilingObservation } from "./xbrl-observation";

export type ReconciliationStatus =
  | "ACCEPTED"
  | "STALE"
  | "MISSING"
  | "CONFLICTING"
  | "WRONG_PERIOD"
  | "WRONG_DIMENSION"
  | "WRONG_CLASS"
  | "UNSUPPORTED_CONCEPT"
  | "UNAPPROVED_EQUIVALENCE"
  | "INSUFFICIENT_HISTORY"
  | "REVIEW_REQUIRED";

export type ReconciliationSource = "companyfacts" | "filing";

export type CanonicalObservation = {
  source: ReconciliationSource;
  namespace: string;
  concept: string;
  value: number | null;
  unit: string | null;
  scale: number | null;
  periodStart: string | null;
  periodEnd: string | null;
  instant: string | null;
  form: string | null;
  filed: string | null;
  accession: string | null;
  fiscalPeriod: string | null;
  dimensions: string[];
  comparative: boolean;
  entityCik: string | null;
};

export type RejectedAlternative = {
  observation: CanonicalObservation;
  status: ReconciliationStatus;
  reason: string;
};

export type CanonicalReconciliationResult = {
  identity: SecurityIdentity | null;
  metric: string;
  selected: CanonicalObservation | null;
  namespace: string | null;
  concept: string | null;
  source: ReconciliationSource | null;
  accession: string | null;
  filingDate: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  form: string | null;
  fiscalPeriod: string | null;
  unit: string | null;
  scale: number | null;
  dimensionalScope: string[];
  listedClassCompatibility: string | null;
  freshness: ReconciliationStatus;
  accountingEquivalence: "identical" | "unapproved" | "not_applicable";
  selectionReason: string;
  rejectedAlternatives: RejectedAlternative[];
  scoringEligible: boolean;
  reviewRequired: boolean;
  status: ReconciliationStatus;
};

export type ReconcileMetricInput = {
  metric: string;
  identity?: SecurityIdentity | null;
  issuerCik?: string | number | null;
  companyfacts?: unknown;
  filingObservations?: FilingObservation[];
  requiredPeriodKind?: "annual" | "quarter" | "instant";
  latestAnnualPeriodEnd?: string | null;
  latestQuarterPeriodEnd?: string | null;
  ticker?: string;
};

function nearlyEqual(left: number, right: number) {
  return Math.abs(left - right) <= Math.max(1e-6, Math.abs(right) * 1e-9);
}

function namespaceOf(fact: SecFact) {
  return fact.taxonomy;
}

function fromCompanyfacts(fact: SecFact, latestAnnualPeriodEnd: string | null): CanonicalObservation {
  return {
    source: "companyfacts",
    namespace: namespaceOf(fact),
    concept: fact.concept,
    value: fact.value,
    unit: fact.unit,
    scale: 0,
    periodStart: fact.start,
    periodEnd: fact.end,
    instant: fact.start ? null : fact.end,
    form: fact.form,
    filed: fact.filed,
    accession: fact.accession,
    fiscalPeriod: fact.fiscalPeriod,
    dimensions: [],
    comparative: Boolean(latestAnnualPeriodEnd && fact.end < latestAnnualPeriodEnd),
    entityCik: null,
  };
}

function fromFiling(observation: FilingObservation, latestAnnualPeriodEnd: string | null): CanonicalObservation {
  return {
    source: "filing",
    namespace: observation.namespace,
    concept: observation.localName,
    value: observation.numericValue,
    unit: observation.normalizedUnit ?? observation.originalUnit,
    scale: observation.scale,
    periodStart: observation.periodStart,
    periodEnd: observation.periodEnd,
    instant: observation.instant,
    form: observation.form,
    filed: observation.filingDate,
    accession: observation.accession,
    fiscalPeriod: observation.periodKind === "annual" ? "FY" : observation.periodKind === "quarter" ? "Q" : null,
    dimensions: observation.memberValues,
    comparative: Boolean(latestAnnualPeriodEnd && observation.periodEnd && observation.periodEnd < latestAnnualPeriodEnd),
    entityCik: normalizeCik(observation.entityIdentifier),
  };
}

function periodKindOf(observation: CanonicalObservation): "annual" | "quarter" | "instant" | "other" {
  if (isInstantContext(observation.periodStart, observation.instant, observation.periodEnd) && !observation.periodStart) return "instant";
  if (isAnnualDuration(observation.periodStart, observation.periodEnd)) return "annual";
  if (isQuarterDuration(observation.periodStart, observation.periodEnd)) return "quarter";
  return "other";
}

function latestAnnualEnd(observations: CanonicalObservation[], revenueOnly = false) {
  return observations
    .filter((row) => periodKindOf(row) === "annual" && isPrimaryAnnualForm(row.form) && (!revenueOnly || (REVENUE_CONCEPTS as readonly string[]).includes(row.concept)))
    .map((row) => row.periodEnd)
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1) ?? null;
}

function classCompatibility(identity: SecurityIdentity | null | undefined, metric: string, observation: CanonicalObservation) {
  if (!identity || !isClassDependentConcept(observation.concept) && !isClassDependentConcept(metric)) return null;
  return classFactCompatibility(identity, {
    concept: observation.concept,
    dimensions: observation.dimensions,
    undimensioned: observation.dimensions.length === 0,
  });
}

function reject(observation: CanonicalObservation, status: ReconciliationStatus, reason: string): RejectedAlternative {
  return { observation, status, reason };
}

function unitFamily(unit: string | null | undefined) {
  if (!unit) return null;
  return unit.split("/")[0]?.trim().toUpperCase() ?? null;
}

function expectedUnitFamily(input: ReconcileMetricInput, revenueRows: CanonicalObservation[]) {
  if (input.metric === "shares_outstanding") return "SHARES";
  if (input.identity?.reportingCurrency) return input.identity.reportingCurrency.toUpperCase();
  const annualRevenue = revenueRows
    .filter((row) => periodKindOf(row) === "annual" && isPrimaryAnnualForm(row.form) && row.unit)
    .sort((left, right) => String(right.periodEnd ?? "").localeCompare(String(left.periodEnd ?? "")));
  const preferred = annualRevenue.find((row) => unitFamily(row.unit) === "USD") ?? annualRevenue[0];
  return unitFamily(preferred?.unit) ?? "USD";
}

function unitCompatible(metric: string, unit: string | null, expected: string | null) {
  if (!unit || !expected) return true;
  if (metric === "shares_outstanding") return /share/i.test(unit);
  if (metric === "annual_diluted_eps" || metric === "ttm_diluted_eps") return /share/i.test(unit) && unitFamily(unit) === expected;
  if (metric === "annual_revenue" || metric === "net_income" || metric === "operating_income" || metric === "cash" || metric === "total_debt") {
    return !/share/i.test(unit) && unitFamily(unit) === expected;
  }
  return true;
}

function emptyResult(input: ReconcileMetricInput, status: ReconciliationStatus, reason: string, rejected: RejectedAlternative[] = []): CanonicalReconciliationResult {
  return {
    identity: input.identity ?? null,
    metric: input.metric,
    selected: null,
    namespace: null,
    concept: null,
    source: null,
    accession: null,
    filingDate: null,
    periodStart: null,
    periodEnd: null,
    form: null,
    fiscalPeriod: null,
    unit: null,
    scale: null,
    dimensionalScope: [],
    listedClassCompatibility: null,
    freshness: status,
    accountingEquivalence: "not_applicable",
    selectionReason: reason,
    rejectedAlternatives: rejected,
    scoringEligible: false,
    reviewRequired: status === "REVIEW_REQUIRED" || status === "UNAPPROVED_EQUIVALENCE" || status === "CONFLICTING",
    status,
  };
}

function selectedResult(
  input: ReconcileMetricInput,
  observation: CanonicalObservation,
  status: ReconciliationStatus,
  reason: string,
  rejected: RejectedAlternative[],
  scoringEligible: boolean,
  accountingEquivalence: CanonicalReconciliationResult["accountingEquivalence"] = "identical",
): CanonicalReconciliationResult {
  const compatibility = classCompatibility(input.identity, input.metric, observation);
  return {
    identity: input.identity ?? null,
    metric: input.metric,
    selected: observation,
    namespace: observation.namespace,
    concept: observation.concept,
    source: observation.source,
    accession: observation.accession,
    filingDate: observation.filed,
    periodStart: observation.periodStart,
    periodEnd: observation.periodEnd,
    form: observation.form,
    fiscalPeriod: observation.fiscalPeriod,
    unit: observation.unit,
    scale: observation.scale,
    dimensionalScope: observation.dimensions,
    listedClassCompatibility: compatibility?.status ?? null,
    freshness: status,
    accountingEquivalence,
    selectionReason: reason,
    rejectedAlternatives: rejected,
    scoringEligible,
    reviewRequired: !scoringEligible,
    status,
  };
}

function sameScope(left: CanonicalObservation, right: CanonicalObservation) {
  return left.concept === right.concept
    && left.periodEnd === right.periodEnd
    && (left.periodStart ?? "") === (right.periodStart ?? "")
    && (left.unit ?? "") === (right.unit ?? "")
    && left.dimensions.join("|") === right.dimensions.join("|");
}

/**
 * Reconciles one metric from Companyfacts and optional filing observations.
 * Companyfacts remains the first source. Filing evidence is considered only when
 * Companyfacts is missing, stale, dimensionally unsuitable, or conflicting.
 */
function issuerCikOf(input: ReconcileMetricInput) {
  return normalizeCik(input.identity?.cik ?? input.issuerCik);
}

export function reconcileCanonicalMetric(input: ReconcileMetricInput): CanonicalReconciliationResult {
  const issuerCik = issuerCikOf(input);
  if (issuerCik && input.companyfacts && !companyfactsCikMatchesIssuer(input.companyfacts, issuerCik)) {
    return emptyResult(input, "CONFLICTING", "Companyfacts CIK does not match the issuer");
  }
  const required = input.requiredPeriodKind ?? (input.metric === "shares_outstanding" ? "instant" : "annual");
  const extracted = input.companyfacts ? extractFacts(input.companyfacts as Parameters<typeof extractFacts>[0], input.ticker ?? input.identity?.ticker ?? "UNKNOWN") : [];
  const approved = new Set(approvedConcepts(input.metric));
  const alternates = new Set(alternateConcepts(input.metric));
  const relevantConcepts = new Set([...approved, ...alternates]);
  const companyfactsRows = extracted
    .filter((fact) => relevantConcepts.has(fact.concept) || approved.size === 0)
    .map((fact) => fromCompanyfacts(fact, null));
  const filingRows = (input.filingObservations ?? [])
    .filter((row) => relevantConcepts.has(row.localName) || row.issuerExtension)
    .map((row) => fromFiling(row, null));
  const revenueAnchorRows = extracted
    .filter((fact) => (REVENUE_CONCEPTS as readonly string[]).includes(fact.concept))
    .map((fact) => fromCompanyfacts(fact, null));
  const latestAnnual = input.latestAnnualPeriodEnd
    ?? latestAnnualEnd(revenueAnchorRows, true)
    ?? latestAnnualEnd([...companyfactsRows, ...filingRows]);
  const expectedUnit = expectedUnitFamily(input, revenueAnchorRows);
  for (const row of companyfactsRows) row.comparative = Boolean(latestAnnual && row.periodEnd && row.periodEnd < latestAnnual);
  for (const row of filingRows) row.comparative = Boolean(latestAnnual && row.periodEnd && row.periodEnd < latestAnnual);

  const rejected: RejectedAlternative[] = [];
  const consider = (rows: CanonicalObservation[], sourceLabel: string) => {
    const usable: CanonicalObservation[] = [];
    for (const row of rows) {
      if (row.value == null || !Number.isFinite(row.value)) {
        rejected.push(reject(row, "MISSING", `${sourceLabel} value is missing and is not converted to zero`));
        continue;
      }
      if (isIssuerExtension(row.namespace) || conceptRule(input.metric, row.concept)?.status === "awaiting_accounting_approval") {
        rejected.push(reject(row, row.concept && alternates.has(row.concept) ? "UNAPPROVED_EQUIVALENCE" : "UNSUPPORTED_CONCEPT", `${row.concept} is preserved as evidence and is not an approved ${input.metric} concept`));
        continue;
      }
      if (conceptRule(input.metric, row.concept)?.status === "rejected") {
        rejected.push(reject(row, "UNSUPPORTED_CONCEPT", conceptRule(input.metric, row.concept)?.reason ?? `${row.concept} is rejected for ${input.metric}`));
        continue;
      }
      if (!approved.has(row.concept) && approved.size > 0) {
        rejected.push(reject(row, "UNSUPPORTED_CONCEPT", `${row.concept} is not an approved ${input.metric} concept`));
        continue;
      }
      const kind = periodKindOf(row);
      if (required === "annual" && kind === "quarter") {
        rejected.push(reject(row, "WRONG_PERIOD", "a quarterly observation is not substituted for an annual metric"));
        continue;
      }
      if (required === "annual" && kind === "instant") {
        rejected.push(reject(row, "WRONG_PERIOD", "an instant observation is not used for a duration metric"));
        continue;
      }
      if (required === "instant" && kind !== "instant") {
        rejected.push(reject(row, "WRONG_PERIOD", "a duration observation is not used for an instant metric"));
        continue;
      }
      if (required === "quarter" && kind !== "quarter") {
        rejected.push(reject(row, "WRONG_PERIOD", "the observation is not a discrete quarter"));
        continue;
      }
      if (!unitCompatible(input.metric, row.unit, expectedUnit)) {
        rejected.push(reject(row, "UNSUPPORTED_CONCEPT", `unit ${row.unit} is incompatible with ${input.metric}`));
        continue;
      }
      if (row.comparative) {
        rejected.push(reject(row, "STALE", "comparative-period observation is preserved separately from the current period"));
        continue;
      }
      if (required === "annual" && isProxyForm(row.form)) {
        rejected.push(reject(row, "REVIEW_REQUIRED", "DEF 14A is corroborating evidence and is not the sole annual source"));
        continue;
      }
      if (required === "annual" && row.form && !isPrimaryAnnualForm(row.form) && !isProxyForm(row.form)) {
        rejected.push(reject(row, "REVIEW_REQUIRED", `form ${row.form} is not a primary annual source`));
        continue;
      }
      if (row.source === "filing" && issuerCik && !filingObservationMatchesIssuer({ entityIdentifier: row.entityCik }, issuerCik)) {
        rejected.push(reject(row, "CONFLICTING", "filing entity CIK does not match the issuer"));
        continue;
      }
      if (issuerCik) {
        const continuity = observationContinuityDecision({
          issuerCik,
          accession: row.accession,
          entityCik: row.entityCik,
        });
        if (!continuity.allowed) {
          rejected.push(reject(row, "REVIEW_REQUIRED", continuity.reason ?? "predecessor or successor continuity is not approved"));
          continue;
        }
      }
      if (required === "quarter" && row.form && !isQuarterlyForm(row.form) && !isPrimaryAnnualForm(row.form)) {
        rejected.push(reject(row, "WRONG_PERIOD", `form ${row.form} is not a quarterly source`));
        continue;
      }
      const compatibility = classCompatibility(input.identity, input.metric, row);
      if (compatibility && compatibility.status !== "compatible") {
        rejected.push(reject(row, compatibility.status === "WRONG_CLASS" ? "WRONG_CLASS" : "WRONG_DIMENSION", compatibility.reason));
        continue;
      }
      usable.push(row);
    }
    return usable;
  };

  const companyfactsUsable = consider(companyfactsRows, "Companyfacts");
  const filingUsable = consider(filingRows, "filing");

  const amendmentConflict = (rows: CanonicalObservation[]) => {
    for (const row of rows) {
      const other = rows.find((candidate) =>
        candidate !== row
        && sameScope(candidate, row)
        && candidate.value != null
        && row.value != null
        && !nearlyEqual(candidate.value, row.value)
        && ((candidate.form ?? "").endsWith("/A") || (row.form ?? "").endsWith("/A")),
      );
      if (other) return [row, other] as const;
    }
    return null;
  };

  const companyConflict = amendmentConflict(companyfactsUsable);
  if (companyConflict) {
    rejected.push(reject(companyConflict[0], "CONFLICTING", "amended and original Companyfacts observations disagree"));
    rejected.push(reject(companyConflict[1], "CONFLICTING", "amended and original Companyfacts observations disagree"));
    return emptyResult(input, "CONFLICTING", "amended filing conflicts with the earlier observation; the earlier value is not preferred automatically", rejected);
  }

  const currentCompanyfacts = companyfactsUsable
    .filter((row) => !latestAnnual || row.periodEnd === latestAnnual || required !== "annual")
    .sort((left, right) => String(right.filed ?? "").localeCompare(String(left.filed ?? "")));

  if (currentCompanyfacts.length) {
    const preferred = currentCompanyfacts.find((row) => row.source === "companyfacts" && isPrimaryAnnualForm(row.form)) ?? currentCompanyfacts[0];
    const disagree = currentCompanyfacts.find((row) => row !== preferred && row.concept === preferred.concept && row.periodEnd === preferred.periodEnd && row.value != null && preferred.value != null && !nearlyEqual(row.value, preferred.value));
    if (disagree) {
      rejected.push(reject(preferred, "CONFLICTING", "Companyfacts observations disagree for the same concept and period"));
      rejected.push(reject(disagree, "CONFLICTING", "Companyfacts observations disagree for the same concept and period"));
      return emptyResult(input, "CONFLICTING", "conflicting Companyfacts observations are preserved and not collapsed", rejected);
    }
    const filingMatch = filingUsable.find((row) => row.periodEnd === preferred.periodEnd && row.concept === preferred.concept);
    if (filingMatch && filingMatch.value != null && preferred.value != null && !nearlyEqual(filingMatch.value, preferred.value)) {
      rejected.push(reject(filingMatch, "CONFLICTING", "filing observation disagrees with Companyfacts and both sources are preserved"));
      return selectedResult(input, preferred, "CONFLICTING", "Companyfacts and filing observations conflict; neither source silently overrides the other", rejected, false);
    }
    return selectedResult(
      input,
      preferred,
      "ACCEPTED",
      "Companyfacts observation is current, period-aligned, and uses an approved concept",
      rejected,
      true,
    );
  }

  const staleCompanyfacts = companyfactsRows.filter((row) => approved.has(row.concept) && row.comparative);
  const proxyCurrent = [...companyfactsRows, ...filingRows].filter((row) => approved.has(row.concept) && isProxyForm(row.form) && (!latestAnnual || row.periodEnd === latestAnnual));
  const alternateCurrent = [...companyfactsRows, ...filingRows].filter((row) => alternates.has(row.concept) && (!latestAnnual || row.periodEnd === latestAnnual) && isPrimaryAnnualForm(row.form));

  const conceptPriority = approvedConcepts(input.metric);
  const currentFiling = filingUsable
    .filter((row) => !latestAnnual || row.periodEnd === latestAnnual || required !== "annual")
    .sort((left, right) => {
      const dimension = Number(left.dimensions.length > 0) - Number(right.dimensions.length > 0);
      if (dimension !== 0 && !isClassDependentConcept(input.metric) && input.metric !== "annual_diluted_eps" && input.metric !== "shares_outstanding") return dimension;
      const leftRank = conceptPriority.indexOf(left.concept);
      const rightRank = conceptPriority.indexOf(right.concept);
      if (leftRank !== rightRank) return (leftRank < 0 ? 99 : leftRank) - (rightRank < 0 ? 99 : rightRank);
      return String(right.filed ?? "").localeCompare(String(left.filed ?? ""));
    });

  if (currentFiling.length) {
    const preferred = currentFiling[0];
    const classDependent = isClassDependentConcept(preferred.concept) || isClassDependentConcept(input.metric);
    if (classDependent) {
      return selectedResult(
        input,
        preferred,
        "REVIEW_REQUIRED",
        "filing class observation is better evidence and remains pending accounting approval",
        rejected,
        false,
      );
    }
    if (staleCompanyfacts.length || proxyCurrent.length) {
      return selectedResult(
        input,
        preferred,
        "ACCEPTED",
        "filing observation uses an approved concept, period, form, and unit after Companyfacts was missing, stale, or form-unsuitable",
        rejected,
        true,
      );
    }
    return selectedResult(
      input,
      preferred,
      "ACCEPTED",
      "filing observation supplies an approved concept that Companyfacts omitted",
      rejected,
      true,
    );
  }

  if (rejected.some((row) => row.status === "WRONG_CLASS")) {
    return emptyResult(input, "WRONG_CLASS", "available observations do not match the listed share class", rejected);
  }
  if (rejected.some((row) => row.status === "WRONG_DIMENSION") && (input.metric === "shares_outstanding" || input.metric === "annual_diluted_eps" || input.metric === "ttm_diluted_eps")) {
    return emptyResult(input, "WRONG_DIMENSION", "available observations are dimensionally unsuitable for the listed security", rejected);
  }

  const equivalenceMetric = input.metric === "net_income" || input.metric === "operating_income" || input.metric === "annual_diluted_eps" || input.metric === "ttm_diluted_eps";
  if (equivalenceMetric && alternateCurrent.length && (staleCompanyfacts.length || !companyfactsUsable.length)) {
    for (const row of alternateCurrent) {
      if (!rejected.some((item) => item.observation === row)) {
        rejected.push(reject(row, "UNAPPROVED_EQUIVALENCE", `${row.concept} is current but is not approved as equivalent to ${[...approved][0] ?? input.metric}`));
      }
    }
    return emptyResult(
      input,
      "UNAPPROVED_EQUIVALENCE",
      "a current alternate concept is preserved and is not used to replace the approved concept",
      rejected,
    );
  }

  if (proxyCurrent.length) {
    return emptyResult(
      input,
      "REVIEW_REQUIRED",
      "DEF 14A corroborates a current annual value, but the primary annual source is absent or stale",
      rejected,
    );
  }

  if (staleCompanyfacts.length) {
    return emptyResult(input, "STALE", "the approved Companyfacts concept is older than the latest compatible annual period", rejected);
  }

  if (required === "quarter" && (input.filingObservations?.length ?? 0) === 0 && companyfactsRows.length > 0 && companyfactsRows.every((row) => periodKindOf(row) !== "quarter")) {
    return emptyResult(input, "INSUFFICIENT_HISTORY", "fewer than the required discrete quarterly observations are available", rejected);
  }

  if (rejected.some((row) => row.status === "WRONG_PERIOD")) {
    return emptyResult(input, "WRONG_PERIOD", "available observations do not match the requested period or context", rejected);
  }

  if (rejected.some((row) => /incompatible/.test(row.reason))) {
    return emptyResult(input, "UNSUPPORTED_CONCEPT", `${input.metric} observations use an incompatible unit`, rejected);
  }

  return emptyResult(input, "MISSING", `${input.metric} has no approved current observation`, rejected);
}

export function reconcileIssuerMetrics(input: {
  ticker: string;
  identity?: SecurityIdentity | null;
  issuerCik?: string | number | null;
  companyfacts?: unknown;
  filingObservations?: FilingObservation[];
  metrics?: string[];
}): CanonicalReconciliationResult[] {
  const metrics = input.metrics ?? ["annual_revenue", "net_income", "shares_outstanding", "annual_diluted_eps"];
  return metrics.map((metric) => reconcileCanonicalMetric({
    metric,
    ticker: input.ticker,
    identity: input.identity ?? null,
    issuerCik: input.issuerCik ?? input.identity?.cik ?? null,
    companyfacts: input.companyfacts,
    filingObservations: input.filingObservations,
    requiredPeriodKind: metric === "shares_outstanding" ? "instant" : "annual",
  }));
}

export function reconciliationAllowsScoring(result: CanonicalReconciliationResult) {
  return result.status === "ACCEPTED" && result.scoringEligible;
}

export function applyReconciliationToMetricRows<T extends { concept?: string | null; value?: number | null; validation_status?: string | null; limitation?: string | null; period_end?: string | null; form?: string | null; accession?: string | null; filed?: string | null; unit?: string | null; method?: string | null }>(
  rows: T[],
  results: CanonicalReconciliationResult[],
): T[] {
  const byMetric = new Map(results.map((result) => [result.metric, result]));
  const aligned = rows.map((row) => {
    const metric = String(row.concept ?? "").replace(/^metric:/, "");
    const mapped = metric === "net_margin" ? "net_income" : metric;
    const result = byMetric.get(mapped);
    if (!result) return row;
    if (!reconciliationAllowsScoring(result)) {
      return {
        ...row,
        value: null,
        validation_status: "unsupported",
        limitation: `${result.status}: ${result.selectionReason}`,
      };
    }
    if (metric === "net_margin" || metric === "ttm_diluted_eps" || metric === "annual_diluted_eps" || metric === "shares_outstanding") return row;
    if (result.selected?.value == null || !result.periodEnd) return row;
    if (row.period_end && row.period_end !== result.periodEnd) {
      return {
        ...row,
        value: null,
        validation_status: "unsupported",
        limitation: "a different period cannot replace the accepted reconciliation period",
      };
    }
    return {
      ...row,
      value: result.selected.value,
      validation_status: "valid",
      limitation: result.selectionReason,
      period_end: result.periodEnd,
      form: result.form,
      accession: result.accession,
      filed: result.filingDate,
      unit: result.unit,
      method: result.source === "filing" ? "reconciled_filing_observation" : "reconciled_companyfacts",
    };
  });
  const revenue = byMetric.get("annual_revenue");
  const income = byMetric.get("net_income");
  if (!revenue || !income || !reconciliationAllowsScoring(revenue) || !reconciliationAllowsScoring(income)) return aligned;
  if (revenue.selected?.value == null || income.selected?.value == null || revenue.selected.value === 0) return aligned;
  if (revenue.periodEnd && income.periodEnd && revenue.periodEnd !== income.periodEnd) return aligned;
  const margin = income.selected.value / revenue.selected.value;
  return aligned.map((row) => {
    if (String(row.concept ?? "").replace(/^metric:/, "") !== "net_margin") return row;
    if (row.period_end && revenue.periodEnd && row.period_end !== revenue.periodEnd) return row;
    return {
      ...row,
      value: margin,
      validation_status: "valid",
      limitation: "same period as accepted revenue and net income",
      period_end: revenue.periodEnd ?? row.period_end,
    };
  });
}

export function metricSpecificFreshness(results: CanonicalReconciliationResult[], metric: string) {
  return results.find((result) => result.metric === metric) ?? null;
}
