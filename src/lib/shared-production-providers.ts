import { accountedMarketstackPage } from "./marketstack-accounted";
import { normalizeBars, planAdjustments, type RawBar, type SplitEvent } from "./corporate-actions";
import path from "node:path";
import { createProductionSecProvider, getProductionSecPolicy } from "./on-demand-providers";
import { FilingDocumentCache } from "./filing-document-cache";
import { createSubmissionsLoader, FilingParseCache, refreshCanonicalFundamentals } from "./filing-acquisition";
import type { SharedRefreshProviders } from "./shared-on-demand";
import { barHistorySinceDate } from "./scoring-inputs";
import { scoreSharedRefreshEvidence } from "./canonical-stored-data";
import { canonicalSnapshotMetadata } from "./canonical-snapshot-integrity";
import type { ConfirmedSplit } from "./share-basis";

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
  const policy = getProductionSecPolicy();
  const filingCache = new FilingDocumentCache(path.join(process.cwd(), ".cache", "sec-filings"), policy);
  const parseCache = new FilingParseCache();
  const loadSubmissions = createSubmissionsLoader(policy);
  const splitsByTicker = new Map<string, ConfirmedSplit[]>();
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
      splitsByTicker.set(
        ticker,
        events
          .filter((event) => event.factor > 0 && event.factor !== 1)
          .map((event) => ({ date: event.date, factor: event.factor })),
      );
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
      const splits = splitsByTicker.get(ticker) ?? [];
      const refreshed = await refreshCanonicalFundamentals({
        ticker,
        identity,
        companyfacts: facts,
        retrievedAt: new Date().toISOString(),
        splits,
        loadSubmissions,
        cache: filingCache,
        parseCache,
      });
      const scored = scoreSharedRefreshEvidence({
        ticker,
        issuerCik: identity.cik,
        companyfacts: facts,
        filingObservations: refreshed.observations,
        splits,
        sector: identity.sector,
        industry: identity.industry,
      });
      return {
        name: identity.name,
        sector: identity.sector,
        industry: identity.industry,
        revenueGrowth: scored.revenueGrowth,
        netMargin: scored.netMargin,
        currentRatio: scored.currentRatio,
        debtToEquity: scored.debtToEquity,
        eps: scored.eps,
        shares: scored.shares,
        accession: scored.bundle.rows.find((row) => row.accession)?.accession ?? null,
        revenue: scored.revenue,
        operatingIncome: scored.operatingIncome,
        shareholdersEquity: scored.shareholdersEquity,
        operatingCashFlow: scored.operatingCashFlow,
        cash: scored.cash,
        currentLiabilities: scored.currentLiabilities,
        currentAssets: scored.currentAssets,
        inventory: scored.inventory,
        totalDebt: scored.totalDebt,
        interestExpense: scored.interestExpense,
        exceptionalGainLoss: scored.exceptionalGainLoss,
        statementDate: scored.statementDate,
        canonicalMetadata: canonicalSnapshotMetadata({
          issuerCik: scored.bundle.issuerCik,
          evidenceHash: scored.bundle.evidenceHash,
          scoringPath: "shared-refresh",
          reconciliation: scored.bundle.reconciliation,
        }),
      };
    },
  };
}
