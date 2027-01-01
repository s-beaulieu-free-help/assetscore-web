import { scoreSnapshot, type Pillar } from "@/lib/score";
import { formatMoney } from "@/lib/stocks";
import { isIsoPeriodDate } from "@/lib/annual-statement-date";

/**
 * Shared stock-page presentation types and builders.
 * This module no longer contains an FMP network client.
 */

export class FmpError extends Error {
  readonly status: number;

  constructor(message: string, status = 500) {
    super(message);
    this.name = "FmpError";
    this.status = status;
  }
}

export class FmpNotFoundError extends FmpError {
  constructor(symbol: string) {
    super(`No market data was found for ${symbol}.`, 404);
    this.name = "FmpNotFoundError";
  }
}

export type PricePoint = {
  date: string;
  price: number;
};

export type StockMetric = {
  label: string;
  value: string;
  hint: string;
};

export type FmpSnapshot = {
  symbol: string;
  companyName: string;
  exchange: string;
  price: number;
  change: number;
  marketCap: number | null;
  pe: number | null;
  annualPe: number | null;
  revenue: number | null;
  revenueGrowth: number | null;
  netMargin: number | null;
  currentRatio: number | null;
  debtToEquity: number | null;
  operatingIncome: number | null;
  eps: number | null;
  shareholdersEquity: number | null;
  operatingCashFlow?: number | null;
  cash?: number | null;
  currentLiabilities?: number | null;
  currentAssets?: number | null;
  inventory?: number | null;
  totalDebt?: number | null;
  interestExpense?: number | null;
  exceptionalGainLoss?: number | null;
  volume: number | null;
  yearLow: number | null;
  yearHigh: number | null;
  sector: string | null;
  industry: string | null;
  isEtf: boolean;
  statementDate: string | null;
  fetchedAt: string;
  history: PricePoint[];
  priceDate?: string | null;
  providerUpdatedAt?: string | null;
  cacheRetrievedAt?: string | null;
  quoteFreshness?: "current" | "stale" | "unavailable" | null;
  quoteKind?: "eod-close" | null;
  canonicalMetadata?: import("./canonical-snapshot-integrity").CanonicalSnapshotMetadata | null;
};

export type StockPageData = {
  ticker: string;
  name: string;
  exchange: string;
  price: number;
  change: number;
  fetchedAt: string;
  priceDate: string | null;
  providerUpdatedAt: string | null;
  cacheRetrievedAt: string | null;
  quoteFreshness: "current" | "stale" | "unavailable" | null;
  quoteKind: "eod-close" | null;
  history: PricePoint[];
  metrics: StockMetric[];
  score: number | null;
  band: string | null;
  pillars: Pillar[];
  reasons: string[];
  sector: string | null;
  industry: string | null;
  isEtf: boolean;
  industryGroup: string;
  methodologyVersion: string;
  statementDate: string | null;
  unscoredReason: string | null;
  availablePillars: string[];
  missingPillars: string[];
  coverage: { available: number; required: 5 };
};

function formatCompact(value: number) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(value);
}

function formatCount(value: number) {
  return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

function formatGrowth(value: number) {
  const percent = value * 100;
  const sign = percent > 0 ? "+" : "";
  return `${sign}${percent.toFixed(1)}%`;
}

export function buildStockPage(snapshot: FmpSnapshot): StockPageData {
  const scored = scoreSnapshot({
    ...snapshot,
    sector: snapshot.sector,
    industry: snapshot.industry,
    statementDate: snapshot.statementDate,
  });
  return {
    ticker: snapshot.symbol,
    name: snapshot.companyName,
    exchange: snapshot.exchange,
    price: snapshot.price,
    change: snapshot.change,
    fetchedAt: snapshot.fetchedAt,
    priceDate: isIsoPeriodDate(snapshot.priceDate)
      ? snapshot.priceDate
      : isIsoPeriodDate(snapshot.history.at(-1)?.date)
        ? snapshot.history.at(-1)?.date ?? null
        : null,
    providerUpdatedAt: snapshot.providerUpdatedAt ?? null,
    cacheRetrievedAt: snapshot.cacheRetrievedAt ?? null,
    quoteFreshness: snapshot.quoteFreshness ?? null,
    quoteKind: snapshot.quoteKind ?? null,
    history: snapshot.history,
    metrics: [
      {
        label: "Market cap",
        value: snapshot.marketCap == null ? "—" : formatCompact(snapshot.marketCap),
        hint: "Latest quote",
      },
      {
        label: "P/E",
        value: snapshot.pe == null || !Number.isFinite(snapshot.pe) || snapshot.pe <= 0 ? "—" : snapshot.pe.toFixed(1),
        hint: "Trailing twelve months",
      },
      {
        label: "Annual P/E",
        value: snapshot.annualPe == null || !Number.isFinite(snapshot.annualPe) || snapshot.annualPe <= 0 ? "—" : snapshot.annualPe.toFixed(1),
        hint: "Latest fiscal year. Not used in Value.",
      },
      {
        label: "Revenue",
        value: snapshot.revenue == null ? "—" : formatCompact(snapshot.revenue),
        hint: "Latest fiscal year",
      },
      {
        label: "Revenue growth",
        value: snapshot.revenueGrowth == null ? "—" : formatGrowth(snapshot.revenueGrowth),
        hint: "Year over year",
      },
      {
        label: "Reported net margin",
        value: snapshot.netMargin == null ? "—" : `${(snapshot.netMargin * 100).toFixed(1)}%`,
        hint: "Latest fiscal year. Reported net income is not replaced.",
      },
      {
        label: "Operating margin",
        value:
          snapshot.revenue != null && snapshot.revenue > 0 && snapshot.operatingIncome != null
            ? `${((snapshot.operatingIncome / snapshot.revenue) * 100).toFixed(1)}%`
            : "—",
        hint: "Operating income divided by revenue",
      },
      {
        label: "Current ratio",
        value: snapshot.currentRatio == null ? "—" : snapshot.currentRatio.toFixed(2),
        hint: "Current assets divided by current liabilities",
      },
      {
        label: "Operating cash flow",
        value: snapshot.operatingCashFlow == null ? "—" : formatCompact(snapshot.operatingCashFlow),
        hint: "Latest fiscal year",
      },
      {
        label: "Exceptional item",
        value: snapshot.exceptionalGainLoss == null ? "—" : formatCompact(snapshot.exceptionalGainLoss),
        hint:
          snapshot.exceptionalGainLoss == null
            ? "No documented debt-extinguishment fact. Adjusted earnings are not estimated."
            : "Documented debt-extinguishment amount. Not an audited adjusted earnings figure.",
      },
      {
        label: "Volume",
        value: snapshot.volume == null ? "—" : formatCount(snapshot.volume),
        hint: "Latest session",
      },
      {
        label: "52-week range",
        value:
          snapshot.yearLow == null || snapshot.yearHigh == null
            ? "—"
            : `${formatMoney(snapshot.yearLow)} – ${formatMoney(snapshot.yearHigh)}`,
        hint: "Quote",
      },
    ],
    score: scored.score,
    band: scored.band,
    pillars: scored.pillars,
    reasons: scored.reasons,
    sector: snapshot.sector,
    industry: snapshot.industry,
    isEtf: snapshot.isEtf,
    industryGroup: scored.industryGroup,
    methodologyVersion: scored.methodologyVersion,
    statementDate: isIsoPeriodDate(scored.statementDate) ? scored.statementDate : null,
    unscoredReason: scored.unscoredReason,
    availablePillars: scored.availablePillars,
    missingPillars: scored.missingPillars,
    coverage: scored.coverage,
  };
}
