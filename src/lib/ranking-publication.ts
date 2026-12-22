export type ScoreStatus = "current" | "carried-forward" | "unavailable";

export type CanonicalMember = {
  symbol: string;
  name: string;
  indexes: string[];
};

export type PublishedScoreRow = {
  symbol: string;
  name: string;
  score: number | null;
  band: string | null;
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
  methodologyVersion: "3" | "4" | null;
  scoreStatus: ScoreStatus;
};

export type HistoryObservation = {
  symbol: string;
  name: string;
  asOf: string;
  methodologyVersion: string;
  industryGroup: string;
  score: number;
  value: number | null;
  growth: number | null;
  quality: number | null;
  health: number | null;
  momentum: number | null;
};

function finiteScore(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function canonicalMembers(
  lists: Array<{ id: string; members: Array<{ symbol: string; name: string }> }>,
  marketSymbol: (symbol: string) => string = (symbol) => symbol.replace(/\./g, "-"),
): CanonicalMember[] {
  const members = new Map<string, CanonicalMember>();
  for (const list of lists) {
    for (const member of list.members) {
      const symbol = marketSymbol(member.symbol);
      const existing = members.get(symbol);
      if (!existing) {
        members.set(symbol, { symbol, name: member.name, indexes: [list.id] });
        continue;
      }
      if (!existing.indexes.includes(list.id)) existing.indexes.push(list.id);
    }
  }
  return [...members.values()];
}

function unavailableRow(member: CanonicalMember, previous: PublishedScoreRow | undefined): PublishedScoreRow {
  return {
    symbol: member.symbol,
    name: previous?.name || member.name,
    score: null,
    band: null,
    indexes: member.indexes,
    price: null,
    marketCap: null,
    pe: null,
    annualPe: null,
    revenueGrowth: null,
    netMargin: null,
    currentRatio: null,
    debtToEquity: null,
    value: null,
    growth: null,
    quality: null,
    health: null,
    momentum: null,
    sector: previous?.sector ?? null,
    industry: previous?.industry ?? null,
    industryGroup: previous?.industryGroup || "general",
    methodologyVersion: null,
    scoreStatus: "unavailable",
  };
}

/**
 * Canonical membership is independent of whether a new score can be calculated.
 * A missing price, missing fundamentals, or missing score never removes a member.
 */
export function assembleCanonicalPublication(options: {
  members: CanonicalMember[];
  previous: Map<string, PublishedScoreRow>;
  current: Map<string, PublishedScoreRow>;
}): PublishedScoreRow[] {
  return options.members.map((member) => {
    const fresh = options.current.get(member.symbol);
    if (fresh && finiteScore(fresh.score) && fresh.methodologyVersion === "4") {
      return {
        ...fresh,
        symbol: member.symbol,
        name: fresh.name || member.name,
        indexes: member.indexes,
        scoreStatus: "current",
        methodologyVersion: "4",
      };
    }
    const prior = options.previous.get(member.symbol);
    if (prior && finiteScore(prior.score)) {
      return {
        ...prior,
        symbol: member.symbol,
        name: prior.name || member.name,
        indexes: member.indexes,
        score: prior.score,
        methodologyVersion: prior.methodologyVersion === "4" ? "4" : "3",
        scoreStatus: "carried-forward",
      };
    }
    return unavailableRow(member, prior);
  });
}

export function methodology4HistoryAppend(
  existing: HistoryObservation[],
  published: PublishedScoreRow[],
  asOf: string,
): HistoryObservation[] {
  const seen = new Set(existing.map((row) => `${row.symbol}|${row.asOf}|${row.methodologyVersion}`));
  const observations = [...existing];
  for (const row of published) {
    if (row.scoreStatus !== "current" || row.methodologyVersion !== "4" || !finiteScore(row.score)) continue;
    const key = `${row.symbol}|${asOf}|4`;
    if (seen.has(key)) continue;
    seen.add(key);
    observations.push({
      symbol: row.symbol,
      name: row.name,
      asOf,
      methodologyVersion: "4",
      industryGroup: row.industryGroup === "bank" || row.industryGroup === "insurance" || row.industryGroup === "reit" ? row.industryGroup : "general",
      score: row.score,
      value: row.value,
      growth: row.growth,
      quality: row.quality,
      health: row.health,
      momentum: row.momentum,
    });
  }
  return observations;
}

export function indexMembershipCounts(rows: Array<{ indexes: string[] }>) {
  const counts = { sp500: 0, nasdaq100: 0, dow: 0 };
  for (const row of rows) {
    if (row.indexes.includes("sp500")) counts.sp500 += 1;
    if (row.indexes.includes("nasdaq100")) counts.nasdaq100 += 1;
    if (row.indexes.includes("dow")) counts.dow += 1;
  }
  return counts;
}
