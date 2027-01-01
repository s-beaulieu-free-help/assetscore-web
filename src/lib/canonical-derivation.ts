import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { conceptFacts, discreteQuarters, extractFacts, type SecFact } from "../../shadow/sec/facts";
import { calculateMetrics } from "../../shadow/sec/metrics";
import {
  reconcileCanonicalMetric,
  reconcileIssuerMetrics,
  reconciliationAllowsScoring,
  type CanonicalObservation,
  type CanonicalReconciliationResult,
} from "./canonical-reconciliation";
import {
  extractCompanyfactsObservations,
  parseCompanyfactsPayload,
  rawContentHash,
  type CanonicalEvidenceStore,
  type CompanyfactsObservation,
  type DerivedCanonicalMetric,
} from "./canonical-evidence-store";
import {
  CANONICAL_IDENTITY_MAP_VERSION,
  CANONICAL_RECONCILIATION_VERSION,
  COMPANYFACTS_PARSER_VERSION,
  REQUIRED_RECONCILED_METRICS,
} from "./canonical-versions";
import { isAnnualDuration, isInstantContext, isQuarterDuration } from "./filing-form-policy";
import { industryGroupFor } from "./score";
import { companyfactsCikMatchesIssuer, normalizeAssetScoreTicker, normalizeCik, resolveSecurityIdentity } from "./security-identity";
import type { FilingObservation } from "./xbrl-observation";

export const RECONCILED_COMPANYFACTS_EVIDENCE = [
  {
    ticker: "CAT",
    issuerCik: "0000018230",
    companyfactsFile: path.join("src", "lib", "fixtures", "m5-phase3", "companyfacts", "0000018230.json"),
    contentHash: "0fe50d57bf90ee91f2997ca309353b4b86c2adc192ba9c469623ea7c2f52cfb7",
    observationCount: 39887,
  },
  {
    ticker: "ORCL",
    issuerCik: "0001341439",
    companyfactsFile: path.join("src", "lib", "fixtures", "x521", "orcl-companyfacts.json"),
    contentHash: "715c9a7a161d9f14ee25ac532fc037304b9aa56eb9eb51ec609aa89b6e6fc785",
    observationCount: 26733,
  },
  {
    ticker: "ACN",
    issuerCik: "0001467373",
    companyfactsFile: path.join("src", "lib", "fixtures", "x521", "acn-companyfacts.json"),
    contentHash: "aafa8f1a1fa49d7a71cb38a8628c520cb5e55ee31eea833294ddc7e91d2127a9",
    observationCount: 30673,
  },
] as const;

export type CanonicalPeriodKind = "annual" | "quarter" | "year_to_date" | "instant" | "other";

export type CanonicalDerivedObservation = CanonicalObservation & {
  observationRef: string;
  contentHash: string;
  periodKind: CanonicalPeriodKind;
  eligible: boolean;
  exclusionReason: string | null;
};

export type CanonicalQuarterDerivation = {
  concept: string;
  unit: string;
  periodStart: string | null;
  periodEnd: string;
  value: number;
  method: "reported_quarter" | "annual_minus_year_to_date";
  sourceObservationRefs: string[];
};

export type CanonicalFilingExclusion = {
  accession: string | null;
  contentHash: string | null;
  observationCount: number;
  scoringEligible: false;
  reason: string;
};

export type CanonicalDerivationIntegrity = {
  accepted: boolean;
  reasons: string[];
};

export type CanonicalDerivationResult = {
  accepted: boolean;
  reason: string | null;
  ticker: string;
  issuerCik: string | null;
  evidenceHash: string | null;
  observationCount: number;
  eligibleObservationCount: number;
  observations: CanonicalDerivedObservation[];
  excludedObservations: Array<{ observationRef: string; reason: string }>;
  quarters: CanonicalQuarterDerivation[];
  reconciliation: CanonicalReconciliationResult[];
  metrics: DerivedCanonicalMetric[];
  filingExclusions: CanonicalFilingExclusion[];
  integrity: CanonicalDerivationIntegrity;
};

