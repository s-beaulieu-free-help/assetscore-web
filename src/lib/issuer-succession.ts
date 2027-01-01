/**
 * Predecessor/successor identity and continuity policy.
 * A corporate relationship is not a fact-transfer rule.
 */

import { normalizeCik, registrantIdentity, type IdentityEvidence, type RegistrantIdentity } from "./security-identity";

export type ContinuityClassification =
  | "CONTINUITY_SUPPORTED"
  | "CONTINUITY_NOT_SUPPORTED"
  | "ACCOUNTING_REVIEW_REQUIRED"
  | "INSUFFICIENT_EVIDENCE";

export type IssuerSuccession = {
  predecessorCik: string;
  successorCik: string;
  listedTicker: string | null;
  eventFilingDate: string | null;
  delistingNoticeDate: string | null;
  legalEffectiveDate: string | null;
  continuityClassification: ContinuityClassification;
  factTransferApproved: false;
  evidence: IdentityEvidence[];
};

function evidence(source: string, detail: string): IdentityEvidence {
  return { source, detail };
}

/**
 * Local metadata records a July 2026 successor/predecessor event.
 * Filing text that would establish legal terms or accounting continuity is not
 * present locally, so fact transfer remains unapproved.
 */
export const ISSUER_SUCCESSIONS: readonly IssuerSuccession[] = [
  {
    predecessorCik: "0000034088",
    successorCik: "0002115436",
    listedTicker: "XOM",
    eventFilingDate: "2026-07-01",
    delistingNoticeDate: "2026-07-02",
    legalEffectiveDate: null,
    continuityClassification: "INSUFFICIENT_EVIDENCE",
    factTransferApproved: false,
    evidence: [
      evidence("submissions-0002115436.json", "8-K12B accession 0001193125-26-291990 filed 2026-07-01; current ticker XOM; EIN 414104094"),
      evidence("submissions-0000034088.json", "8-K accession 0001193125-26-291986 filed 2026-07-01; 25-NSE accession 0000876661-26-000593 filed 2026-07-02; ticker list empty; EIN 135409005"),
      evidence("company_tickers.json", "ticker XOM maps only to CIK 2115436"),
      evidence("local filing HTML", "8-K12B, predecessor 8-K, and Holdings 10-Q HTML are not present locally"),
    ],
  },
];

export type ContinuityCase = {
  id: string;
  classification: ContinuityClassification;
  reason: string;
};

export const CONTINUITY_CASES: readonly ContinuityCase[] = [
  {
    id: "legal_merger_or_reorganization",
    classification: "INSUFFICIENT_EVIDENCE",
    reason: "Local submissions record successor 8-K12B and predecessor 8-K/25-NSE dates, but the filing text that would establish the legal transaction is not available locally.",
  },
  {
    id: "accounting_acquirer_versus_legal_acquirer",
    classification: "INSUFFICIENT_EVIDENCE",
    reason: "No local filing identifies the accounting acquirer or whether reverse-acquisition presentation applies.",
  },
  {
    id: "predecessor_and_successor_periods",
    classification: "ACCOUNTING_REVIEW_REQUIRED",
    reason: "Holdings Companyfacts include predecessor accession 0000034088-26-000093 and successor accession 0002115436-26-000020. Period attribution across the reporting-entity change requires accounting review and is not approved.",
  },
  {
    id: "financial_statement_presentation",
    classification: "INSUFFICIENT_EVIDENCE",
    reason: "Successor 10-Q HTML is not present locally, so predecessor/successor statement presentation cannot be verified.",
  },
  {
    id: "comparative_periods",
    classification: "ACCOUNTING_REVIEW_REQUIRED",
    reason: "Holdings 10-Q Companyfacts include comparative instants and prior share counts. Comparative presentation is not proof that predecessor annual facts may score the successor.",
  },
  {
    id: "continuing_operations",
    classification: "INSUFFICIENT_EVIDENCE",
    reason: "No local filing text establishes whether operations continued in the same reporting entity.",
  },
  {
    id: "change_in_reporting_entity",
    classification: "CONTINUITY_NOT_SUPPORTED",
    reason: "The predecessor and successor are different registrants with different CIKs and EINs. A reporting-entity change does not automatically transfer facts.",
  },
  {
    id: "share_class_and_capital_structure",
    classification: "INSUFFICIENT_EVIDENCE",
    reason: "Current XOM listed-class membership remains unverified. Predecessor class evidence is not copied onto the successor.",
  },
  {
    id: "fiscal_year",
    classification: "CONTINUITY_NOT_SUPPORTED",
    reason: "Both registrants report a December 31 fiscal year-end. A shared fiscal calendar is not continuity approval.",
  },
  {
    id: "consolidated_versus_parent_only",
    classification: "INSUFFICIENT_EVIDENCE",
    reason: "Local evidence does not establish whether successor statements are a continuation of the predecessor consolidated group.",
  },
  {
    id: "ticker_continuity",
    classification: "CONTINUITY_NOT_SUPPORTED",
    reason: "The listed ticker remaining XOM does not transfer predecessor observations to the successor registrant.",
  },
  {
    id: "financial_value_similarity",
    classification: "CONTINUITY_NOT_SUPPORTED",
    reason: "Similar financial values are not evidence of reporting continuity.",
  },
];

