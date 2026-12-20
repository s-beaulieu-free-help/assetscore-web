import { accountedMarketstackPage } from "./marketstack-accounted";
import { normalizeBars, planAdjustments, type RawBar, type SplitEvent } from "./corporate-actions";
import { metricRowsFromFacts } from "./on-demand-sec";
import { createProductionSecProvider } from "./on-demand-providers";
import { barHistorySinceDate } from "./validated-snapshot";
import type { SharedRefreshProviders } from "./shared-on-demand";

function takeNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function latestMetric(rows: ReturnType<typeof metricRowsFromFacts>, name: string): number | null {
  const matched = rows
    .filter(
      (row) =>
        row.concept === `metric:${name}` &&
        row.validation_status === "valid" &&
        row.value != null &&
        Number.isFinite(Number(row.value)),
    )
    .sort((left, right) => String(right.period_end).localeCompare(String(left.period_end)));
  return matched[0]?.value == null ? null : Number(matched[0].value);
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
      return {
        name: identity.name,
        sector: identity.sector,
        industry: identity.industry,
        revenueGrowth: latestMetric(metrics, "revenue_growth"),
        netMargin: latestMetric(metrics, "net_margin"),
        currentRatio: latestMetric(metrics, "current_ratio"),
        debtToEquity: latestMetric(metrics, "debt_to_equity"),
        eps: latestMetric(metrics, "ttm_diluted_eps"),
        shares: latestMetric(metrics, "shares_outstanding"),
        accession: metrics.find((row) => row.accession)?.accession ?? null,
      };
    },
  };
}