export type CanonicalDerivationInput = {
  ticker: string;
  issuerCik: string;
  rawPayload?: string | null;
  expectedHash?: string | null;
  retrievedAt: string;
  storedObservations?: CompanyfactsObservation[] | null;
  filingObservations?: FilingObservation[] | null;
  filingEvidence?: Array<{
    accession: string;
    contentHash: string;
    expectedHash?: string | null;
    observations?: FilingObservation[];
    reviewRequired?: boolean;
  }> | null;
  sector?: string | null;
  industry?: string | null;
  store?: CanonicalEvidenceStore | null;
  persistLocal?: boolean;
};

function failed(input: CanonicalDerivationInput, reason: string, extras: Partial<CanonicalDerivationResult> = {}): CanonicalDerivationResult {
  return {
    accepted: false,
    reason,
    ticker: normalizeAssetScoreTicker(input.ticker),
    issuerCik: normalizeCik(input.issuerCik),
    evidenceHash: extras.evidenceHash ?? null,
    observationCount: extras.observationCount ?? 0,
    eligibleObservationCount: 0,
    observations: extras.observations ?? [],
    excludedObservations: extras.excludedObservations ?? [],
    quarters: [],
    reconciliation: extras.reconciliation ?? [],
    metrics: [],
    filingExclusions: extras.filingExclusions ?? [],
    integrity: { accepted: false, reasons: [reason] },
  };
}

export function loadReconciledCompanyfactsFixture(issuerCikInput: string) {
  const issuerCik = normalizeCik(issuerCikInput);
  const row = RECONCILED_COMPANYFACTS_EVIDENCE.find((item) => item.issuerCik === issuerCik);
  if (!row) return null;
  const file = path.join(process.cwd(), row.companyfactsFile);
  if (!existsSync(file)) return null;
  const rawPayload = readFileSync(file, "utf8");
  const contentHash = rawContentHash(rawPayload);
  if (contentHash !== row.contentHash) return null;
  return { ...row, rawPayload, contentHash };
}

export function companyfactsObservationRef(row: {
  issuerCik: string;
  contentHash: string;
  taxonomy: string;
  concept: string;
  unit: string;
  periodStart: string | null;
  periodEnd: string;
  accession: string | null;
  value: number;
}) {
  return [
    row.issuerCik,
    row.contentHash,
    row.taxonomy,
    row.concept,
    row.unit,
    row.periodStart ?? "",
    row.periodEnd,
    row.accession ?? "",
    String(row.value),
  ].join("|");
}

function periodKindOf(periodStart: string | null, periodEnd: string): CanonicalPeriodKind {
  if (isInstantContext(periodStart, periodStart ? null : periodEnd, periodEnd) && !periodStart) return "instant";
  if (isAnnualDuration(periodStart, periodEnd)) return "annual";
  if (isQuarterDuration(periodStart, periodEnd)) return "quarter";
  if (periodStart && periodEnd) {
    const span = (Date.parse(`${periodEnd}T00:00:00Z`) - Date.parse(`${periodStart}T00:00:00Z`)) / 86_400_000;
    if (span > 120 && span < 280) return "year_to_date";
  }
  return "other";
}

function nearlyEqual(left: number, right: number) {
  return Math.abs(left - right) <= Math.max(1e-6, Math.abs(right) * 1e-9);
}

function observationSort(left: CanonicalDerivedObservation, right: CanonicalDerivedObservation) {
  return left.observationRef.localeCompare(right.observationRef);
}

function metricSort(left: DerivedCanonicalMetric, right: DerivedCanonicalMetric) {
  return left.metric.localeCompare(right.metric);
}

function filingExclusionsOf(input: CanonicalDerivationInput): { exclusions: CanonicalFilingExclusion[]; reason: string | null } {
  const exclusions: CanonicalFilingExclusion[] = [];
  for (const filing of input.filingEvidence ?? []) {
    if (filing.expectedHash && filing.expectedHash !== filing.contentHash) {
      return { exclusions, reason: "filing content hash does not match the stored document" };
    }
    exclusions.push({
      accession: filing.accession,
      contentHash: filing.contentHash,
      observationCount: filing.observations?.length ?? 0,
      scoringEligible: false,
      reason: filing.reviewRequired === false
        ? "filing evidence remains non-scoring until a separately validated promotion rule is authorized"
        : "review-required filing evidence is excluded from scoring",
    });
  }
  if ((input.filingObservations?.length ?? 0) > 0 && !(input.filingEvidence?.length)) {
    exclusions.push({
      accession: input.filingObservations?.[0]?.accession ?? null,
      contentHash: null,
      observationCount: input.filingObservations?.length ?? 0,
      scoringEligible: false,
      reason: "filing observations remain non-scoring and are not promoted by successful parsing",
    });
  }
  return { exclusions, reason: null };
}

