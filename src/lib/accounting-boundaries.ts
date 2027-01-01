/**
 * Phase 1 accounting boundaries. These substitutions remain unapproved.
 * Freshness and identity layers must not silently authorize them.
 */

export const UNAPPROVED_ACCOUNTING_SUBSTITUTIONS = [
  "listed_class_mapping_beyond_verified_evidence",
  "available_to_common_income_replacing_consolidated_net_income",
  "def_14a_as_sole_annual_source",
  "annual_eps_as_ttm_outside_verified_fiscal_year_end",
  "untagged_eps_reconstruction",
  "sector_specific_cet1_rbc_ffo_scoring",
  "price_to_sales_substitution_for_unavailable_pe",
  "canonical_debt_relaxation",
  "predecessor_fact_transfer_without_approved_continuity",
] as const;

export type UnapprovedSubstitution = (typeof UNAPPROVED_ACCOUNTING_SUBSTITUTIONS)[number];

export function substitutionApproved(name: UnapprovedSubstitution): false {
  void name;
  return false;
}

export function incomeConceptsAreEquivalent(left: string, right: string): boolean {
  return left === right;
}
