import { membershipRecords, type MembershipMember, type MembershipRecord } from "./index-membership";

export type PublishedScoreRow = {
  symbol: string;
  name: string;
  score: number;
  band: string;
  indexes: string[];
  price: number | null;
  marketCap: number | null;
  pe: number | null;
  annualPe: number | null;
  revenueGrowth: number | null;
  netMargin: number | null;
  currentRatio: number | null;
  debtToEquity: number | null;
  value: number | null;
  growth: number | null;
  quality: number | null;
  health: number | null;
  momentum: number | null;
  sector: string | null;
  industry: string | null;
  industryGroup: string;
  methodologyVersion: "3";
};

export type RankingPublication = {
  publishedAt: string;
  membership: MembershipRecord[];
  unavailable: Array<{ symbol: string; name: string; indexes: string[]; reason: string }>;
  universe: PublishedScoreRow[];
};

export function assembleRankingPublication(input: {
  publishedAt: string;
  members: MembershipMember[];
  scored: PublishedScoreRow[];
  reasons: Map<string, string>;
}): RankingPublication {
  const scoredSymbols = new Set(input.scored.map((row) => row.symbol));
  for (const row of input.scored) {
    if (!Number.isFinite(row.score)) {
      throw new Error(`Refusing to publish a fabricated or invalid score for ${row.symbol}.`);
    }
  }
  const membership = membershipRecords(input.members, scoredSymbols, input.reasons);
  const unavailable = membership
    .filter((row) => row.status === "unavailable")
    .map((row) => ({
      symbol: row.symbol,
      name: row.name,
      indexes: row.indexes,
      reason: row.reason ?? "missing-score",
    }));
  return {
    publishedAt: input.publishedAt,
    membership,
    unavailable,
    universe: input.scored,
  };
}