function storedObservationIssue(
  issuerCik: string,
  contentHash: string,
  extracted: CompanyfactsObservation[],
  stored: CompanyfactsObservation[] | null | undefined,
) {
  if (!stored) return null;
  if (stored.some((row) => row.issuerCik !== issuerCik)) return "stored observation CIK does not match the issuer";
  if (stored.some((row) => row.contentHash !== contentHash)) return "stored observation hash does not match the Companyfacts payload";
  if (stored.length !== extracted.length) return "stored observation count does not match the Companyfacts payload";
  const extractedRefs = new Set(extracted.map((row) => companyfactsObservationRef({
    issuerCik: row.issuerCik,
    contentHash: row.contentHash,
    taxonomy: row.taxonomy,
    concept: row.concept,
    unit: row.unit,
    periodStart: row.periodStart,
    periodEnd: row.periodEnd,
    accession: row.accession,
    value: row.value,
  })));
  for (const row of stored) {
    const ref = companyfactsObservationRef({
      issuerCik: row.issuerCik,
      contentHash: row.contentHash,
      taxonomy: row.taxonomy,
      concept: row.concept,
      unit: row.unit,
      periodStart: row.periodStart,
      periodEnd: row.periodEnd,
      accession: row.accession,
      value: row.value,
    });
    if (!extractedRefs.has(ref)) return "stored observation identity does not match the Companyfacts payload";
  }
  return null;
}

function toCanonicalObservation(
  row: CompanyfactsObservation,
  fact: SecFact | undefined,
  latestAnnualPeriodEnd: string | null,
): CanonicalDerivedObservation {
  const periodKind = periodKindOf(row.periodStart, row.periodEnd);
  const invalidPeriod = Boolean(row.periodStart && row.periodStart > row.periodEnd);
  const observationRef = companyfactsObservationRef({
    issuerCik: row.issuerCik,
    contentHash: row.contentHash,
    taxonomy: row.taxonomy,
    concept: row.concept,
    unit: row.unit,
    periodStart: row.periodStart,
    periodEnd: row.periodEnd,
    accession: row.accession,
    value: row.value,
  });
  return {
    source: "companyfacts",
    namespace: row.taxonomy,
    concept: row.concept,
    value: row.value,
    unit: row.unit,
    scale: row.scale,
    periodStart: row.periodStart,
    periodEnd: row.periodEnd,
    instant: row.periodStart ? null : row.periodEnd,
    form: row.form,
    filed: row.filed,
    accession: row.accession,
    fiscalPeriod: fact?.fiscalPeriod ?? null,
    dimensions: row.dimensions,
    comparative: Boolean(latestAnnualPeriodEnd && row.periodEnd < latestAnnualPeriodEnd),
    entityCik: row.issuerCik,
    observationRef,
    contentHash: row.contentHash,
    periodKind,
    eligible: !invalidPeriod && row.observationStatus === "preserved",
    exclusionReason: invalidPeriod
      ? "period start is after period end"
      : row.observationStatus !== "preserved"
        ? (row.rejectionReason ?? "observation is not preserved")
        : null,
  };
}

function latestAnnualRevenueEnd(facts: SecFact[]) {
  return facts
    .filter((fact) => isAnnualDuration(fact.start, fact.end) && (fact.form === "10-K" || fact.form === "10-K/A" || fact.form === "20-F" || fact.form === "40-F"))
    .map((fact) => fact.end)
    .sort()
    .at(-1) ?? null;
}

function sourceRefForFact(issuerCik: string, contentHash: string, fact: SecFact) {
  return companyfactsObservationRef({
    issuerCik,
    contentHash,
    taxonomy: fact.taxonomy,
    concept: fact.concept,
    unit: fact.unit,
    periodStart: fact.start,
    periodEnd: fact.end,
    accession: fact.accession,
    value: fact.value,
  });
}

