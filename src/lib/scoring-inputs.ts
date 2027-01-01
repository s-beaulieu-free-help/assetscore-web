import { annualStatementDate } from "./annual-statement-date";
import { latestPeriodMetric, metricAlignedToStatement, type MetricPeriodRow } from "./current-metric";
import {
  acceptSecCurrentRatio,
  acceptSecDebt,
  barsForChart,
  barsForMomentum,
  fieldEligibility,
  finitePrice,
  historyEligibility,
} from "./data-eligibility";
import { hasSplitSizedDiscontinuity } from "./corporate-actions";
import { confirmedSplitEvents, normalizePerShareMetrics, type ConfirmedSplit } from "./share-basis";
import { reconciliationAllowsScoring, type CanonicalReconciliationResult } from "./canonical-reconciliation";

/** Align with FMP historyWindow (~18 months) plus calendar buffer for weekends/holidays. */
export const BAR_HISTORY_LOOKBACK_MONTHS = 18;
export const BAR_HISTORY_BUFFER_DAYS = 14;

/** Inclusive lower bound for normalized_price_bars used by the stock snapshot chart/momentum. */
export function barHistorySinceDate(asOf: Date = new Date()): string {
  const from = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), asOf.getUTCDate()));
  from.setUTCMonth(from.getUTCMonth() - BAR_HISTORY_LOOKBACK_MONTHS);
  from.setUTCDate(from.getUTCDate() - BAR_HISTORY_BUFFER_DAYS);
  return from.toISOString().slice(0, 10);
}

export type ScoringFactRow = MetricPeriodRow & {
  filed?: string | null;
  method?: string | null;
  limitation?: string | null;
  accession?: string | null;
};

export type ScoringBarRow = {
  trading_date: string;
  high: number | null;
  low: number | null;
  close: number;
};

export type FinancialScoringInputs = {
  revenue: number | null;
  revenueGrowth: number | null;
  netMargin: number | null;
  currentRatio: number | null;
  debtToEquity: number | null;
  operatingIncome: number | null;
  shareholdersEquity: number | null;
  operatingCashFlow: number | null;
  cash: number | null;
  currentLiabilities: number | null;
  currentAssets: number | null;
  inventory: number | null;
  totalDebt: number | null;
  interestExpense: number | null;
  exceptionalGainLoss: number | null;
  eps: number | null;
  shares: number | null;
  statementDate: string | null;
  statementEnd: string | null;
};

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function periodOf(row: ScoringFactRow) {
  const value = row.period_end ?? row.end ?? null;
  return value == null ? null : String(value).slice(0, 10);
}

/** Latest annual revenue period. Missing revenue leaves statement alignment open. */
export function statementPeriodEnd(facts: ScoringFactRow[]): string | null {
  const row = latestPeriodMetric(facts, "annual_revenue");
  return row ? periodOf(row) : null;
}

export function canonicalPe(price: number, eps: number | null): number | null {
  return eps != null && eps > 0 && Number.isFinite(price) ? price / eps : null;
}

export function canonicalMarketCap(price: number, shares: number | null): number | null {
  return shares != null && shares > 0 && Number.isFinite(price) ? shares * price : null;
}

/** Shared split-sensitive contract. Mixed or unproven basis stays unavailable. */
export function splitSensitivePerShare(
  facts: ScoringFactRow[],
  splits: ConfirmedSplit[],
): { eps: number | null; shares: number | null; reason: string } {
  if (!splits.length) {
    return {
      eps: latestValue(facts, "ttm_diluted_eps"),
      shares: latestValue(facts, "shares_outstanding"),
      reason: "no confirmed split requires a share-basis rewrite",
    };
  }
  const normalized = normalizePerShareMetrics(
    facts.map((fact) => ({
      concept: String(fact.concept ?? fact.metric ?? ""),
      value: asNumber(fact.value),
      validation_status: String(fact.validation_status ?? "valid"),
      period_end: periodOf(fact) ?? "",
      filed: fact.filed,
      method: fact.method,
      limitation: fact.limitation,
    })),
    splits,
  );
  return { eps: normalized.eps, shares: normalized.shares, reason: normalized.reason };
}

function latestValue(facts: ScoringFactRow[], name: string) {
  const row = latestPeriodMetric(facts, name);
  return row ? asNumber(row.value) : null;
}