export function accessionRegistrantCik(accession: string | null | undefined): string | null {
  if (!accession) return null;
  const prefix = String(accession).trim().split("-")[0] ?? "";
  return normalizeCik(prefix);
}

export function knownRegistrantForAccession(accession: string | null | undefined): RegistrantIdentity | null {
  const cik = accessionRegistrantCik(accession);
  return cik ? registrantIdentity(cik) : null;
}

export function successionForCik(cik: string | number | null | undefined): IssuerSuccession | null {
  const normalized = normalizeCik(cik);
  if (!normalized) return null;
  return ISSUER_SUCCESSIONS.find((row) => row.predecessorCik === normalized || row.successorCik === normalized) ?? null;
}

export function relatedRegistrantCik(cik: string | number | null | undefined): string | null {
  const normalized = normalizeCik(cik);
  const succession = successionForCik(normalized);
  if (!normalized || !succession) return null;
  return succession.predecessorCik === normalized ? succession.successorCik : succession.predecessorCik;
}

export function continuityAllowsFactTransfer(fromCik: string | number | null | undefined, toCik: string | number | null | undefined): boolean {
  const from = normalizeCik(fromCik);
  const to = normalizeCik(toCik);
  if (!from || !to || from === to) return false;
  const succession = ISSUER_SUCCESSIONS.find((row) =>
    (row.predecessorCik === from && row.successorCik === to)
    || (row.successorCik === from && row.predecessorCik === to),
  );
  return Boolean(succession?.factTransferApproved);
}

export function observationContinuityDecision(input: {
  issuerCik: string | number | null | undefined;
  accession?: string | null;
  entityCik?: string | null;
}): { allowed: boolean; classification: ContinuityClassification | null; reason: string | null } {
  const issuer = normalizeCik(input.issuerCik);
  if (!issuer) return { allowed: true, classification: null, reason: null };

  const entity = normalizeCik(input.entityCik);
  if (entity && entity !== issuer && !continuityAllowsFactTransfer(entity, issuer)) {
    const related = relatedRegistrantCik(issuer) === entity;
    return {
      allowed: false,
      classification: related ? "INSUFFICIENT_EVIDENCE" : "CONTINUITY_NOT_SUPPORTED",
      reason: related
        ? "predecessor or successor observation is not transferable without an approved continuity basis"
        : "observation entity CIK belongs to a different registrant",
    };
  }

  const accessionCik = accessionRegistrantCik(input.accession);
  const known = accessionCik ? registrantIdentity(accessionCik) : null;
  if (known && accessionCik && accessionCik !== issuer && !continuityAllowsFactTransfer(accessionCik, issuer)) {
    const related = relatedRegistrantCik(issuer) === accessionCik;
    return {
      allowed: false,
      classification: related ? "INSUFFICIENT_EVIDENCE" : "CONTINUITY_NOT_SUPPORTED",
      reason: related
        ? "accession belongs to a related predecessor or successor registrant and fact transfer is not approved"
        : "accession belongs to a different known registrant",
    };
  }

  return { allowed: true, classification: null, reason: null };
}