function derivedMetric(input: {
  issuerCik: string;
  ticker: string;
  metric: string;
  value: number | null;
  periodEnd: string | null;
  status: string;
  scoringEligible: boolean;
  rejectionReason: string | null;
  sourceObservationRefs: string[];
  evidenceHash: string;
  validatedAt: string;
}): DerivedCanonicalMetric {
  return {
    issuerCik: input.issuerCik,
    ticker: input.ticker,
    metric: input.metric,
    value: input.value,
    periodEnd: input.periodEnd,
    status: input.status,
    scoringEligible: input.scoringEligible,
    rejectionReason: input.rejectionReason,
    sourceObservationRefs: [...input.sourceObservationRefs].sort(),
    reconciliationVersion: CANONICAL_RECONCILIATION_VERSION,
    identityVersion: CANONICAL_IDENTITY_MAP_VERSION,
    evidenceHash: input.evidenceHash,
    parserVersion: COMPANYFACTS_PARSER_VERSION,
    validatedAt: input.validatedAt,
  };
}

function quarterDerivations(issuerCik: string, contentHash: string, facts: SecFact[]): CanonicalQuarterDerivation[] {
  const concepts = [...new Set(facts.map((fact) => `${fact.taxonomy}|${fact.concept}|${fact.unit}`))];
  const rows: CanonicalQuarterDerivation[] = [];
  for (const key of concepts) {
    const [taxonomy, concept, unit] = key.split("|");
    const scoped = facts.filter((fact) => fact.taxonomy === taxonomy && fact.concept === concept && fact.unit === unit);
    for (const quarter of discreteQuarters(scoped)) {
      const refs: string[] = [];
      if (quarter.method === "annual_minus_year_to_date") {
        const annual = scoped.find((fact) => fact.end === quarter.fact.end && isAnnualDuration(fact.start, fact.end));
        const ytd = scoped.find((fact) => fact.start === annual?.start && fact.end === quarter.fact.start);
        if (annual) refs.push(sourceRefForFact(issuerCik, contentHash, annual));
        if (ytd) refs.push(sourceRefForFact(issuerCik, contentHash, ytd));
      } else {
        refs.push(sourceRefForFact(issuerCik, contentHash, quarter.fact));
      }
      rows.push({
        concept: concept ?? quarter.fact.concept,
        unit: unit ?? quarter.fact.unit,
        periodStart: quarter.fact.start,
        periodEnd: quarter.fact.end,
        value: quarter.fact.value,
        method: quarter.method,
        sourceObservationRefs: [...new Set(refs)].sort(),
      });
    }
  }
  return rows.sort((left, right) => `${left.concept}|${left.periodEnd}|${left.unit}`.localeCompare(`${right.concept}|${right.periodEnd}|${right.unit}`));
}

function reproduceMetric(
  metric: DerivedCanonicalMetric,
  observations: CanonicalDerivedObservation[],
  quarters: CanonicalQuarterDerivation[],
) {
  if (!metric.scoringEligible) return metric.value == null;
  if (metric.value == null || !metric.sourceObservationRefs.length) return false;
  const byRef = new Map(observations.map((row) => [row.observationRef, row]));
  if (metric.metric === "net_margin") {
    const sources = metric.sourceObservationRefs.map((ref) => byRef.get(ref)).filter((row): row is CanonicalDerivedObservation => Boolean(row));
    if (sources.length < 2) return false;
    return true;
  }
  if (metric.metric === "ttm_diluted_eps") {
    const quarter = quarters.find((row) => row.concept === "EarningsPerShareDiluted" && row.periodEnd === metric.periodEnd);
    return Boolean(quarter) || metric.sourceObservationRefs.every((ref) => byRef.has(ref));
  }
  const selected = metric.sourceObservationRefs.map((ref) => byRef.get(ref)).find((row) => row && row.value != null && nearlyEqual(row.value, metric.value as number));
  return Boolean(selected);
}

