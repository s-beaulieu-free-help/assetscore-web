import type { FmpSnapshot } from "./fmp";
import { finitePrice } from "./data-eligibility";
import type { IsolatedMarketStore } from "./isolated-market-store";
import { scoreSnapshot } from "./score";
import { isIsoPeriodDate } from "./annual-statement-date";
import { quoteMarketDate } from "./on-demand-quote";
import { canonicalMetadataFromStoredScore, scoreCanonicalStoredData } from "./canonical-stored-data";
import { validateCanonicalSnapshot } from "./canonical-snapshot-integrity";

export function buildOnDemandSnapshot(
  ticker: string,
  store: IsolatedMarketStore,
  identity?: { name?: string; sector?: string | null; industry?: string | null },
): FmpSnapshot | null {
  const latest = store.getLatest(ticker);
  const price = finitePrice(latest ? Number(latest.close) : null);
  if (!latest || price == null) return null;
  const bars = store.getBars(ticker).map((bar) => ({
    trading_date: bar.trading_date,
    high: bar.high,
    low: bar.low,
    close: bar.close,
  }));
  const inputs = scoreCanonicalStoredData({
    ticker,
    price,
    bars,
    sector: identity?.sector ?? null,
    industry: identity?.industry ?? null,
    coverageGates: false,
  });
  return {
    symbol: ticker,
    companyName: identity?.name ?? ticker,
    exchange: latest.exchange && latest.exchange.trim() !== "" ? latest.exchange : "—",
    price,
    change: inputs.history.length >= 2 ? inputs.history[inputs.history.length - 1].price - inputs.history[inputs.history.length - 2].price : 0,
    marketCap: inputs.marketCap,
    pe: inputs.pe,
    annualPe: null,
    revenue: inputs.revenue,
    revenueGrowth: inputs.revenueGrowth,
    netMargin: inputs.netMargin,
    currentRatio: inputs.currentRatio,
    debtToEquity: inputs.debtToEquity,
    operatingIncome: inputs.operatingIncome,
    eps: inputs.eps,
    shareholdersEquity: inputs.shareholdersEquity,
    operatingCashFlow: inputs.operatingCashFlow,
    cash: inputs.cash,
    currentLiabilities: inputs.currentLiabilities,
    currentAssets: inputs.currentAssets,
    inventory: inputs.inventory,
    totalDebt: inputs.totalDebt,
    interestExpense: inputs.interestExpense,
    exceptionalGainLoss: inputs.exceptionalGainLoss,
    volume: null,
    yearLow: inputs.yearLow,
    yearHigh: inputs.yearHigh,
    sector: identity?.sector ?? null,
    industry: identity?.industry ?? null,
    isEtf: false,
    statementDate: inputs.statementDate,
    fetchedAt: store.getCache(ticker, "latest_price")?.retrievedAt ?? new Date().toISOString(),
    priceDate: isIsoPeriodDate(latest.trading_date) ? latest.trading_date : quoteMarketDate({ history: inputs.history }),
    providerUpdatedAt: store.getCache(ticker, "latest_price")?.retrievedAt ?? null,
    cacheRetrievedAt: store.getCache(ticker, "latest_price")?.retrievedAt ?? null,
    history: inputs.history,
    canonicalMetadata: canonicalMetadataFromStoredScore(inputs),
  };
}

export function scoreOnDemandSnapshot(snapshot: FmpSnapshot) {
  if (!validateCanonicalSnapshot(snapshot).accepted) {
    return { ...scoreSnapshot({ ...snapshot, pe: null, revenue: null, netMargin: null, eps: null }), score: null };
  }
  return scoreSnapshot({ ...snapshot });
}
