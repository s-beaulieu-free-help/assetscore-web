const PERIOD_DATE = /^\d{4}-\d{2}-\d{2}$/;

const ANNUAL_STATEMENT_METRICS = new Set([
  "annual_revenue",
  "net_income",
  "operating_income",
  "operating_cash_flow",
  "net_margin",
  "revenue_growth",
]);

export type StatementDateRow = {
  concept?: string | null;
  metric?: string | null;
  period_end?: string | null;
  end?: string | null;
  validation_status?: string | null;
};

export function isIsoPeriodDate(value: unknown): value is string {
  if (typeof value !== "string" || !PERIOD_DATE.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

function metricName(row: StatementDateRow) {
  return String(row.metric ?? row.concept ?? "").replace(/^metric:/, "");
}

/**
 * Annual financial-statement period end.
 * Uses dated annual income-statement and cash-flow metrics only.
 * Filing dates, TTM quarter ends, and malformed values are ignored.
 * Conflicting annual period ends stay undated.
 */
export function annualStatementDate(rows: StatementDateRow[]): string | null {
  const latestByMetric = new Map<string, string>();
  for (const row of rows) {
    const name = metricName(row);
    if (!ANNUAL_STATEMENT_METRICS.has(name)) continue;
    if (row.validation_status != null && row.validation_status !== "valid") continue;
    const date = row.period_end ?? row.end ?? null;
    if (!isIsoPeriodDate(date)) continue;
    const previous = latestByMetric.get(name);
    if (!previous || date > previous) latestByMetric.set(name, date);
  }
  if (latestByMetric.size === 0) return null;
  const unique = [...new Set(latestByMetric.values())];
  return unique.length === 1 ? unique[0] : null;
}
