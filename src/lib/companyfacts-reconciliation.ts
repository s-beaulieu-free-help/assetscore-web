import { observationContinuityDecision } from "./issuer-succession";
import { classFactCompatibility, filingObservationMatchesIssuer, isClassDependentConcept, type SecurityIdentity } from "./security-identity";
import { evaluateMetricFreshness } from "./metric-freshness";
import type { FilingObservation } from "./xbrl-observation";

export type ReconciliationClass =
  | "COMPANYFACTS_MATCH"
  | "COMPANYFACTS_MISSING"
  | "COMPANYFACTS_STALE"
  | "COMPANYFACTS_DIMENSION_MISSING"
  | "COMPANYFACTS_CONCEPT_DIFFERENT"
  | "FILING_EXTENSION_CONCEPT"
  | "FILING_CONFLICT"
  | "FILING_CONTEXT_UNVERIFIED"
  | "IDENTITY_UNVERIFIED";

export type ReconciliationCandidate = {
  observation: FilingObservation;
  classification: ReconciliationClass;
  companyfactsValue: number | null;
  companyfactsPeriodEnd: string | null;
  freshness: string;
  classCompatibility: string | null;
  suitableForLaterCanonicalReview: boolean;
  scoringEligible: false;
  reason: string;
};

type CompanyfactsRow = {
  start?: string;
  end?: string;
  val?: number;
  form?: string;
  filed?: string;
  accn?: string;
};

type CompanyfactsPayload = {
  facts?: Record<string, Record<string, { units?: Record<string, CompanyfactsRow[]> }>>;
};

function companyfactsRows(payload: CompanyfactsPayload | null, namespace: string, concept: string): CompanyfactsRow[] {
  if (!payload?.facts) return [];
  const taxonomy = namespace === "dei" ? "dei" : namespace === "ifrs-full" ? "ifrs-full" : "us-gaap";
  const units = payload.facts[taxonomy]?.[concept]?.units ?? payload.facts["us-gaap"]?.[concept]?.units ?? payload.facts.dei?.[concept]?.units;
  if (!units) return [];
  return Object.values(units).flat();
}

function nearlyEqual(left: number, right: number) {
  return Math.abs(left - right) <= Math.max(1e-6, Math.abs(right) * 1e-9);
}

/**
 * Classifies filing observations against a Companyfacts snapshot.
 * Candidates are preserved. No observation is selected for scoring.
 */
