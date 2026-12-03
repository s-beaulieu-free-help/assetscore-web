export type DebtOutcome =
  | "EXACT_EQUIVALENT"
  | "PERIOD_OR_FILING_ERROR"
  | "UNIT_OR_CURRENCY_ERROR"
  | "ALTERNATIVE_TAG_EQUIVALENT"
  | "DEFINITION_MISMATCH"
  | "NO_ACCEPTED_VALUE"
  | "INSUFFICIENT_EVIDENCE";

export type DebtPresentation = {
  concept: string;
  value: number;
  unit: string;
  end: string;
  filed: string;
  accession: string | null;
  form: string | null;
  equivalent: boolean;
};

const LEASE_OR_OTHER = /Lease|Liabilities|Liability|Payable|Accrued|Preferred|Deposit|Pension|Tax/i;

export function agrees(left: number | null, right: number | null) {
  if (left == null || right == null || !Number.isFinite(left) || !Number.isFinite(right)) return false;
  const gap = Math.abs(left - right);
  return gap <= 0.005 || (right !== 0 && gap / Math.abs(right) <= 0.015);
}

export function equivalentDebtConcept(concept: string) {
  if (!concept || concept === "none" || LEASE_OR_OTHER.test(concept)) return false;
  const parts = concept.split("+");
  return parts.every((part) => [
    "LongTermDebt",
    "LongTermDebtNoncurrent",
    "DebtCurrent",
    "LongTermDebtCurrent",
    "ShortTermBorrowings",
    "DebtLongtermAndShorttermCombinedAmount",
    "Borrowings",
  ].includes(part));
}

export function classifyDebtCase(input: {
  published: number | null;
  currentConcept: string;
  currentRatio: number | null;
  currentUnit: string | null;
  equity: number | null;
  equityUnit: string | null;
  equityEnd: string | null;
  negativeEquity: boolean;
  sameDate: DebtPresentation[];
  priorComplete: DebtPresentation | null;
}) {
  if (input.negativeEquity) {
    return { outcome: "NO_ACCEPTED_VALUE" as DebtOutcome, proposed: null, reason: "Shareholders' equity is negative, so the existing rule does not use a debt ratio." };
  }
  if (input.published == null) {
    return { outcome: "NO_ACCEPTED_VALUE" as DebtOutcome, proposed: null, reason: "The published debt ratio is absent, so there is no figure to reproduce." };
  }
  const sameUnit = input.sameDate.filter((row) => input.equityUnit == null || row.unit === input.equityUnit);
  const equivalent = sameUnit.filter((row) => row.equivalent && row.end === input.equityEnd);
  const matching = equivalent.filter((row) => input.equity != null && input.equity > 0 && agrees(row.value / input.equity, input.published));
  const currentMatches = input.currentRatio != null && agrees(input.currentRatio, input.published);
  if (currentMatches && equivalentDebtConcept(input.currentConcept)) {
    return { outcome: "EXACT_EQUIVALENT" as DebtOutcome, proposed: null, reason: "The current non-lease debt carrying amount already reproduces the published ratio." };
  }
  if (input.currentUnit && input.equityUnit && input.currentUnit !== input.equityUnit) {
    return { outcome: "UNIT_OR_CURRENCY_ERROR" as DebtOutcome, proposed: null, reason: "The selected debt fact and the equity fact are not in the same unit, so the ratio is not accepted." };
  }
  const uniqueValues = new Set(matching.map((row) => row.value));
  if (matching.length === 1 || (matching.length > 1 && uniqueValues.size === 1)) {
    const chosen = matching[0];
    const currentIsLease = input.currentConcept !== "none" && !equivalentDebtConcept(input.currentConcept);
    if (input.currentConcept === "none" || currentIsLease) {
      return {
        outcome: "ALTERNATIVE_TAG_EQUIVALENT" as DebtOutcome,
        proposed: chosen,
        reason: currentIsLease
          ? "The current selection includes a lease or other non-debt carrying amount. One non-lease debt total on the same date reproduces the published ratio."
          : "No debt fact was selected, and one non-lease debt total on the equity date reproduces the published ratio.",
      };
    }
    return {
      outcome: "INSUFFICIENT_EVIDENCE" as DebtOutcome,
      proposed: null,
      reason: `Another non-lease presentation matches, but the current presentation ${input.currentConcept} is also a debt carrying amount. The matching tag is not adopted.`,
    };
  }
  if (matching.length > 1) {
    return { outcome: "INSUFFICIENT_EVIDENCE" as DebtOutcome, proposed: null, reason: "More than one non-lease debt total reproduces the published ratio, so none is adopted." };
  }
  if (input.priorComplete && input.equityEnd && input.priorComplete.end !== input.equityEnd && input.priorComplete.equivalent) {
    return {
      outcome: "INSUFFICIENT_EVIDENCE" as DebtOutcome,
      proposed: null,
      reason: `The latest equity date has no matching debt total. An earlier complete pair on ${input.priorComplete.end} uses ${input.priorComplete.concept}, but an older period is not substituted.`,
    };
  }
  if (!input.sameDate.length && !input.priorComplete) {
    return { outcome: "NO_ACCEPTED_VALUE" as DebtOutcome, proposed: null, reason: "Company facts contain no debt carrying amount on the equity date." };
  }
  return { outcome: "DEFINITION_MISMATCH" as DebtOutcome, proposed: null, reason: "The available debt carrying amounts do not reproduce the published ratio, and no equivalent tag was missed." };
}