function alignedValue(facts: ScoringFactRow[], name: string, statementEnd: string | null, mode: "not-stale" | "same-period") {
  const row = latestPeriodMetric(facts, name);
  if (!row) return null;
  if (!metricAlignedToStatement(periodOf(row), statementEnd, mode)) return null;
  return asNumber(row.value);
}

/**
 * Canonical financial scoring inputs.
 * Coverage gates apply to curated stock pages and ranking publication.
 * On-demand scoring uses the same period alignment without curated coverage gates.
 */
function usableShareCount(facts: ScoringFactRow[], statementEnd: string | null, asOf: string | null) {
  const row = latestPeriodMetric(facts, "shares_outstanding");
  const value = row ? asNumber(row.value) : null;
  if (value == null || value <= 1) return null;
  const period = row ? periodOf(row) : null;
  const anchor = statementEnd ?? asOf;
  if (!metricAlignedToStatement(period, anchor, "not-stale")) return null;
  return value;
}

function reconciliationFor(metric: string, reconciliation: CanonicalReconciliationResult[] | undefined) {
  return reconciliation?.find((row) => row.metric === metric || (metric === "net_margin" && row.metric === "net_income"));
}

function gatedMetricValue(
  facts: ScoringFactRow[],
  metric: string,
  reconciliation: CanonicalReconciliationResult[] | undefined,
  read: () => number | null,
) {
  const result = reconciliationFor(metric, reconciliation);
  if (result && !reconciliationAllowsScoring(result)) return null;
  if (result && reconciliationAllowsScoring(result) && metric === "annual_revenue" && result.selected?.value != null) {
    return result.selected.value;
  }
  if (metric === "net_margin" && reconciliation) {
    const income = reconciliationFor("net_income", reconciliation);
    const revenue = reconciliationFor("annual_revenue", reconciliation);
    if (income && !reconciliationAllowsScoring(income)) return null;
    if (income && revenue && reconciliationAllowsScoring(income) && reconciliationAllowsScoring(revenue) && income.selected?.value != null && revenue.selected?.value != null && revenue.selected.value !== 0) {
      if (!income.periodEnd || !revenue.periodEnd || income.periodEnd === revenue.periodEnd) return income.selected.value / revenue.selected.value;
    }
  }
  return read();
}

export function financialScoringInputs(
  ticker: string,
  facts: ScoringFactRow[],
  options: { coverageGates?: boolean; splits?: ConfirmedSplit[]; asOf?: string | null; reconciliation?: CanonicalReconciliationResult[] } = {},
): FinancialScoringInputs {
  const coverageGates = options.coverageGates !== false;
  const reconciliation = options.reconciliation;
  if (!reconciliation || reconciliation.length === 0) {
    return {
      revenue: null,
      revenueGrowth: null,
      netMargin: null,
      currentRatio: null,
      debtToEquity: null,
      operatingIncome: null,
      shareholdersEquity: null,
      operatingCashFlow: null,
      cash: null,
      currentLiabilities: null,
      currentAssets: null,
      inventory: null,
      totalDebt: null,
      interestExpense: null,
      exceptionalGainLoss: null,
      eps: null,
      shares: null,
      statementDate: null,
      statementEnd: null,
    };
  }
  const statementEnd = statementPeriodEnd(facts);
  const growth = latestValue(facts, "revenue_growth");
  const margin = latestValue(facts, "net_margin");
  const currentRaw = alignedValue(facts, "current_ratio", statementEnd, "not-stale");
  const debtRaw = alignedValue(facts, "debt_to_equity", statementEnd, "not-stale");
  const splits = options.splits ?? [];
  const normalized = splits.length
    ? normalizePerShareMetrics(
        facts.map((fact) => ({
          concept: String(fact.concept ?? fact.metric ?? ""),
          value: asNumber(fact.value),
          validation_status: String(fact.validation_status ?? "valid"),
          period_end: periodOf(fact) ?? "",
          filed: fact.filed,
          method: fact.method,
          limitation: fact.limitation,
        })),
        splits,
      )
    : null;
  const storedShares = usableShareCount(facts, statementEnd, options.asOf ?? null);
  const sharesEligible = !coverageGates || fieldEligibility(ticker, "shares_outstanding") === "SAFE";
  return {
    revenue: gatedMetricValue(facts, "annual_revenue", reconciliation, () => latestValue(facts, "annual_revenue")),
    revenueGrowth: coverageGates && fieldEligibility(ticker, "revenue_growth") !== "SAFE" ? null : growth,
    netMargin: gatedMetricValue(facts, "net_margin", reconciliation, () => coverageGates && fieldEligibility(ticker, "net_margin") !== "SAFE" ? null : margin),
    currentRatio: coverageGates ? acceptSecCurrentRatio(ticker, currentRaw) : currentRaw,
    debtToEquity: coverageGates ? acceptSecDebt(ticker, debtRaw) : debtRaw,
    operatingIncome: alignedValue(facts, "operating_income", statementEnd, "same-period"),
    shareholdersEquity: alignedValue(facts, "shareholders_equity", statementEnd, "not-stale"),
    operatingCashFlow: alignedValue(facts, "operating_cash_flow", statementEnd, "same-period"),
    cash: alignedValue(facts, "cash", statementEnd, "not-stale"),
    currentLiabilities: alignedValue(facts, "current_liabilities", statementEnd, "not-stale"),
    currentAssets: alignedValue(facts, "current_assets", statementEnd, "not-stale"),
    inventory: alignedValue(facts, "inventory", statementEnd, "not-stale"),
    totalDebt: alignedValue(facts, "total_debt", statementEnd, "not-stale"),
    interestExpense: alignedValue(facts, "interest_expense", statementEnd, "same-period"),
    exceptionalGainLoss: alignedValue(facts, "exceptional_gain_loss", statementEnd, "same-period"),
    eps: gatedMetricValue(facts, "ttm_diluted_eps", reconciliation, () => normalized ? normalized.eps : latestValue(facts, "ttm_diluted_eps")),
    shares: gatedMetricValue(facts, "shares_outstanding", reconciliation, () => normalized
      ? sharesEligible && usableShareCount(facts, statementEnd, options.asOf ?? null) != null
        ? normalized.shares
        : null
      : sharesEligible
        ? storedShares
        : null),
    statementDate: annualStatementDate(facts),
    statementEnd,
  };
}

