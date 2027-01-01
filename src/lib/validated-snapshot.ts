import { cache } from "react";
import { unstable_cache } from "next/cache";
import type { SupabaseClient } from "@supabase/supabase-js";
import { finitePrice, latestPriceEligibility } from "@/lib/data-eligibility";
import type { FmpSnapshot } from "@/lib/fmp";
import { loadScreenerDataset } from "@/lib/screener";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { parseTicker } from "@/lib/stocks";
import { classifyPopulation } from "@/lib/universe-population";
import { isIsoPeriodDate } from "@/lib/annual-statement-date";
import {
  VALIDATED_SNAPSHOT_REVALIDATE_SECONDS,
  validatedSnapshotCacheKey,
  validatedSnapshotTag,
} from "@/lib/validated-cache";
import { quoteFreshnessStatus } from "@/lib/quote-freshness";
import {
  BAR_HISTORY_BUFFER_DAYS,
  BAR_HISTORY_LOOKBACK_MONTHS,
  barHistorySinceDate,
  historyIsBlocked,
  yearRange as scoringYearRange,
} from "@/lib/scoring-inputs";
import { canonicalMetadataFromStoredScore, preloadCanonicalCompanyfacts, scoreCanonicalStoredData } from "@/lib/canonical-stored-data";
import { validateCanonicalSnapshot } from "@/lib/canonical-snapshot-integrity";
import { marketDataAdapterKind, requireMarketDataQueryClientFromEnvironment } from "@/lib/market-data-query-client";
import { createMarketDataValidatedStore } from "@/lib/market-data-store";

export { BAR_HISTORY_BUFFER_DAYS, BAR_HISTORY_LOOKBACK_MONTHS, barHistorySinceDate };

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

export { fiftyTwoWeekCutoff } from "@/lib/scoring-inputs";

export function yearRange(bars: NormalizedBarRow[]): { yearLow: number | null; yearHigh: number | null } {
  return scoringYearRange(bars);
}

function publishedMeta(ticker: string) {
  try {
    const row = loadScreenerDataset().rows.find((item) => item.symbol === ticker);
    if (!row) return null;
    return {
      name: row.name,
      sector: row.sector ?? null,
      industry: row.industry ?? null,
    };
  } catch {
    return null;
  }
}

export function createProductionValidatedStore(env: NodeJS.ProcessEnv = process.env): ValidatedStore {
  const kind = marketDataAdapterKind(env);
  if (!kind) return createSupabaseValidatedStore();
  if (kind !== "database") {
    throw new ValidatedSnapshotError("store-unavailable", `unsupported market-data adapter ${kind}`, 503);
  }
  try {
    return createMarketDataValidatedStore(requireMarketDataQueryClientFromEnvironment(env));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Validated market data store is unavailable.";
    throw new ValidatedSnapshotError("store-unavailable", message, 503);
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
  // A confirmed split keeps history blocked until the stored series is continuous.
  // An ordinary large session move, without a split event, does not by itself hide history.
  const meta = publishedMeta(ticker);
  await preloadCanonicalCompanyfacts(ticker);
  const inputs = scoreCanonicalStoredData({
    ticker,
    price,
    bars: allBars,
    sector: meta?.sector ?? null,
    industry: meta?.industry ?? null,
    coverageGates: true,
    asOf: latest.trading_date,
    actions,
    decisions,
  });
  void facts;
  const history = inputs.history;
  const yearLow = inputs.yearLow;
  const yearHigh = inputs.yearHigh;

  let change = 0;
  if (history.length >= 2) {
    change = history[history.length - 1].price - history[history.length - 2].price;
  } else if (allBars.length >= 2 && !historyIsBlocked(ticker, allBars, actions, decisions)) {
    const previous = finitePrice(asNumber(allBars[allBars.length - 2].close));
    if (previous != null) change = price - previous;
  }
  const eps = inputs.eps;
  const pe = inputs.pe;
  const marketCap = inputs.marketCap;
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
    revenue: inputs.revenue,
    revenueGrowth: inputs.revenueGrowth,
    netMargin: inputs.netMargin,
    currentRatio: inputs.currentRatio,
    debtToEquity: inputs.debtToEquity,
    operatingIncome: inputs.operatingIncome,
    eps,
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
    yearLow,
    yearHigh,
    sector: meta?.sector ?? null,
    industry: meta?.industry ?? null,
    isEtf: false,
    statementDate: inputs.statementDate,
    fetchedAt: new Date().toISOString(),
    priceDate: isIsoPeriodDate(latest.trading_date) ? latest.trading_date : null,
    providerUpdatedAt: null,
    cacheRetrievedAt: retrievedAt,
    quoteFreshness: freshness,
    quoteKind: "eod-close",
    history,
    canonicalMetadata: canonicalMetadataFromStoredScore(inputs),
  };
}

async function loadValidatedSnapshotUncached(ticker: string): Promise<FmpSnapshot> {
  return buildValidatedSnapshot(ticker, createProductionValidatedStore());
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
  const snapshot = await unstable_cache(
    () => loadValidatedSnapshotUncached(ticker),
    validatedSnapshotCacheKey(ticker),
    {
      revalidate: VALIDATED_SNAPSHOT_REVALIDATE_SECONDS,
      tags: [validatedSnapshotTag(ticker)],
    },
  )();
  if (validateCanonicalSnapshot(snapshot).accepted) return snapshot;
  return loadValidatedSnapshotUncached(ticker);
});