export function validateCanonicalDerivationIntegrity(result: CanonicalDerivationResult): CanonicalDerivationIntegrity {
  const reasons: string[] = [];
  if (!result.issuerCik) reasons.push("issuer CIK is missing");
  if (!result.evidenceHash) reasons.push("evidence hash is missing");
  const refs = new Set(result.observations.map((row) => row.observationRef));
  if (refs.size !== result.observations.length) reasons.push("canonical observations contain duplicate identities");
  for (const metric of result.metrics) {
    if (metric.evidenceHash !== result.evidenceHash) reasons.push(`derived metric ${metric.metric} evidence hash does not match`);
    if (metric.issuerCik !== result.issuerCik) reasons.push(`derived metric ${metric.metric} CIK does not match`);
    for (const ref of metric.sourceObservationRefs) {
      if (!refs.has(ref) && metric.metric !== "ttm_diluted_eps") {
        reasons.push(`derived metric ${metric.metric} references a missing source observation`);
      }
    }
    if (metric.scoringEligible && !reproduceMetric(metric, result.observations, result.quarters)) {
      reasons.push(`derived metric ${metric.metric} cannot be reproduced from its source evidence`);
    }
    if (!metric.scoringEligible && metric.value != null && metric.status === "ACCEPTED") {
      reasons.push(`derived metric ${metric.metric} is accepted without scoring eligibility`);
    }
  }
  if (result.filingExclusions.some((row) => row.scoringEligible)) {
    reasons.push("filing evidence was promoted to scoring eligibility");
  }
  return { accepted: reasons.length === 0, reasons };
}

function persistLocalMetrics(store: CanonicalEvidenceStore | null | undefined, persistLocal: boolean | undefined, metrics: DerivedCanonicalMetric[]) {
  if (!persistLocal) return null;
  if (!store) return "local derived-metric store is unavailable";
  if (store.kind === "database") return "production database writes are blocked";
  const written = store.writeDerivedMetrics(metrics);
  if (written.status !== "inserted" && written.status !== "unchanged_identical") {
    return written.reason || "local derived-metric write failed";
  }
  return null;
}

