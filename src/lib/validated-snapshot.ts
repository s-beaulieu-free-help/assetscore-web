import { cache } from "react";
import { unstable_cache } from "next/cache";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  acceptSecCurrentRatio,
  acceptSecDebt,
  barsForChart,
  barsForMomentum,
  fieldEligibility,
  finitePrice,
  historyEligibility,
  latestPriceEligibility,
} from "@/lib/data-eligibility";
import type { FmpSnapshot, PricePoint } from "@/lib/fmp";
import { loadScreenerDataset } from "@/lib/screener";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { parseTicker } from "@/lib/stocks";
import { classifyPopulation } from "@/lib/universe-population";
import { annualStatementDate, isIsoPeriodDate } from "@/lib/annual-statement-date";
import { latestPeriodMetric, metricAlignedToStatement } from "@/lib/current-metric";
import {
  VALIDATED_SNAPSHOT_REVALIDATE_SECONDS,
  validatedSnapshotCacheKey,
  validatedSnapshotTag,
} from "@/lib/validated-cache";
import { hasSplitSizedDiscontinuity } from "@/lib/corporate-actions";
import { confirmedSplitEvents, normalizePerShareMetrics } from "@/lib/share-basis";
import { quoteFreshnessStatus } from "@/lib/quote-freshness";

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

export type ValidatedSnapshotCode =
  | "invalid-ticker"
  | "store-unavailable"
  | "latest-price-unavailable"
  | "latest-price-invalid"
  | "query-failed";

export class ValidatedSnapshotError extends Error {
  readonly code: ValidatedSnapshotCode;
  readonly status: number;

  constructor(code: ValidatedSnapshotCode, message: string, status = 404) {
    super(message);
    this.name = "ValidatedSnapshotError";
    this.code = code;
    this.status = status;
  }
}

export type LatestPriceRow = {
  ticker: string;
  trading_date: string;
  close: number;
  currency: string | null;
  exchange: string | null;
  validation_status: string;
  retrieved_at?: string | null;
};

export type NormalizedBarRow = {
  trading_date: string;
  high: number | null;
  low: number | null;
  close: number;
};

export type SecFactRow = {
  ticker: string;
  concept: string;
  value: number | null;
  validation_status: string;
  period_end: string;
  limitation: string | null;
  filed?: string | null;
  method?: string | null;
  accession?: string | null;
};

export type CorporateActionRow = {
  action_date: string;
  factor: number | null;
};

export type NormalizationDecisionRow = {
  published_date: string;
  action: string;
};

export type ValidatedStore = {
  getLatestPrice(ticker: string): Promise<LatestPriceRow | null>;
  /** When `sinceDate` is set (YYYY-MM-DD), only bars on/after that date are returned. */
  getNormalizedBars(ticker: string, sinceDate?: string): Promise<NormalizedBarRow[]>;
  getSecFacts(ticker: string): Promise<SecFactRow[]>;
  getCorporateActions?(ticker: string): Promise<CorporateActionRow[]>;
  getNormalizationDecisions?(ticker: string): Promise<NormalizationDecisionRow[]>;
};

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function latestValidMetric(facts: SecFactRow[], name: string): SecFactRow | null {
  return latestPeriodMetric(facts, name);
}

function alignedMetric(facts: SecFactRow[], name: string, statementEnd: string | null, mode: "not-stale" | "same-period") {
  const row = latestValidMetric(facts, name);
  if (!row || !metricAlignedToStatement(row.period_end, statementEnd, mode)) return null;
  return row;
}

function eligibleMetric(ticker: string, field: "revenue_growth" | "net_margin" | "shares_outstanding", facts: SecFactRow[]): number | null {
  if (fieldEligibility(ticker, field) !== "SAFE") return null;
  const row = latestValidMetric(facts, field);
  return row ? asNumber(row.value) : null;
}

export function fiftyTwoWeekCutoff(lastDate: string): string {
  const cutoffMs = Date.parse(`${lastDate}T00:00:00Z`) - 365 * 86_400_000;
  return new Date(cutoffMs).toISOString().slice(0, 10);
}

