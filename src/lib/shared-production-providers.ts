import { accountedMarketstackPage } from "./marketstack-accounted";
import { normalizeBars, planAdjustments, type RawBar, type SplitEvent } from "./corporate-actions";
import { metricRowsFromFacts } from "./on-demand-sec";
import { createProductionSecProvider } from "./on-demand-providers";
import type { SharedRefreshProviders } from "./shared-on-demand";
import { barHistorySinceDate, financialScoringInputs } from "./scoring-inputs";

function takeNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Production providers for the shared on-demand path.
 * Marketstack attempts reserve shared quota before each external request.
 * SEC facts are mapped with the existing metric functions and are not duplicated into a second fact store.
 */
export function createSharedProductionProviders(): SharedRefreshProviders {
  const sec = createProductionSecProvider();
  return {
    async fetchLatest(ticker: string) {
      const page = await accountedMarketstackPage<Record<string, unknown>>("on_demand", "/v2/eod/latest", { symbols: ticker });
      const row = page.data[0];
      const close = takeNumber(row?.close);
      const date = typeof row?.date === "string" ? row.date.slice(0, 10) : "";
      if (!row || close == null || close <= 0 || !date) throw new Error("Marketstack latest price is unavailable.");
      return {
        trading_date: date,
        close,
        exchange: typeof row.exchange_code === "string" ? row.exchange_code : null,
      };
    },
    async fetchHistory(ticker: string) {
      const fromDate = barHistorySinceDate();
      const bars: RawBar[] = [];
      let offset = 0;
      let total = 0;
      do {
        const page = await accountedMarketstackPage<Record<string, unknown>>("on_demand", "/v2/eod", {
          symbols: ticker,
          date_from: fromDate,
          sort: "ASC",
          limit: 1000,
          offset,
        });
        total = page.pagination.total;
        if (!page.data.length) break;
        for (const row of page.data) {
          const close = takeNumber(row.close);
          const date = typeof row.date === "string" ? row.date.slice(0, 10) : "";
          if (!date || close == null || close <= 0) continue;
          bars.push({
            date,
            open: takeNumber(row.open),
            high: takeNumber(row.high),
            low: takeNumber(row.low),
            close,
            volume: takeNumber(row.volume),
          });
        }
        offset += page.pagination.count;
        if (!page.pagination.count) break;
      } while (offset < total && offset < 5000);

      const events: SplitEvent[] = [];
      const splits = await accountedMarketstackPage<Record<string, unknown>>("on_demand", "/v2/splits", {
        symbols: ticker,
        date_from: fromDate,
        sort: "ASC",
        limit: 1000,
        offset: 0,
      });
      for (const row of splits.data) {
        const factor = takeNumber(row.split_factor);
        const date = typeof row.date === "string" ? row.date.slice(0, 10) : "";
        if (factor == null || !date) continue;
        events.push({ symbol: ticker, date, factor });
      }
      const decisions = planAdjustments(bars, events);
      return normalizeBars(bars, decisions).map((bar) => ({
        trading_date: bar.date,
        high: bar.high,
        low: bar.low,
        close: bar.close,
      }));
    },
    async fetchFundamentals(ticker: string) {
      const identity = await sec.resolveIdentity(ticker);
      if (!identity) throw new Error(`missing CIK for ${ticker}`);
      if (!identity.eligibleUs) throw new Error(`unsupported ticker ${ticker}`);
      const facts = await sec.fetchCompanyFacts(identity.cik);
      const metrics = metricRowsFromFacts(ticker, facts, identity, new Date().toISOString());
      const inputs = financialScoringInputs(ticker, metrics, { coverageGates: false });
      return {
        name: identity.name,
        sector: identity.sector,
        industry: identity.industry,
        revenueGrowth: inputs.revenueGrowth,
        netMargin: inputs.netMargin,
        currentRatio: inputs.currentRatio,
        debtToEquity: inputs.debtToEquity,
        eps: inputs.eps,
        shares: inputs.shares,
        accession: metrics.find((row) => row.accession)?.accession ?? null,
        revenue: inputs.revenue,
        operatingIncome: inputs.operatingIncome,
        shareholdersEquity: inputs.shareholdersEquity,
        operatingCashFlow: inputs.operatingCashFlow,
        cash: inputs.cash,
        currentLiabilities: inputs.currentLiabilities,
        currentAssets: inputs.currentAssets,
        inventory: inputs.inventory,
        totalDebt: inputs.totalDebt,
        interestExpense: inputs.interestExpense,
        exceptionalGainLoss: inputs.exceptionalGainLoss,
        statementDate: inputs.statementDate,
      };
    },
  };
}