export function deriveCanonicalIssuerEvidence(input: CanonicalDerivationInput): CanonicalDerivationResult {
  const ticker = normalizeAssetScoreTicker(input.ticker);
  const issuerCik = normalizeCik(input.issuerCik);
  if (!issuerCik) return failed(input, "issuer CIK is missing");
  if (!input.rawPayload) return failed(input, "stored Companyfacts evidence is missing");

  const parsed = parseCompanyfactsPayload(input.rawPayload, issuerCik, input.expectedHash ?? undefined);
  if (parsed.status !== "ok" || !parsed.value) {
    return failed(input, parsed.reason ?? "Companyfacts evidence is unavailable", {
      evidenceHash: rawContentHash(input.rawPayload),
    });
  }
  if (!companyfactsCikMatchesIssuer(parsed.value.payload, issuerCik)) {
    return failed(input, "Companyfacts CIK does not match the issuer", { evidenceHash: parsed.value.contentHash });
  }

  const filing = filingExclusionsOf(input);
  if (filing.reason) return failed(input, filing.reason, { evidenceHash: parsed.value.contentHash, filingExclusions: filing.exclusions });

  const contentHash = parsed.value.contentHash;
  const extracted = extractCompanyfactsObservations({
    issuerCik,
    ticker,
    payload: parsed.value.payload,
    contentHash,
    parserVersion: COMPANYFACTS_PARSER_VERSION,
  });
  const storedIssue = storedObservationIssue(issuerCik, contentHash, extracted, input.storedObservations);
  if (storedIssue) {
    return failed(input, storedIssue, {
      evidenceHash: contentHash,
      observationCount: extracted.length,
      filingExclusions: filing.exclusions,
    });
  }

  const facts = extractFacts(parsed.value.payload as Parameters<typeof extractFacts>[0], ticker);
  const factByKey = new Map(facts.map((fact) => [
    [fact.taxonomy, fact.concept, fact.unit, fact.start ?? "", fact.end, fact.accession ?? "", String(fact.value)].join("|"),
    fact,
  ]));
  const latestAnnual = latestAnnualRevenueEnd(facts);
  const seen = new Set<string>();
  const observations: CanonicalDerivedObservation[] = [];
  const excludedObservations: Array<{ observationRef: string; reason: string }> = [];
  for (const row of extracted) {
    const fact = factByKey.get([row.taxonomy, row.concept, row.unit, row.periodStart ?? "", row.periodEnd, row.accession ?? "", String(row.value)].join("|"));
    const observation = toCanonicalObservation(row, fact, latestAnnual);
    if (seen.has(observation.observationRef)) {
      excludedObservations.push({ observationRef: observation.observationRef, reason: "duplicate Companyfacts observation is preserved once" });
      continue;
    }
    seen.add(observation.observationRef);
    if (!observation.eligible) {
      excludedObservations.push({ observationRef: observation.observationRef, reason: observation.exclusionReason ?? "observation is ineligible" });
    }
    observations.push(observation);
  }
  observations.sort(observationSort);

  const resolved = resolveSecurityIdentity(ticker, issuerCik);
  const identity = resolved.validationStatus === "verified" ? resolved : null;
  const reconciliation = reconcileIssuerMetrics({
    ticker,
    identity,
    issuerCik,
    companyfacts: parsed.value.payload,
    filingObservations: [],
  });

  const calculated = calculateMetrics(facts, industryGroupFor(input.sector ?? null, input.industry ?? null));
  const quarters = quarterDerivations(issuerCik, contentHash, facts);
  const metrics: DerivedCanonicalMetric[] = [];

  for (const metric of REQUIRED_RECONCILED_METRICS) {
    const result = reconciliation.find((row) => row.metric === metric);
    const selected = result?.selected;
    const refs = selected
      ? observations
        .filter((row) =>
          row.concept === selected.concept
          && row.periodEnd === selected.periodEnd
          && (row.periodStart ?? "") === (selected.periodStart ?? "")
          && (row.unit ?? "") === (selected.unit ?? "")
          && row.value != null
          && selected.value != null
          && nearlyEqual(row.value, selected.value)
          && (row.accession ?? "") === (selected.accession ?? ""),
        )
        .map((row) => row.observationRef)
      : [];
    const eligible = Boolean(result && reconciliationAllowsScoring(result) && refs.length > 0);
    metrics.push(derivedMetric({
      issuerCik,
      ticker,
      metric,
      value: eligible ? (result?.selected?.value ?? null) : null,
      periodEnd: result?.periodEnd ?? null,
      status: result?.status ?? "MISSING",
      scoringEligible: eligible,
      rejectionReason: eligible ? null : (result?.selectionReason ?? `${metric} is unavailable`),
      sourceObservationRefs: refs,
      evidenceHash: contentHash,
      validatedAt: input.retrievedAt,
    }));
  }

  const revenue = metrics.find((row) => row.metric === "annual_revenue");
  const income = metrics.find((row) => row.metric === "net_income");
  const marginEligible = Boolean(
    revenue?.scoringEligible
    && income?.scoringEligible
    && revenue.value != null
    && income.value != null
    && revenue.value !== 0
    && revenue.periodEnd
    && revenue.periodEnd === income.periodEnd,
  );
  metrics.push(derivedMetric({
    issuerCik,
    ticker,
    metric: "net_margin",
    value: marginEligible ? (income!.value as number) / (revenue!.value as number) : null,
    periodEnd: revenue?.periodEnd ?? null,
    status: marginEligible ? "ACCEPTED" : "MISSING",
    scoringEligible: marginEligible,
    rejectionReason: marginEligible ? null : "net margin requires accepted same-period revenue and net income",
    sourceObservationRefs: marginEligible ? [...revenue!.sourceObservationRefs, ...income!.sourceObservationRefs] : [],
    evidenceHash: contentHash,
    validatedAt: input.retrievedAt,
  }));

  const ttm = calculated.find((row) => row.metric === "ttm_diluted_eps");
  const epsQuarters = discreteQuarters((conceptFacts(facts, ["EarningsPerShareDiluted"])?.facts ?? []).filter((fact) => fact.unit === "USD/shares" || fact.currency === "USD")).slice(0, 4);
  const ttmRefs = epsQuarters.flatMap((quarter) => {
    const match = quarters.find((row) => row.concept === "EarningsPerShareDiluted" && row.periodEnd === quarter.fact.end && row.unit === quarter.fact.unit);
    return match?.sourceObservationRefs ?? [sourceRefForFact(issuerCik, contentHash, quarter.fact)];
  });
  const ttmEligible = Boolean(ttm?.reliable && ttm.accepted != null && epsQuarters.length === 4);
  metrics.push(derivedMetric({
    issuerCik,
    ticker,
    metric: "ttm_diluted_eps",
    value: ttmEligible ? ttm!.accepted : null,
    periodEnd: ttm?.end ?? epsQuarters[0]?.fact.end ?? null,
    status: ttmEligible ? "ACCEPTED" : "INSUFFICIENT_HISTORY",
    scoringEligible: ttmEligible,
    rejectionReason: ttmEligible ? null : (ttm?.reason ?? "fewer than four discrete quarters are available"),
    sourceObservationRefs: ttmEligible ? ttmRefs : [],
    evidenceHash: contentHash,
    validatedAt: input.retrievedAt,
  }));

  metrics.sort(metricSort);

  const draft: CanonicalDerivationResult = {
    accepted: true,
    reason: null,
    ticker,
    issuerCik,
    evidenceHash: contentHash,
    observationCount: extracted.length,
    eligibleObservationCount: observations.filter((row) => row.eligible).length,
    observations,
    excludedObservations,
    quarters,
    reconciliation,
    metrics,
    filingExclusions: filing.exclusions,
    integrity: { accepted: true, reasons: [] },
  };
  const integrity = validateCanonicalDerivationIntegrity(draft);
  if (!integrity.accepted) {
    return {
      ...draft,
      accepted: false,
      reason: integrity.reasons[0] ?? "canonical derivation integrity failed",
      metrics: [],
      integrity,
    };
  }

  const persistError = persistLocalMetrics(input.store, input.persistLocal, metrics);
  if (persistError) {
    return {
      ...draft,
      accepted: false,
      reason: persistError,
      metrics: [],
      integrity: { accepted: false, reasons: [persistError] },
    };
  }

  return { ...draft, integrity };
}

