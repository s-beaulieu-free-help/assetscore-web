import { incomeConceptsAreEquivalent } from "./accounting-boundaries";
import { classFactCompatibility, isClassDependentConcept, type SecurityIdentity } from "./security-identity";
import type { FilingObservation } from "./xbrl-observation";

export type ReviewDecision = {
  accepted: false;
  status: "PENDING_ACCOUNTING_APPROVAL" | "REJECTED";
  reason: string;
  observation: FilingObservation | null;
};

function rejected(reason: string, observation: FilingObservation | null = null): ReviewDecision {
  return { accepted: false, status: "REJECTED", reason, observation };
}

/**
 * Review helpers refuse incorrect class, period, unit, and concept selection.
 * They do not approve a filing observation for scoring.
 */
export function reviewListedClassObservation(identity: SecurityIdentity, observation: FilingObservation): ReviewDecision {
  if (!isClassDependentConcept(observation.localName)) {
    return { accepted: false, status: "PENDING_ACCOUNTING_APPROVAL", reason: "concept is not class-dependent", observation };
  }
  const compatibility = classFactCompatibility(identity, {
    concept: observation.localName,
    dimensions: observation.memberValues,
    undimensioned: observation.memberValues.length === 0,
  });
  if (compatibility.status !== "compatible") {
    return rejected(compatibility.reason, observation);
  }
  return {
    accepted: false,
    status: "PENDING_ACCOUNTING_APPROVAL",
    reason: "class-compatible observation remains pending accounting approval",
    observation,
  };
}

export function reviewDilutedEpsCandidate(observation: FilingObservation, expectedPeriodEnd: string, expectedUnit = "USD/shares"): ReviewDecision {
  if (observation.localName === "EarningsPerShareBasic") {
    return rejected("basic EPS is not diluted EPS", observation);
  }
  if (!incomeConceptsAreEquivalent(observation.localName, "EarningsPerShareDiluted")) {
    return rejected(`concept ${observation.localName} is not treated as EarningsPerShareDiluted`, observation);
  }
  if (observation.periodEnd !== expectedPeriodEnd || observation.periodKind !== "annual") {
    return rejected("period is not the requested annual diluted EPS period", observation);
  }
  const unit = observation.normalizedUnit ?? observation.originalUnit;
  if (unit && unit !== expectedUnit) {
    return rejected(`unit ${unit} is not ${expectedUnit}`, observation);
  }
  if (observation.numericValue == null) {
    return rejected("missing diluted EPS is not converted to zero", observation);
  }
  return {
    accepted: false,
    status: "PENDING_ACCOUNTING_APPROVAL",
    reason: "diluted EPS observation is evidence only",
    observation,
  };
}

export function reviewPeriodEndShares(observation: FilingObservation): ReviewDecision {
  if (observation.localName === "WeightedAverageNumberOfDilutedSharesOutstanding" || observation.localName === "WeightedAverageNumberOfSharesOutstandingBasic") {
    return rejected("weighted-average shares are not period-end shares", observation);
  }
  if (observation.localName !== "EntityCommonStockSharesOutstanding" && observation.localName !== "CommonStockSharesOutstanding") {
    return rejected("observation is not a period-end share count", observation);
  }
  if (observation.periodKind !== "instant") {
    return rejected("period-end shares require an instant context", observation);
  }
  return {
    accepted: false,
    status: "PENDING_ACCOUNTING_APPROVAL",
    reason: "share-count observation remains pending accounting approval",
    observation,
  };
}

export function synthesizeMissingDilutedEps(observations: FilingObservation[]): ReviewDecision {
  const diluted = observations.find((item) => item.localName === "EarningsPerShareDiluted" && item.numericValue != null);
  if (diluted) {
    return {
      accepted: false,
      status: "PENDING_ACCOUNTING_APPROVAL",
      reason: "diluted EPS is present as a tagged observation and is not a synthesized value",
      observation: diluted,
    };
  }
  return rejected("missing diluted EPS is not synthesized from basic EPS or other concepts");
}

export function numericOrZero(observation: FilingObservation | null): ReviewDecision {
  if (!observation || observation.numericValue == null) {
    return rejected("missing values are not converted to zero", observation);
  }
  return {
    accepted: false,
    status: "PENDING_ACCOUNTING_APPROVAL",
    reason: "numeric observation remains evidence only",
    observation,
  };
}

export function detectAmendmentConflict(original: FilingObservation[], amendment: FilingObservation[]) {
  const conflicts: Array<{ original: FilingObservation; amendment: FilingObservation }> = [];
  for (const left of original) {
    const right = amendment.find((item) =>
      item.qualifiedConcept === left.qualifiedConcept
      && item.periodEnd === left.periodEnd
      && item.contextId === left.contextId
      && item.memberValues.join("|") === left.memberValues.join("|"),
    );
    if (right && left.numericValue != null && right.numericValue != null && left.numericValue !== right.numericValue) {
      conflicts.push({ original: left, amendment: right });
    }
  }
  return conflicts;
}