export function yearRange(bars: NormalizedBarRow[]): { yearLow: number | null; yearHigh: number | null } {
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

function toHistory(bars: NormalizedBarRow[]): PricePoint[] {
  return bars
    .map((bar) => {
      const price = finitePrice(asNumber(bar.close));
      if (price == null) return null;
      return { date: bar.trading_date, price };
    })
    .filter((point): point is PricePoint => point != null);
}

function publishedMeta(ticker: string) {
  try {
    const row = loadScreenerDataset().rows.find((item) => item.symbol === ticker);
    if (!row) return null;
    return {
      name: row.name,
      sector: row.sector ?? null,
      industry: row.industry ?? null,
      marketCap: row.marketCap ?? null,
    };
  } catch {
    return null;
  }
}

export function createSupabaseValidatedStore(client?: SupabaseClient | null): ValidatedStore {
  const db = client ?? createSupabaseAdmin();
  if (!db) {
    return {
      async getLatestPrice() {
        throw new ValidatedSnapshotError("store-unavailable", "Validated market data store is unavailable.", 503);
      },
      async getNormalizedBars() {
        throw new ValidatedSnapshotError("store-unavailable", "Validated market data store is unavailable.", 503);
      },
      async getSecFacts() {
        throw new ValidatedSnapshotError("store-unavailable", "Validated market data store is unavailable.", 503);
      },
      async getCorporateActions() {
        throw new ValidatedSnapshotError("store-unavailable", "Validated market data store is unavailable.", 503);
      },
      async getNormalizationDecisions() {
        throw new ValidatedSnapshotError("store-unavailable", "Validated market data store is unavailable.", 503);
      },
    };
  }

  return {
    async getLatestPrice(ticker) {
      const { data, error } = await db
        .from("latest_prices")
        .select("ticker,trading_date,close,currency,exchange,validation_status,retrieved_at")
        .eq("ticker", ticker)
        .eq("validation_status", "valid")
        .maybeSingle();
      if (error) {
        throw new ValidatedSnapshotError("query-failed", "Validated latest price query failed.", 503);
      }
      if (!data) return null;
      return {
        ticker: String(data.ticker),
        trading_date: String(data.trading_date),
        close: Number(data.close),
        currency: data.currency == null ? null : String(data.currency),
        exchange: data.exchange == null ? null : String(data.exchange),
        validation_status: String(data.validation_status),
        retrieved_at: data.retrieved_at == null ? null : String(data.retrieved_at),
      };
    },
    async getNormalizedBars(ticker, sinceDate) {
      const rows: NormalizedBarRow[] = [];
      const since = sinceDate ?? barHistorySinceDate();
      for (let from = 0; ; from += 1000) {
        const { data, error } = await db
          .from("normalized_price_bars")
          .select("trading_date,high,low,close")
          .eq("ticker", ticker)
          .eq("normalization_version", "1")
          .eq("validation_status", "valid")
          .gte("trading_date", since)
          .order("trading_date", { ascending: true })
          .range(from, from + 999);
        if (error) {
          throw new ValidatedSnapshotError("query-failed", "Validated price history query failed.", 503);
        }
        const batch = (data ?? []) as NormalizedBarRow[];
        rows.push(
          ...batch.map((row) => ({
            trading_date: String(row.trading_date),
            high: asNumber(row.high),
            low: asNumber(row.low),
            close: Number(row.close),
          })),
        );
        if (batch.length < 1000) break;
      }
      return rows;
    },
    async getSecFacts(ticker) {
      const rows: SecFactRow[] = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await db
          .from("sec_statement_facts")
          .select("ticker,concept,value,validation_status,period_end,limitation,filed,method,accession")
          .eq("ticker", ticker)
          .or("concept.like.metric:%,concept.eq.EarningsPerShareDiluted,concept.eq.EarningsPerShareBasic")
          .order("period_end", { ascending: false })
          .range(from, from + 999);
        if (error) {
          throw new ValidatedSnapshotError("query-failed", "Validated SEC facts query failed.", 503);
        }
        const batch = (data ?? []) as SecFactRow[];
        rows.push(
          ...batch.map((row) => ({
            ticker: String(row.ticker),
            concept: String(row.concept),
            value: asNumber(row.value),
            validation_status: String(row.validation_status),
            period_end: String(row.period_end),
            limitation: row.limitation == null ? null : String(row.limitation),
            filed: row.filed == null ? null : String(row.filed).slice(0, 10),
            method: row.method == null ? null : String(row.method),
            accession: row.accession == null ? null : String(row.accession),
          })),
        );
        if (batch.length < 1000) break;
      }
      return rows;
    },
    async getCorporateActions(ticker) {
      const { data, error } = await db.from("corporate_actions").select("action_date,factor").eq("ticker", ticker);
      if (error) {
        throw new ValidatedSnapshotError("query-failed", "Validated corporate action query failed.", 503);
      }
      return (data ?? []).map((row) => ({
        action_date: String(row.action_date).slice(0, 10),
        factor: asNumber(row.factor),
      }));
    },
    async getNormalizationDecisions(ticker) {
      const { data, error } = await db
        .from("normalization_decisions")
        .select("published_date,action")
        .eq("ticker", ticker)
        .eq("normalization_version", "1");
      if (error) {
        throw new ValidatedSnapshotError("query-failed", "Validated normalization decision query failed.", 503);
      }
      return (data ?? []).map((row) => ({
        published_date: String(row.published_date).slice(0, 10),
        action: String(row.action),
      }));
    },
  };
}

