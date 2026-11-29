export type InputMode = "percent" | "dollar";
export type AllocationStrategy = "fixed" | "market";

export type PositionInput = {
  allocation: number;
  amount: number | null;
  shares: number | null;
  price: number | null;
};

export type PositionResult = {
  cost: number | null;
  shares: number | null;
  marketValue: number | null;
  targetPercent: number | null;
  currentPercent: number | null;
  gap: number | null;
  gain: number | null;
  gainPercent: number | null;
};

export function positiveNumber(value: number | null | undefined) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

export function roundMoney(value: number) {
  return Math.round(value * 100) / 100;
}

export function sharesForCost(cost: number, price: number) {
  if (!(cost > 0) || !(price > 0)) return null;
  return Math.round((cost / price) * 1_000_000) / 1_000_000;
}

export function percentWeights(amounts: number[]) {
  if (amounts.length === 0 || amounts.some((amount) => !(amount > 0))) return null;
  const total = amounts.reduce((sum, amount) => sum + amount, 0);
  if (!(total > 0)) return null;
  const units = amounts.map((amount) => Math.round((amount / total) * 1_000_000));
  const drift = 1_000_000 - units.reduce((sum, unit) => sum + unit, 0);
  const largest = amounts.reduce((best, amount, index) => (amount > amounts[best] ? index : best), 0);
  units[largest] += drift;
  return units.map((unit) => unit / 10_000);
}

export function entryShareUpdates(
  holdings: Array<PositionInput & { id: string }>,
  options: { mode: InputMode; baseValue: number | null },
) {
  return holdings.flatMap((holding) => {
    if (positiveNumber(holding.shares)) return [];
    const cost = costOf(holding, options.mode, options.baseValue);
    const price = positiveNumber(holding.price);
    if (cost == null || price == null) return [];
    const shares = sharesForCost(cost, price);
    if (!shares) return [];
    return [{ id: holding.id, shares, amount: positiveNumber(holding.amount) ?? roundMoney(cost) }];
  });
}

function costOf(holding: PositionInput, mode: InputMode, baseValue: number | null) {
  const amount = positiveNumber(holding.amount);
  if (amount) return amount;
  const base = positiveNumber(baseValue);
  if (mode === "percent" && base && holding.allocation > 0) return (base * holding.allocation) / 100;
  return null;
}

export function portfolioPositions(
  holdings: PositionInput[],
  options: { mode: InputMode; strategy: AllocationStrategy; baseValue: number | null },
) {
  const amountTotal = holdings.reduce((sum, holding) => sum + (positiveNumber(holding.amount) ?? 0), 0);
  const prepared = holdings.map((holding) => {
    const cost = costOf(holding, options.mode, options.baseValue);
    const storedShares = positiveNumber(holding.shares);
    const price = positiveNumber(holding.price);
    const shares = storedShares ?? (cost != null && price != null ? sharesForCost(cost, price) : null);
    const marketValue = shares != null && price != null ? shares * price : null;
    const amount = positiveNumber(holding.amount);
    const targetPercent =
      options.strategy !== "fixed"
        ? null
        : options.mode === "dollar" && amount && amountTotal > 0
          ? (amount / amountTotal) * 100
          : holding.allocation > 0
            ? holding.allocation
            : null;
    return { cost, shares, marketValue, targetPercent };
  });
  const knownValue = prepared.reduce((sum, row) => sum + (row.marketValue ?? 0), 0);
  const valueComplete = prepared.length > 0 && prepared.every((row) => row.marketValue != null) && knownValue > 0;
  const anyValue = prepared.some((row) => row.marketValue != null);
  const knownCost = prepared.reduce((sum, row) => sum + (row.cost ?? 0), 0);
  const costComplete = prepared.length > 0 && prepared.every((row) => row.cost != null);
  const positions: PositionResult[] = prepared.map((row) => {
    const currentPercent =
      valueComplete && row.marketValue != null
        ? (row.marketValue / knownValue) * 100
        : !anyValue && row.targetPercent != null
          ? row.targetPercent
          : null;
    const gap =
      options.strategy === "fixed" && currentPercent != null && row.targetPercent != null ? currentPercent - row.targetPercent : null;
    const gain = row.marketValue != null && row.cost != null ? row.marketValue - row.cost : null;
    return {
      cost: row.cost,
      shares: row.shares,
      marketValue: row.marketValue,
      targetPercent: row.targetPercent,
      currentPercent,
      gap,
      gain,
      gainPercent: gain != null && row.cost ? (gain / row.cost) * 100 : null,
    };
  });
  return {
    totalCost: costComplete ? knownCost : null,
    totalValue: valueComplete ? knownValue : null,
    valueComplete,
    positions,
  };
}
