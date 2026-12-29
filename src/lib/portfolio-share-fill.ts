import { positiveNumber, type PositionInput } from "./portfolio-allocation";

export const PRESERVATION_SQLSTATE = "55000";
export const PRESERVATION_MESSAGE = "portfolio_guard: legacy share count is preserved";

export type ShareWriteError = {
  code?: string | null;
  message?: string | null;
} | null;

export type ShareFillUpdate = {
  id: string;
  shares: number;
  amount: number;
};

export type ShareFillResult = {
  id: string;
  error: ShareWriteError;
  updatedIds: string[];
};

export type HoldingShareState = PositionInput & {
  id: string;
  freezePrice?: number | null;
  freezePriceDate?: string | null;
  freezeSource?: string | null;
  freezeCurrency?: string | null;
  freezeExchange?: string | null;
  freezeKnown?: boolean;
};

export type ShareDisplay = {
  storedShares: number | null;
  storedAmount: number | null;
  provisionalShares: number | null;
  provisionalAmount: number | null;
  notice: string | null;
  writeOutcome: "none" | "persisted" | "preserved" | "failed";
};

export function isPreservationRefusal(error: ShareWriteError) {
  if (!error) return false;
  return error.code === PRESERVATION_SQLSTATE && error.message === PRESERVATION_MESSAGE;
}

export function legacyShareUnresolved(holding: HoldingShareState) {
  const empty =
    holding.shares == null &&
    holding.freezePrice == null &&
    holding.freezePriceDate == null &&
    holding.freezeSource == null &&
    holding.freezeCurrency == null &&
    holding.freezeExchange == null;
  if (empty) return false;
  const amount = positiveNumber(holding.amount);
  const shares = positiveNumber(holding.shares);
  const price = positiveNumber(holding.freezePrice ?? null);
  const frozen =
    amount != null &&
    shares != null &&
    price != null &&
    Boolean(holding.freezePriceDate) &&
    (holding.freezeSource === "latest_prices" || holding.freezeSource === "on_demand") &&
    shares === Math.round((amount / price) * 1_000_000) / 1_000_000;
  return !frozen;
}

export function classifyShareWrite(result: ShareFillResult) {
  if (!result.error && result.updatedIds.includes(result.id)) return "persisted" as const;
  if (isPreservationRefusal(result.error)) return "preserved" as const;
  return "failed" as const;
}

export function shareDisplayForHolding(
  holding: HoldingShareState,
  update: ShareFillUpdate | undefined,
  result: ShareFillResult | undefined,
): ShareDisplay {
  const storedShares = holding.shares;
  const storedAmount = holding.amount;
  if (!update || !result) {
    const unresolved = holding.freezeKnown !== false && legacyShareUnresolved(holding);
    return {
      storedShares,
      storedAmount,
      provisionalShares: null,
      provisionalAmount: null,
      notice: unresolved && positiveNumber(storedShares) != null
        ? `Stored shares: ${storedShares}. This share count is preserved and has not been recalculated.`
        : null,
      writeOutcome: "none",
    };
  }
  const outcome = classifyShareWrite(result);
  if (outcome === "persisted") {
    return {
      storedShares: update.shares,
      storedAmount: update.amount,
      provisionalShares: null,
      provisionalAmount: null,
      notice: null,
      writeOutcome: "persisted",
    };
  }
  const provisional = `Provisional shares: ${update.shares}. Not saved.`;
  if (outcome === "preserved") {
    const storedText = storedShares == null ? "none stored" : String(storedShares);
    return {
      storedShares,
      storedAmount,
      provisionalShares: update.shares,
      provisionalAmount: update.amount,
      notice: `Stored shares: ${storedText}. This share count is preserved and has not been recalculated. ${provisional}`,
      writeOutcome: "preserved",
    };
  }
  const detail = result.error?.message?.trim() || "The share update failed.";
  return {
    storedShares,
    storedAmount,
    provisionalShares: update.shares,
    provisionalAmount: update.amount,
    notice: `Share update was not saved. ${detail} Provisional shares: ${update.shares}. Not saved.`,
    writeOutcome: "failed",
  };
}

export function applyShareFillDisplay<T extends HoldingShareState>(
  holdings: T[],
  updates: ShareFillUpdate[],
  results: ShareFillResult[],
) {
  const updateById = new Map(updates.map((update) => [update.id, update]));
  const resultById = new Map(results.map((result) => [result.id, result]));
  return holdings.map((holding) => {
    const display = shareDisplayForHolding(holding, updateById.get(holding.id), resultById.get(holding.id));
    return {
      ...holding,
      shares: display.storedShares,
      amount: display.storedAmount,
      provisionalShares: display.provisionalShares,
      shareNotice: display.notice,
      shareWriteOutcome: display.writeOutcome,
    };
  });
}
