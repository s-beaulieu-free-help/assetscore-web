export type QuarterEps = {
  date: string;
  epsDiluted: number | null;
  currency?: string | null;
};

function finite(value: number | null | undefined) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function trailingDilutedEps(quarters: QuarterEps[]) {
  const byDate = new Map<string, QuarterEps>();
  for (const quarter of quarters) {
    if (!quarter.date || byDate.has(quarter.date)) continue;
    byDate.set(quarter.date, quarter);
  }
  const latest = [...byDate.values()].sort((left, right) => right.date.localeCompare(left.date)).slice(0, 4);
  if (latest.length < 4) return null;
  const currencies = new Set(
    latest.map((quarter) => quarter.currency?.trim().toUpperCase()).filter((currency): currency is string => Boolean(currency)),
  );
  if (currencies.size > 1 || [...currencies].some((currency) => currency !== "USD")) return null;
  const earnings = latest.map((quarter) => finite(quarter.epsDiluted));
  if (earnings.some((value) => value == null)) return null;
  return (earnings as number[]).reduce((sum, value) => sum + value, 0);
}

export function trailingPriceToEarnings(price: number, quarters: QuarterEps[]) {
  if (!Number.isFinite(price) || price <= 0) return null;
  const earnings = trailingDilutedEps(quarters);
  if (earnings == null || earnings <= 0) return null;
  const multiple = price / earnings;
  return Number.isFinite(multiple) && multiple > 0 ? multiple : null;
}