export function fiftyTwoWeekCutoff(lastDate: string): string {
  const cutoffMs = Date.parse(`${lastDate}T00:00:00Z`) - 365 * 86_400_000;
  return new Date(cutoffMs).toISOString().slice(0, 10);
}

export function yearRange(bars: ScoringBarRow[]): { yearLow: number | null; yearHigh: number | null } {
  if (bars.length === 0) return { yearLow: null, yearHigh: null };
  const last = bars[bars.length - 1];
  const cutoff = fiftyTwoWeekCutoff(last.trading_date);
  if (bars[0].trading_date > cutoff) return { yearLow: null, yearHigh: null };
  const window = bars.filter((bar) => bar.trading_date >= cutoff);
  const highs = window.map((bar) => asNumber(bar.high)).filter((value): value is number => value != null);
  const lows = window.map((bar) => asNumber(bar.low)).filter((value): value is number => value != null);
  if (!highs.length || !lows.length) return { yearLow: null, yearHigh: null };
  const yearHigh = Math.max(...highs);
  const yearLow = Math.min(...lows);
  if (!(yearHigh > yearLow)) return { yearLow: null, yearHigh: null };
  return { yearLow, yearHigh };
}

export function historyIsBlocked(
  ticker: string,
  bars: ScoringBarRow[],
  actions: Array<{ action_date?: string; date?: string; factor: number | null }> = [],
  decisions: Array<{ published_date?: string; publishedDate?: string; action: string }> = [],
  options: { coverageGates?: boolean } = {},
) {
  const coverageGates = options.coverageGates !== false;
  const mixedBasis = hasSplitSizedDiscontinuity(bars.map((bar) => bar.close));
  const ambiguousSplit = decisions.some((decision) => decision.action === "ambiguous");
  const confirmedSplit = actions.some((action) => action.factor != null && (action.factor >= 1.15 || action.factor <= 0.87));
  if (ambiguousSplit || (confirmedSplit && mixedBasis)) return true;
  return coverageGates && historyEligibility(ticker) === "BLOCKED";
}

export function priceScoringInputs(
  ticker: string,
  bars: ScoringBarRow[],
  options: {
    coverageGates?: boolean;
    historyBlocked?: boolean;
  } = {},
) {
  const coverageGates = options.coverageGates !== false;
  const historyBlocked = options.historyBlocked ?? historyIsBlocked(ticker, bars, [], [], { coverageGates });
  const chartBars = historyBlocked ? [] : coverageGates ? barsForChart(ticker, bars) : bars;
  const momentumBars = historyBlocked ? [] : coverageGates ? barsForMomentum(ticker, bars) : bars;
  const history = momentumBars
    .map((bar) => {
      const price = finitePrice(asNumber(bar.close));
      if (price == null) return null;
      return { date: bar.trading_date, price };
    })
    .filter((point): point is { date: string; price: number } => point != null);
  const { yearLow, yearHigh } = yearRange(chartBars);
  return { history, yearLow, yearHigh, historyBlocked };
}

