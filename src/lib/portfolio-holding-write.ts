import { positiveNumber } from "./portfolio-allocation";
import { legacyShareUnresolved, type HoldingShareState } from "./portfolio-share-fill";

export const FREEZE_SOURCES = ["latest_prices", "on_demand"] as const;
export type FreezeSource = (typeof FREEZE_SOURCES)[number];

export type FreezeSet = {
  freeze_price: number;
  freeze_price_date: string;
  freeze_source: FreezeSource;
  freeze_currency: string;
  freeze_exchange: string;
};

export type HoldingInsertPayload = {
  portfolio_id: string;
  ticker: string;
  allocation: number;
  amount: number | null;
  shares: number | null;
  freeze_price?: number;
  freeze_price_date?: string;
  freeze_source?: FreezeSource;
  freeze_currency?: string;
  freeze_exchange?: string;
};

const CLEARED_FREEZE = {
  freeze_price: null,
  freeze_price_date: null,
  freeze_source: null,
  freeze_currency: null,
  freeze_exchange: null,
} as const;

export function completeFreezeSet(freeze: Partial<FreezeSet> | null | undefined): FreezeSet | null {
  if (!freeze) return null;
  const price = positiveNumber(freeze.freeze_price ?? null);
  const date = typeof freeze.freeze_price_date === "string" ? freeze.freeze_price_date.trim() : "";
  const source = freeze.freeze_source;
  const currency = typeof freeze.freeze_currency === "string" ? freeze.freeze_currency.trim() : "";
  const exchange = typeof freeze.freeze_exchange === "string" ? freeze.freeze_exchange.trim() : "";
  if (price == null || !date || (source !== "latest_prices" && source !== "on_demand") || !currency || !exchange) {
    return null;
  }
  return {
    freeze_price: price,
    freeze_price_date: date,
    freeze_source: source,
    freeze_currency: currency,
    freeze_exchange: exchange,
  };
}

export function frozenSharesForAmount(amount: number | null | undefined, freeze: FreezeSet) {
  const cost = positiveNumber(amount ?? null);
  if (cost == null) return null;
  return Math.round((cost / freeze.freeze_price) * 1_000_000) / 1_000_000;
}

export function isValidFrozenPosition(
  amount: number | null | undefined,
  shares: number | null | undefined,
  freeze: Partial<FreezeSet> | null | undefined,
) {
  const complete = completeFreezeSet(freeze);
  const cost = positiveNumber(amount ?? null);
  const stored = positiveNumber(shares ?? null);
  if (!complete || cost == null || stored == null) return false;
  return stored === frozenSharesForAmount(cost, complete);
}

export function holdingInsertWrite(input: {
  portfolio_id: string;
  ticker: string;
  allocation: number;
  amount: number | null;
  shares?: number | null;
  freeze?: Partial<FreezeSet> | null;
  freezeColumnsAvailable?: boolean;
}): HoldingInsertPayload {
  const freeze = input.freezeColumnsAvailable === false ? null : completeFreezeSet(input.freeze);
  if (freeze && isValidFrozenPosition(input.amount, input.shares ?? null, freeze)) {
    return {
      portfolio_id: input.portfolio_id,
      ticker: input.ticker,
      allocation: input.allocation,
      amount: input.amount,
      shares: input.shares as number,
      ...freeze,
    };
  }
  return {
    portfolio_id: input.portfolio_id,
    ticker: input.ticker,
    allocation: input.allocation,
    amount: input.amount,
    shares: null,
  };
}

export function holdingAllocationWrite(allocation: number) {
  return { allocation };
}

export function holdingAmountWrite(
  current: HoldingShareState,
  amount: number,
  freeze?: Partial<FreezeSet> | null,
  freezeColumnsAvailable = current.freezeKnown !== false,
) {
  const complete = freezeColumnsAvailable ? completeFreezeSet(freeze) : null;
  const shares = complete ? frozenSharesForAmount(amount, complete) : null;
  if (complete && shares != null) {
    return { amount, shares, ...complete };
  }
  if (!freezeColumnsAvailable) {
    return { amount, shares: null };
  }
  if (legacyShareUnresolved(current) && current.shares != null) {
    return null;
  }
  return { amount, shares: null, ...CLEARED_FREEZE };
}

export function shareFillWrite(
  current: HoldingShareState,
  update: { shares: number; amount: number },
  freeze?: Partial<FreezeSet> | null,
) {
  if (current.freezeKnown === false) return null;
  const complete = completeFreezeSet(freeze);
  if (!complete || !isValidFrozenPosition(update.amount, update.shares, complete)) return null;
  if (legacyShareUnresolved(current) && current.shares != null) return null;
  return { shares: update.shares, amount: update.amount, ...complete };
}
