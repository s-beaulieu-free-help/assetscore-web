import { quoteCoversLatestCompletedSession } from "./quote-freshness";
import { lastExpectedUsSession } from "./us-market-calendar";

export type ScoreStatus = "current" | "carried-forward" | "unavailable";

export type CurrentRankingPriceGateReason =
  | "latest-price-missing"
  | "latest-price-invalid"
  | "latest-price-unvalidated"
  | "stale-price";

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
  priceTradingDate?: string | null;
  priceValidationStatus?: string | null;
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
  methodologyVersion: "3" | "4" | "5" | null;
  scoreStatus: ScoreStatus;
  unscoredReason?: string | null;
  availablePillars?: string[];
  missingPillars?: string[];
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

function completePillars(row: PublishedScoreRow) {
  return [row.value, row.growth, row.quality, row.health, row.momentum].every(finiteScore);
}

export function currentSessionPriceFields(now = new Date()) {
  return {
    priceTradingDate: lastExpectedUsSession(now),
    priceValidationStatus: "valid" as const,
  };
}

/**
 * Current ranking publication requires a validated latest price that covers
 * the last expected US trading session. Historical bars are never substituted
 * for latest_prices, and a stale price is never carried forward as current.
 */
export function currentRankingPriceGate(
  row: Pick<PublishedScoreRow, "price" | "priceTradingDate" | "priceValidationStatus"> | null | undefined,
  now = new Date(),
): { eligible: true; reason: null } | { eligible: false; reason: CurrentRankingPriceGateReason } {
  if (!row || row.price == null) return { eligible: false, reason: "latest-price-missing" };
  if (!Number.isFinite(row.price) || row.price <= 0) return { eligible: false, reason: "latest-price-invalid" };
  if (row.priceValidationStatus !== "valid") return { eligible: false, reason: "latest-price-unvalidated" };
  if (!quoteCoversLatestCompletedSession(row.priceTradingDate, now)) return { eligible: false, reason: "stale-price" };
  return { eligible: true, reason: null };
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

function unavailableRow(member: CanonicalMember, previous: PublishedScoreRow | undefined, fresh?: PublishedScoreRow): PublishedScoreRow {
  const source = fresh ?? previous;
  return {
    symbol: member.symbol,
    name: source?.name || member.name,
    score: null,
    band: null,
    indexes: member.indexes,
    price: fresh?.price ?? null,
    priceTradingDate: fresh?.priceTradingDate ?? null,
    priceValidationStatus: fresh?.priceValidationStatus ?? null,
    marketCap: fresh?.marketCap ?? null,
    pe: fresh?.pe ?? null,
    annualPe: fresh?.annualPe ?? null,
    revenueGrowth: fresh?.revenueGrowth ?? null,
    netMargin: fresh?.netMargin ?? null,
    currentRatio: fresh?.currentRatio ?? null,
    debtToEquity: fresh?.debtToEquity ?? null,
    value: fresh?.value ?? null,
    growth: fresh?.growth ?? null,
    quality: fresh?.quality ?? null,
    health: fresh?.health ?? null,
    momentum: fresh?.momentum ?? null,
    sector: source?.sector ?? null,
    industry: source?.industry ?? null,
    industryGroup: source?.industryGroup || "general",
    methodologyVersion: fresh?.methodologyVersion === "5" ? "5" : null,
    scoreStatus: "unavailable",
    unscoredReason: fresh?.unscoredReason ?? "insufficient-inputs",
    availablePillars: fresh?.availablePillars,
    missingPillars: fresh?.missingPillars,
  };
}

/**
 * Canonical membership is independent of whether a new score can be calculated.
 * A missing price, missing fundamentals, or missing score never removes a member.
 * Methodology 5 never carries a legacy score forward as a current score.
 */
export function assembleCanonicalPublication(options: {
  members: CanonicalMember[];
  previous: Map<string, PublishedScoreRow>;
  current: Map<string, PublishedScoreRow>;
  now?: Date;
}): PublishedScoreRow[] {
  const now = options.now ?? new Date();
  return options.members.map((member) => {
    const fresh = options.current.get(member.symbol);
    if (fresh && fresh.methodologyVersion === "5" && finiteScore(fresh.score) && completePillars(fresh)) {
      const priceGate = currentRankingPriceGate(fresh, now);
      if (!priceGate.eligible) {
        return unavailableRow(member, options.previous.get(member.symbol), {
          ...fresh,
          unscoredReason: priceGate.reason,
        });
      }
      return {
        ...fresh,
        symbol: member.symbol,
        name: fresh.name || member.name,
        indexes: member.indexes,
        scoreStatus: "current",
        methodologyVersion: "5",
        unscoredReason: null,
      };
    }
    const prior = options.previous.get(member.symbol);
    if (fresh && fresh.methodologyVersion === "5") {
      return unavailableRow(member, prior, fresh);
    }
    return unavailableRow(member, prior);
  });
}

export function methodology5HistoryAppend(
  existing: HistoryObservation[],
  published: PublishedScoreRow[],
  asOf: string,
): HistoryObservation[] {
  const seen = new Set(existing.map((row) => `${row.symbol}|${row.asOf}|${row.methodologyVersion}`));
  const observations = [...existing];
  for (const row of published) {
    if (row.scoreStatus !== "current" || row.methodologyVersion !== "5" || !finiteScore(row.score) || !completePillars(row)) continue;
    const key = `${row.symbol}|${asOf}|5`;
    if (seen.has(key)) continue;
    seen.add(key);
    observations.push({
      symbol: row.symbol,
      name: row.name,
      asOf,
      methodologyVersion: "5",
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

export function methodology4HistoryAppend(
  existing: HistoryObservation[],
  published: PublishedScoreRow[],
  asOf: string,
): HistoryObservation[] {
  return methodology5HistoryAppend(existing, published, asOf);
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
