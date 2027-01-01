import { buildHoldingSnapshots, closeOnOrBefore } from "./portfolio-history";

export type JobHolding = { portfolioId: string; ticker: string; shares: number };
export type JobPrice = { date: string; price: number };

export type PlannedHistoryDay = { portfolio_id: string; snapshot_date: string; currency: string };
export type PlannedHoldingRow = ReturnType<typeof buildHoldingSnapshots>[number];

export function planPortfolioHistorySnapshot(input: {
  snapshotDate: string;
  portfolioIds: string[];
  holdings: JobHolding[];
  knownPortfolioIds: Set<string>;
  prices: Map<string, JobPrice[]>;
}) {
  const holdingsByPortfolio = new Map<string, { ticker: string; shares: number }[]>();
  for (const row of input.holdings) {
    if (!(row.shares > 0)) continue;
    const list = holdingsByPortfolio.get(row.portfolioId) ?? [];
    list.push({ ticker: row.ticker.toUpperCase(), shares: row.shares });
    holdingsByPortfolio.set(row.portfolioId, list);
  }

  const days: PlannedHistoryDay[] = [];
  const rows: PlannedHoldingRow[] = [];
  const skipped: Array<{ portfolioId: string; reason: string }> = [];

  for (const portfolioId of input.portfolioIds) {
    const positions = holdingsByPortfolio.get(portfolioId) ?? [];
    if (positions.length === 0) {
      if (input.knownPortfolioIds.has(portfolioId)) {
        days.push({ portfolio_id: portfolioId, snapshot_date: input.snapshotDate, currency: "USD" });
      }
      continue;
    }
    const ready = positions.every((position) => closeOnOrBefore(input.prices.get(position.ticker) ?? [], input.snapshotDate));
    if (!ready) {
      skipped.push({ portfolioId, reason: "missing-price" });
      continue;
    }
    days.push({ portfolio_id: portfolioId, snapshot_date: input.snapshotDate, currency: "USD" });
    rows.push(
      ...buildHoldingSnapshots({
        portfolioId,
        snapshotDate: input.snapshotDate,
        holdings: positions,
        prices: positions.flatMap((position) =>
          (input.prices.get(position.ticker) ?? []).map((price) => ({ ticker: position.ticker, ...price })),
        ),
      }),
    );
  }

  return { days, rows, skipped };
}