export function reconcileFilingObservations(options: {
  observations: FilingObservation[];
  companyfacts: CompanyfactsPayload | null;
  identity: SecurityIdentity | null;
}): ReconciliationCandidate[] {
  return options.observations.map((observation) => {
    const identity = options.identity;
    let classCompatibility: string | null = null;
    if (identity && isClassDependentConcept(observation.localName)) {
      classCompatibility = classFactCompatibility(identity, {
        concept: observation.localName,
        dimensions: observation.memberValues,
        undimensioned: observation.memberValues.length === 0,
      }).status;
    }
    const freshness = evaluateMetricFreshness({
      metric: observation.localName,
      concept: observation.qualifiedConcept,
      value: observation.numericValue,
      periodStart: observation.periodStart,
      periodEnd: observation.periodEnd,
      filed: observation.filingDate,
      form: observation.form,
      unit: observation.normalizedUnit,
      dimensions: observation.memberValues,
      identity,
      requiredPeriodKind: observation.periodKind === "annual" ? "annual" : observation.periodKind === "quarter" ? "quarter" : observation.periodKind === "instant" ? "instant" : undefined,
      latestCompatiblePeriodEnd: observation.reportDate,
    }).status;

    const base = {
      observation,
      companyfactsValue: null as number | null,
      companyfactsPeriodEnd: null as string | null,
      freshness,
      classCompatibility,
      suitableForLaterCanonicalReview: false,
      scoringEligible: false as const,
    };

    if (!identity || identity.validationStatus !== "verified") {
      return { ...base, classification: "IDENTITY_UNVERIFIED" as const, reason: "listed security identity is not verified" };
    }
    if (!filingObservationMatchesIssuer(observation, identity.cik)) {
      return { ...base, classification: "IDENTITY_UNVERIFIED" as const, reason: "filing entity CIK does not match the issuer" };
    }
    const continuity = observationContinuityDecision({
      issuerCik: identity.cik,
      accession: observation.accession,
      entityCik: observation.entityIdentifier,
    });
    if (!continuity.allowed) {
      return { ...base, classification: "IDENTITY_UNVERIFIED" as const, reason: continuity.reason ?? "predecessor or successor continuity is not approved" };
    }
    if (!observation.contextId || !observation.rawContext) {
      return { ...base, classification: "FILING_CONTEXT_UNVERIFIED" as const, reason: "filing context is missing or unverified" };
    }
    if (observation.conflict) {
      return { ...base, classification: "FILING_CONFLICT" as const, reason: "duplicate filing facts disagree" };
    }
    if (observation.issuerExtension) {
      return { ...base, classification: "FILING_EXTENSION_CONCEPT" as const, reason: "issuer taxonomy extension is preserved as evidence" };
    }
    if (!options.companyfacts) {
      return { ...base, classification: "COMPANYFACTS_MISSING" as const, reason: "Companyfacts snapshot is unavailable for comparison" };
    }

    const rows = companyfactsRows(options.companyfacts, observation.namespace, observation.localName);
    const latest = [...rows].sort((left, right) => String(left.end ?? "").localeCompare(String(right.end ?? ""))).at(-1) ?? null;
    if (observation.memberValues.length) {
      return {
        ...base,
        classification: "COMPANYFACTS_DIMENSION_MISSING" as const,
        companyfactsValue: latest?.val ?? null,
        companyfactsPeriodEnd: latest?.end ?? null,
        reason: "filing fact is dimensional and Companyfacts does not preserve that dimension",
      };
    }
    if (!rows.length) {
      const related = observation.localName === "EarningsPerShareDiluted"
        ? companyfactsRows(options.companyfacts, "us-gaap", "EarningsPerShareBasic")
        : [];
      if (related.length) {
        return {
          ...base,
          classification: "COMPANYFACTS_CONCEPT_DIFFERENT" as const,
          reason: "Companyfacts contains a different EPS concept; concepts are not treated as equivalent",
        };
      }
      return { ...base, classification: "COMPANYFACTS_MISSING" as const, reason: "concept is absent from Companyfacts" };
    }

    const samePeriod = rows.filter((row) => row.end === observation.periodEnd);
    if (!samePeriod.length) {
      if (latest?.end && observation.periodEnd && latest.end < observation.periodEnd) {
        return {
          ...base,
          classification: "COMPANYFACTS_STALE" as const,
          companyfactsValue: latest.val ?? null,
          companyfactsPeriodEnd: latest.end,
          reason: "Companyfacts latest period is older than the filing observation",
        };
      }
      return { ...base, classification: "COMPANYFACTS_MISSING" as const, reason: "Companyfacts has no observation for this period" };
    }
    const match = samePeriod.find((row) => row.val != null && observation.numericValue != null && nearlyEqual(row.val, observation.numericValue));
    if (match) {
      return {
        ...base,
        classification: "COMPANYFACTS_MATCH" as const,
        companyfactsValue: match.val ?? null,
        companyfactsPeriodEnd: match.end ?? null,
        suitableForLaterCanonicalReview: observation.accountingStatus === "EVIDENCE_ONLY" && classCompatibility !== "WRONG_CLASS" && classCompatibility !== "WRONG_DIMENSION",
        reason: "Companyfacts value matches the filing observation for the same concept and period",
      };
    }
    if (latest?.end && observation.periodEnd && latest.end < observation.periodEnd) {
      return {
        ...base,
        classification: "COMPANYFACTS_STALE" as const,
        companyfactsValue: latest.val ?? null,
        companyfactsPeriodEnd: latest.end,
        reason: "Companyfacts value is older than the filing observation",
      };
    }
    return {
      ...base,
      classification: "FILING_CONFLICT" as const,
      companyfactsValue: samePeriod[0]?.val ?? null,
      companyfactsPeriodEnd: samePeriod[0]?.end ?? null,
      reason: "filing and Companyfacts values disagree for the same concept and period",
    };
  });
}

export function reviewListedClassCandidates(candidates: ReconciliationCandidate[], identity: SecurityIdentity) {
  return candidates.filter((candidate) => {
    if (!isClassDependentConcept(candidate.observation.localName)) return false;
    const compatibility = classFactCompatibility(identity, {
      concept: candidate.observation.localName,
      dimensions: candidate.observation.memberValues,
      undimensioned: candidate.observation.memberValues.length === 0,
    });
    return compatibility.status === "compatible";
  });
}