export function confirmedScoringSplits(
  actions: Array<{ action_date?: string; date?: string; factor: number | null }>,
  decisions: Array<{ published_date?: string; publishedDate?: string; action: string }> = [],
) {
  return confirmedSplitEvents(
    actions.map((action) => ({ date: action.date ?? action.action_date ?? "", factor: action.factor })),
    decisions.map((decision) => ({
      publishedDate: decision.publishedDate ?? decision.published_date ?? "",
      action: decision.action,
    })),
  );
}

export const PERSISTED_SCORING_INPUTS = [
  "annual_revenue",
  "net_income",
  "net_margin",
  "ttm_diluted_eps",
  "shares_outstanding",
] as const;

export type PersistedScoringMetric = {
  metric: string;
  value: number | null;
  scoringEligible: boolean;
};

export function overlayPersistedScoringMetrics<T extends {
  revenue: number | null;
  netMargin: number | null;
  eps: number | null;
  shares: number | null;
}>(
  financials: T,
  metrics: PersistedScoringMetric[],
): T {
  const byMetric = new Map(metrics.map((row) => [row.metric, row]));
  const eligibleValue = (metric: string) => {
    const row = byMetric.get(metric);
    if (!row?.scoringEligible || row.value == null || !Number.isFinite(row.value)) return null;
    return row.value;
  };
  const revenue = eligibleValue("annual_revenue");
  const income = eligibleValue("net_income");
  const persistedMargin = eligibleValue("net_margin");
  const netMargin = persistedMargin ?? (
    income != null && revenue != null && revenue !== 0 ? income / revenue : null
  );
  return {
    ...financials,
    revenue,
    netMargin,
    eps: eligibleValue("ttm_diluted_eps"),
    shares: eligibleValue("shares_outstanding"),
  };
}

export function scoreInputsFromStoredData(options: {
  ticker: string;
  price: number;
  facts: ScoringFactRow[];
  bars: ScoringBarRow[];
  sector?: string | null;
  industry?: string | null;
  coverageGates?: boolean;
  asOf?: string | null;
  actions?: Array<{ action_date?: string; date?: string; factor: number | null }>;
  decisions?: Array<{ published_date?: string; publishedDate?: string; action: string }>;
  reconciliation?: CanonicalReconciliationResult[];
}) {
  const coverageGates = options.coverageGates !== false;
  const splits = confirmedScoringSplits(options.actions ?? [], options.decisions ?? []);
  const asOf = options.asOf ?? options.bars.at(-1)?.trading_date ?? null;
  const financials = financialScoringInputs(options.ticker, options.facts, { coverageGates, splits, asOf, reconciliation: options.reconciliation });
  const historyBlocked = historyIsBlocked(options.ticker, options.bars, options.actions ?? [], options.decisions ?? [], { coverageGates });
  const prices = priceScoringInputs(options.ticker, options.bars, { coverageGates, historyBlocked });
  const eps = financials.eps;
  return {
    price: options.price,
    pe: canonicalPe(options.price, eps),
    annualPe: null as number | null,
    revenueGrowth: financials.revenueGrowth,
    netMargin: financials.netMargin,
    currentRatio: financials.currentRatio,
    debtToEquity: financials.debtToEquity,
    revenue: financials.revenue,
    operatingIncome: financials.operatingIncome,
    shareholdersEquity: financials.shareholdersEquity,
    operatingCashFlow: financials.operatingCashFlow,
    cash: financials.cash,
    currentLiabilities: financials.currentLiabilities,
    currentAssets: financials.currentAssets,
    inventory: financials.inventory,
    totalDebt: financials.totalDebt,
    interestExpense: financials.interestExpense,
    exceptionalGainLoss: financials.exceptionalGainLoss,
    yearLow: prices.yearLow,
    yearHigh: prices.yearHigh,
    history: prices.history,
    marketCap: canonicalMarketCap(options.price, financials.shares),
    sector: options.sector ?? null,
    industry: options.industry ?? null,
    statementDate: financials.statementDate,
    eps,
    shares: financials.shares,
  };
}
