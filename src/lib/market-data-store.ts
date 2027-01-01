import { barHistorySinceDate } from "./scoring-inputs";
import type {
  CorporateActionRow,
  LatestPriceRow,
  NormalizationDecisionRow,
  NormalizedBarRow,
  SecFactRow,
  ValidatedStore,
} from "./validated-snapshot";
import type { MarketDataQueryClient } from "./market-data-query-client";

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function dateText(value: unknown) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value ?? "").slice(0, 10);
}

function timestampText(value: unknown) {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  const text = String(value);
  return text.trim() ? text : null;
}

function unavailableStore(message: string): ValidatedStore {
  const fail = async () => {
    throw new Error(message);
  };
  return {
    getLatestPrice: fail,
    getNormalizedBars: fail,
    getSecFacts: fail,
    getCorporateActions: fail,
    getNormalizationDecisions: fail,
  };
}

export function createMarketDataValidatedStore(client: MarketDataQueryClient | null): ValidatedStore {
  if (!client) {
    return unavailableStore("Validated market data store is unavailable.");
  }

  return {
    async getLatestPrice(ticker) {
      try {
        const rows = await client.query<{
          ticker: string;
          trading_date: string | Date;
          close: number | string;
          currency: string | null;
          exchange: string | null;
          validation_status: string;
          retrieved_at: string | Date | null;
        }>(
          `select ticker, trading_date, close, currency, exchange, validation_status, retrieved_at
           from public.latest_prices
           where ticker = $1 and validation_status = 'valid'
           limit 1`,
          [ticker],
        );
        const data = rows[0];
        if (!data) return null;
        return {
          ticker: String(data.ticker),
          trading_date: dateText(data.trading_date),
          close: Number(data.close),
          currency: data.currency == null ? null : String(data.currency),
          exchange: data.exchange == null ? null : String(data.exchange),
          validation_status: String(data.validation_status),
          retrieved_at: timestampText(data.retrieved_at),
        } satisfies LatestPriceRow;
      } catch {
        throw new Error("Validated latest price query failed.");
      }
    },
    async getNormalizedBars(ticker, sinceDate) {
      try {
        const since = sinceDate ?? barHistorySinceDate();
        const rows = await client.query<{
          trading_date: string | Date;
          high: number | string | null;
          low: number | string | null;
          close: number | string;
        }>(
          `select trading_date, high, low, close
           from public.normalized_price_bars
           where ticker = $1
             and normalization_version = '1'
             and validation_status = 'valid'
             and trading_date >= $2
           order by trading_date asc`,
          [ticker, since],
        );
        return rows.map((row) => ({
          trading_date: dateText(row.trading_date),
          high: asNumber(row.high),
          low: asNumber(row.low),
          close: Number(row.close),
        })) satisfies NormalizedBarRow[];
      } catch {
        throw new Error("Validated price history query failed.");
      }
    },
    async getSecFacts() {
      // Methodology 5 scoring reads canonical evidence through canonical_scoring_read.
      return [] satisfies SecFactRow[];
    },
    async getCorporateActions(ticker) {
      try {
        const rows = await client.query<{ action_date: string | Date; factor: number | string | null }>(
          `select action_date, factor from public.corporate_actions where ticker = $1`,
          [ticker],
        );
        return rows.map((row) => ({
          action_date: dateText(row.action_date),
          factor: asNumber(row.factor),
        })) satisfies CorporateActionRow[];
      } catch {
        throw new Error("Validated corporate action query failed.");
      }
    },
    async getNormalizationDecisions(ticker) {
      try {
        const rows = await client.query<{ published_date: string | Date; action: string }>(
          `select published_date, action
           from public.normalization_decisions
           where ticker = $1 and normalization_version = '1'`,
          [ticker],
        );
        return rows.map((row) => ({
          published_date: dateText(row.published_date),
          action: String(row.action),
        })) satisfies NormalizationDecisionRow[];
      } catch {
        throw new Error("Validated normalization decision query failed.");
      }
    },
  };
}

