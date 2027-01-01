import { incomeConceptsAreEquivalent } from "./accounting-boundaries";

export type ConceptRuleStatus = "approved" | "evidence_only" | "rejected" | "awaiting_accounting_approval";

export type ConceptRule = {
  metric: string;
  concept: string;
  status: ConceptRuleStatus;
  role: "primary" | "alternate" | "component" | "extension";
  reason: string;
};

export const REVENUE_CONCEPTS = [
  "Revenues",
  "SalesRevenueNet",
  "RevenueFromContractWithCustomerExcludingAssessedTax",
  "RevenueFromContractWithCustomerIncludingAssessedTax",
  "Revenue",
  "RevenuesNetOfInterestExpense",
  "RegulatedAndUnregulatedOperatingRevenue",
  "RealEstateRevenueNet",
] as const;

export const CONCEPT_PRECEDENCE_REGISTER: readonly ConceptRule[] = [
  { metric: "net_income", concept: "NetIncomeLoss", status: "approved", role: "primary", reason: "consolidated net income is the approved primary concept" },
  { metric: "net_income", concept: "NetIncomeLossAvailableToCommonStockholdersBasic", status: "awaiting_accounting_approval", role: "alternate", reason: "available-to-common income is not consolidated NetIncomeLoss" },
  { metric: "net_income", concept: "ProfitLoss", status: "awaiting_accounting_approval", role: "alternate", reason: "ProfitLoss is not automatically equivalent to NetIncomeLoss" },
  { metric: "annual_revenue", concept: "Revenues", status: "approved", role: "primary", reason: "existing total-revenue concept" },
  { metric: "annual_revenue", concept: "RevenueFromContractWithCustomerExcludingAssessedTax", status: "approved", role: "primary", reason: "existing contract-revenue concept used by the canonical revenue builder" },
  { metric: "annual_revenue", concept: "RevenueFromContractWithCustomerIncludingAssessedTax", status: "approved", role: "primary", reason: "existing contract-revenue concept used by the canonical revenue builder" },
  { metric: "annual_revenue", concept: "SalesRevenueNet", status: "approved", role: "primary", reason: "existing sales-revenue concept" },
  { metric: "operating_income", concept: "OperatingIncomeLoss", status: "approved", role: "primary", reason: "existing operating-income concept" },
  { metric: "operating_income", concept: "OperatingProfitLoss", status: "awaiting_accounting_approval", role: "alternate", reason: "similar name is not an approved equivalence" },
  { metric: "ttm_diluted_eps", concept: "EarningsPerShareDiluted", status: "approved", role: "primary", reason: "diluted EPS remains distinct from basic EPS" },
  { metric: "ttm_diluted_eps", concept: "EarningsPerShareBasic", status: "rejected", role: "alternate", reason: "basic EPS is not diluted EPS" },
  { metric: "ttm_diluted_eps", concept: "IncomeLossFromContinuingOperationsPerDilutedShare", status: "awaiting_accounting_approval", role: "alternate", reason: "continuing-operations diluted per-share amount is not approved as EarningsPerShareDiluted" },
  { metric: "ttm_diluted_eps", concept: "NetIncomeLossNetOfTaxPerOutstandingLimitedPartnershipUnitDiluted", status: "awaiting_accounting_approval", role: "alternate", reason: "partnership-unit diluted amount is not approved as listed-share EPS" },
  { metric: "shares_outstanding", concept: "EntityCommonStockSharesOutstanding", status: "approved", role: "primary", reason: "cover-page shares remain class-dependent" },
  { metric: "shares_outstanding", concept: "CommonStockSharesOutstanding", status: "approved", role: "primary", reason: "period-end common shares remain distinct from weighted-average shares" },
  { metric: "shares_outstanding", concept: "WeightedAverageNumberOfDilutedSharesOutstanding", status: "rejected", role: "alternate", reason: "weighted-average shares are not period-end shares" },
  { metric: "cash", concept: "CashAndCashEquivalentsAtCarryingValue", status: "approved", role: "primary", reason: "existing cash concept" },
  { metric: "total_debt", concept: "LongTermDebt", status: "evidence_only", role: "component", reason: "canonical debt assembly is unchanged and is not relaxed" },
];

const RULES_BY_METRIC = new Map<string, ConceptRule[]>();
for (const rule of CONCEPT_PRECEDENCE_REGISTER) {
  const list = RULES_BY_METRIC.get(rule.metric) ?? [];
  list.push(rule);
  RULES_BY_METRIC.set(rule.metric, list);
}

export function conceptRule(metric: string, concept: string): ConceptRule | null {
  return (RULES_BY_METRIC.get(registerMetric(metric)) ?? []).find((rule) => rule.concept === concept) ?? null;
}

function registerMetric(metric: string) {
  return metric === "annual_diluted_eps" ? "ttm_diluted_eps" : metric;
}

export function approvedConcepts(metric: string): string[] {
  if (metric === "annual_revenue") return [...REVENUE_CONCEPTS];
  return (RULES_BY_METRIC.get(registerMetric(metric)) ?? []).filter((rule) => rule.status === "approved" && rule.role === "primary").map((rule) => rule.concept);
}

export function alternateConcepts(metric: string): string[] {
  return (RULES_BY_METRIC.get(registerMetric(metric)) ?? []).filter((rule) => rule.role === "alternate").map((rule) => rule.concept);
}

export function conceptsAreApprovedEquivalent(metric: string, left: string, right: string) {
  if (left === right) return true;
  if (metric === "net_income") return incomeConceptsAreEquivalent(left, right);
  return false;
}

export function isIssuerExtension(namespace: string | null | undefined) {
  if (!namespace) return false;
  return !["us-gaap", "dei", "ifrs-full", "srt"].includes(namespace.toLowerCase());
}
