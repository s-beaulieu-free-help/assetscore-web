export type Coverage = "SAFE" | "LIMITED" | "UNSUPPORTED" | "STALE";

function weekdayOnOrBefore(iso: string) {
  const date = new Date(`${iso}T00:00:00Z`);
  while (date.getUTCDay() === 0 || date.getUTCDay() === 6) date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

function previousWeekday(iso: string) {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return weekdayOnOrBefore(date.toISOString().slice(0, 10));
}

export function latestPriceStatus(latest: string | null, today: string): Coverage {
  if (!latest) return "UNSUPPORTED";
  const expected = weekdayOnOrBefore(today);
  if (latest >= expected) return "SAFE";
  if (latest >= previousWeekday(expected)) return "LIMITED";
  return "STALE";
}

export function historyStatus(dates: string[]): Coverage {
  const sorted = [...new Set(dates)].sort();
  if (!sorted.length) return "UNSUPPORTED";
  let longGaps = 0;
  for (let index = 1; index < sorted.length; index += 1) {
    const days = (Date.parse(sorted[index]) - Date.parse(sorted[index - 1])) / 86_400_000;
    if (days > 5) longGaps += 1;
  }
  if (sorted.length >= 2400 && longGaps <= 2) return "SAFE";
  return "LIMITED";
}

export function normalizationStatus(actions: string[], hasBars: boolean): Coverage {
  if (!hasBars) return "UNSUPPORTED";
  if (actions.includes("ambiguous")) return "LIMITED";
  return "SAFE";
}

export function rangeStatus(high: number | null, low: number | null): Coverage {
  if (high == null || low == null || !(high > low)) return "UNSUPPORTED";
  return "SAFE";
}
