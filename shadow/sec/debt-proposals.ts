export type ProposalVerdict = "VERIFIED EQUIVALENT" | "NOT EQUIVALENT" | "INSUFFICIENT EVIDENCE";

export type DebtProposal = {
  ticker: string;
  company: string;
  mappingVersion: string;
  active: false;
  originalMapping: string;
  proposedMapping: string;
  accession: string;
  filed: string;
  periodEnd: string;
  debt: number;
  equity: number;
  currency: "USD";
  unit: "USD";
  calculatedRatio: number;
  verdict: ProposalVerdict;
  reason: string;
  reviewed: string;
};

export const MAPPING_VERSION = "proposal-1";
export const REVIEWED = "2026-12-03";

export const DEBT_PROPOSALS: DebtProposal[] = [
  {
    ticker: "PYPL",
    company: "PayPal",
    mappingVersion: MAPPING_VERSION,
    active: false,
    originalMapping: "none",
    proposedMapping: "LongTermDebtNoncurrent",
    accession: "0001633917-26-000024",
    filed: "2026-02-03",
    periodEnd: "2025-12-31",
    debt: 9_987_000_000,
    equity: 20_256_000_000,
    currency: "USD",
    unit: "USD",
    calculatedRatio: 9_987_000_000 / 20_256_000_000,
    verdict: "NOT EQUIVALENT",
    reason: "The same 10-K reports 1,397,000,000 of principal due within twelve months and a debt carrying amount of 11,459,000,000. Later filings of the same date report DebtCurrent of 1,596,000,000 and LongTermDebtCurrent of 1,396,000,000. The noncurrent tag is only part of the debt. A missing current-portion tag on the annual instant is not treated as zero.",
    reviewed: REVIEWED,
  },
  {
    ticker: "PGR",
    company: "Progressive Corporation",
    mappingVersion: MAPPING_VERSION,
    active: false,
    originalMapping: "none",
    proposedMapping: "DebtLongtermAndShorttermCombinedAmount",
    accession: "0000080661-26-000086",
    filed: "2026-03-02",
    periodEnd: "2025-12-31",
    debt: 6_897_000_000,
    equity: 30_323_000_000,
    currency: "USD",
    unit: "USD",
    calculatedRatio: 6_897_000_000 / 30_323_000_000,
    verdict: "INSUFFICIENT EVIDENCE",
    reason: "The current portion of long-term debt is explicitly zero, and operating leases are a separate 205,000,000. The same 10-K also reports DebtInstrumentCarryingAmount of 6,950,000,000. The two carrying amounts differ by 53,000,000, so the combined tag is not established as the only debt carrying amount.",
    reviewed: REVIEWED,
  },
  {
    ticker: "TRV",
    company: "Travelers Companies (The)",
    mappingVersion: MAPPING_VERSION,
    active: false,
    originalMapping: "none",
    proposedMapping: "DebtLongtermAndShorttermCombinedAmount",
    accession: "0000086312-26-000065",
    filed: "2026-02-12",
    periodEnd: "2025-12-31",
    debt: 9_267_000_000,
    equity: 32_894_000_000,
    currency: "USD",
    unit: "USD",
    calculatedRatio: 9_267_000_000 / 32_894_000_000,
    verdict: "INSUFFICIENT EVIDENCE",
    reason: "The same 10-K reports DebtCurrent of 300,000,000 and CommercialPaper of 100,000,000 beside the combined tag. No long-term debt tag ties those pieces to the 9,267,000,000 total. The tag is not assumed to include them, and they are not added, because either choice would be a different assembly.",
    reviewed: REVIEWED,
  },
];

export function activeDebtProposals() {
  return DEBT_PROPOSALS.filter((proposal) => proposal.active);
}

export function verifiedDebtProposals() {
  return DEBT_PROPOSALS.filter((proposal) => proposal.verdict === "VERIFIED EQUIVALENT");
}