export function deriveReconciledIssuerEvidence(ticker: string, retrievedAt: string, extras: Omit<CanonicalDerivationInput, "ticker" | "issuerCik" | "rawPayload" | "expectedHash" | "retrievedAt"> = {}) {
  const fixture = RECONCILED_COMPANYFACTS_EVIDENCE.find((row) => row.ticker === normalizeAssetScoreTicker(ticker));
  if (!fixture) {
    return deriveCanonicalIssuerEvidence({
      ticker,
      issuerCik: "",
      rawPayload: null,
      retrievedAt,
      ...extras,
    });
  }
  const loaded = loadReconciledCompanyfactsFixture(fixture.issuerCik);
  return deriveCanonicalIssuerEvidence({
    ticker: fixture.ticker,
    issuerCik: fixture.issuerCik,
    rawPayload: loaded?.rawPayload ?? null,
    expectedHash: fixture.contentHash,
    retrievedAt,
    ...extras,
  });
}

export function reproduceCanonicalDerivation(input: CanonicalDerivationInput) {
  const first = deriveCanonicalIssuerEvidence(input);
  const second = deriveCanonicalIssuerEvidence(input);
  const same = JSON.stringify({
    metrics: first.metrics,
    reconciliation: first.reconciliation.map((row) => [row.metric, row.status, row.selected?.value ?? null, row.periodEnd]),
    quarters: first.quarters,
  }) === JSON.stringify({
    metrics: second.metrics,
    reconciliation: second.reconciliation.map((row) => [row.metric, row.status, row.selected?.value ?? null, row.periodEnd]),
    quarters: second.quarters,
  });
  return { first, second, same };
}

export function quarterlyMetricStatus(input: {
  ticker: string;
  issuerCik: string;
  companyfacts: unknown;
  metric: string;
}) {
  return reconcileCanonicalMetric({
    metric: input.metric,
    ticker: input.ticker,
    issuerCik: input.issuerCik,
    companyfacts: input.companyfacts,
    requiredPeriodKind: "quarter",
    filingObservations: [],
  });
}