/**
 * Builds an FmpSnapshot-compatible object from Marketstack latest_prices /
 * normalized_price_bars and eligibility-gated sec_statement_facts.
 *
 * Does not call FMP. Does not invent missing metrics. Throws when the
 * validated price path cannot produce a usable snapshot.
 */
export async function buildValidatedSnapshot(symbol: string, store: ValidatedStore): Promise<FmpSnapshot> {
  const ticker = parseTicker(symbol);
  if (!ticker) {
    throw new ValidatedSnapshotError("invalid-ticker", "Ticker is invalid.", 404);
  }

  const priceGate = latestPriceEligibility(ticker);
  const latest = await store.getLatestPrice(ticker);
  const recoveredPrice = finitePrice(latest ? asNumber(latest.close) : null);
  if (priceGate === "UNAVAILABLE" && !(classifyPopulation(ticker) === "curated" && recoveredPrice != null)) {
    throw new ValidatedSnapshotError(
      "latest-price-unavailable",
      `No eligible validated latest price for ${ticker}.`,
      404,
    );
  }
  const price = finitePrice(latest ? asNumber(latest.close) : null);
  if (!latest || price == null) {
    throw new ValidatedSnapshotError(
      "latest-price-invalid",
      `Validated latest price for ${ticker} is missing or invalid.`,
      404,
    );
  }

  // Bars, SEC facts, and corporate actions are independent after the latest-price gate.
  const since = barHistorySinceDate();
  const [allBars, facts, actions, decisions] = await Promise.all([
    store.getNormalizedBars(ticker, since),
    store.getSecFacts(ticker),
    store.getCorporateActions ? store.getCorporateActions(ticker) : Promise.resolve([]),
    store.getNormalizationDecisions ? store.getNormalizationDecisions(ticker) : Promise.resolve([]),
  ]);
  const mixedBasis = hasSplitSizedDiscontinuity(allBars.map((bar) => bar.close));
  const ambiguousSplit = decisions.some((decision) => decision.action === "ambiguous");
  const confirmedSplit = actions.some((action) => action.factor != null && (action.factor >= 1.15 || action.factor <= 0.87));
  // A confirmed split keeps history blocked until the stored series is continuous.
  // An ordinary large session move, without a split event, does not by itself hide history.
  const historyBlocked = historyEligibility(ticker) === "BLOCKED" || ambiguousSplit || (confirmedSplit && mixedBasis);
  const chartBars = historyBlocked ? [] : barsForChart(ticker, allBars);
  const momentumBars = historyBlocked ? [] : barsForMomentum(ticker, allBars);
  const history = toHistory(momentumBars);
  const { yearLow, yearHigh } = yearRange(chartBars);

  let change = 0;
  if (history.length >= 2) {
    change = history[history.length - 1].price - history[history.length - 2].price;
  } else if (allBars.length >= 2 && !historyBlocked) {
    const previous = finitePrice(asNumber(allBars[allBars.length - 2].close));
    if (previous != null) change = price - previous;
  }
  const revenueGrowth = eligibleMetric(ticker, "revenue_growth", facts);
  const netMargin = eligibleMetric(ticker, "net_margin", facts);
  const splits = confirmedSplitEvents(
    actions.map((action) => ({ date: action.action_date, factor: action.factor })),
    decisions.map((decision) => ({ publishedDate: decision.published_date, action: decision.action })),
  );
  const storedShares = eligibleMetric(ticker, "shares_outstanding", facts);
  const revenueRow = latestValidMetric(facts, "annual_revenue");
  const statementEnd = revenueRow?.period_end ?? null;
  const debtRaw = alignedMetric(facts, "debt_to_equity", statementEnd, "not-stale");
  const currentRaw = alignedMetric(facts, "current_ratio", statementEnd, "not-stale");
  const debtToEquity = acceptSecDebt(ticker, debtRaw ? asNumber(debtRaw.value) : null);
  const currentRatio = acceptSecCurrentRatio(ticker, currentRaw ? asNumber(currentRaw.value) : null);

  const operatingRow = alignedMetric(facts, "operating_income", statementEnd, "same-period");
  const equityRow = alignedMetric(facts, "shareholders_equity", statementEnd, "not-stale");
  const epsRow = latestValidMetric(facts, "ttm_diluted_eps");
  const revenue = revenueRow ? asNumber(revenueRow.value) : null;
  const operatingIncome = operatingRow ? asNumber(operatingRow.value) : null;
  const shareholdersEquity = equityRow ? asNumber(equityRow.value) : null;
  const normalized = splits.length
    ? normalizePerShareMetrics(
        facts.map((fact) => ({
          concept: fact.concept,
          value: fact.value,
          validation_status: fact.validation_status,
          period_end: fact.period_end,
          filed: fact.filed,
          method: fact.method,
          limitation: fact.limitation,
        })),
        splits,
      )
    : null;
  const eps = normalized ? normalized.eps : epsRow ? asNumber(epsRow.value) : null;
  const shares = normalized ? (fieldEligibility(ticker, "shares_outstanding") === "SAFE" ? normalized.shares : null) : storedShares;
  const pe = eps != null && eps > 0 ? price / eps : null;

  const meta = publishedMeta(ticker);
  const marketCap =
    shares != null && shares > 0
      ? shares * price
      : splits.length === 0 && meta?.marketCap != null && Number.isFinite(meta.marketCap)
        ? meta.marketCap
        : null;
  const retrievedAt = latest.retrieved_at && Number.isFinite(Date.parse(latest.retrieved_at)) ? latest.retrieved_at : null;
  const freshness = quoteFreshnessStatus(
    {
      trading_date: latest.trading_date,
      close: price,
      retrieved_at: retrievedAt,
      validation_status: latest.validation_status,
    },
  );

  return {
    symbol: ticker,
    companyName: meta?.name ?? ticker,
    exchange: latest.exchange && latest.exchange.trim() !== "" ? latest.exchange : "—",
    price,
    change,
    marketCap,
    pe,
    annualPe: null,
    revenue,
    revenueGrowth,
    netMargin,
    currentRatio,
    debtToEquity,
    operatingIncome,
    eps,
    shareholdersEquity,
    operatingCashFlow: alignedMetric(facts, "operating_cash_flow", statementEnd, "same-period") ? asNumber(alignedMetric(facts, "operating_cash_flow", statementEnd, "same-period")!.value) : null,
    cash: alignedMetric(facts, "cash", statementEnd, "not-stale") ? asNumber(alignedMetric(facts, "cash", statementEnd, "not-stale")!.value) : null,
    currentLiabilities: alignedMetric(facts, "current_liabilities", statementEnd, "not-stale") ? asNumber(alignedMetric(facts, "current_liabilities", statementEnd, "not-stale")!.value) : null,
    currentAssets: alignedMetric(facts, "current_assets", statementEnd, "not-stale") ? asNumber(alignedMetric(facts, "current_assets", statementEnd, "not-stale")!.value) : null,
    inventory: alignedMetric(facts, "inventory", statementEnd, "not-stale") ? asNumber(alignedMetric(facts, "inventory", statementEnd, "not-stale")!.value) : null,
    totalDebt: alignedMetric(facts, "total_debt", statementEnd, "not-stale") ? asNumber(alignedMetric(facts, "total_debt", statementEnd, "not-stale")!.value) : null,
    interestExpense: alignedMetric(facts, "interest_expense", statementEnd, "same-period") ? asNumber(alignedMetric(facts, "interest_expense", statementEnd, "same-period")!.value) : null,
    exceptionalGainLoss: alignedMetric(facts, "exceptional_gain_loss", statementEnd, "same-period") ? asNumber(alignedMetric(facts, "exceptional_gain_loss", statementEnd, "same-period")!.value) : null,
    volume: null,
    yearLow,
    yearHigh,
    sector: meta?.sector ?? null,
    industry: meta?.industry ?? null,
    isEtf: false,
    statementDate: annualStatementDate(facts),
    fetchedAt: new Date().toISOString(),
    priceDate: isIsoPeriodDate(latest.trading_date) ? latest.trading_date : null,
    providerUpdatedAt: null,
    cacheRetrievedAt: retrievedAt,
    quoteFreshness: freshness,
    quoteKind: "eod-close",
    history,
  };
}

async function loadValidatedSnapshotUncached(ticker: string): Promise<FmpSnapshot> {
  return buildValidatedSnapshot(ticker, createSupabaseValidatedStore());
}

/**
 * Cross-request cache for public validated market data only (no auth/personal fields).
 * Failures throw and are not stored as successful cache entries.
 */
export const getValidatedSnapshot = cache(async (symbol: string): Promise<FmpSnapshot> => {
  const ticker = parseTicker(symbol);
  if (!ticker) {
    throw new ValidatedSnapshotError("invalid-ticker", "Ticker is invalid.", 404);
  }
  return unstable_cache(
    () => loadValidatedSnapshotUncached(ticker),
    validatedSnapshotCacheKey(ticker),
    {
      revalidate: VALIDATED_SNAPSHOT_REVALIDATE_SECONDS,
      tags: [validatedSnapshotTag(ticker)],
    },
  )();
});
