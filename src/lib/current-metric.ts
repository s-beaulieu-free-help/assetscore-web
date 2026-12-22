const DAY_MS = 86_400_000;

export type MetricPeriodRow = {
  concept?: string | null;
  metric?: string | null;
  period_end?: string | null;
  end?: string | null;
  value?: number | string | null;
  validation_status?: string | null;
};

function metricName(row: MetricPeriodRow) {
  return String(row.metric ?? row.concept ?? "").replace(/^metric:/, "");
}

function periodOf(row: MetricPeriodRow) {
  return row.period_end ?? row.end ?? null;
}

/** Latest reporting period for a metric. An invalid latest period is not replaced by an older value. */
export function latestPeriodMetric<T extends MetricPeriodRow>(rows: T[], name: string): T | null {
  const matches = rows
    .filter((row) => metricName(row) === name && periodOf(row))
    .sort((left, right) => String(periodOf(right)).localeCompare(String(periodOf(left))));
  const latestPeriod = matches[0] ? periodOf(matches[0]) : null;
  if (!latestPeriod) return null;
  const latest = matches.filter((row) => periodOf(row) === latestPeriod);
  return (
    latest.find(
      (row) =>
        (row.validation_status == null || row.validation_status === "valid") &&
        row.value != null &&
        Number.isFinite(Number(row.value)),
    ) ?? null
  );
}

export function metricAlignedToStatement(periodEnd: string | null, statementEnd: string | null, mode: "not-stale" | "same-period") {
  if (!periodEnd || !statementEnd) return true;
  if (mode === "same-period") return periodEnd === statementEnd;
  if (periodEnd >= statementEnd) return true;
  return (Date.parse(`${statementEnd}T00:00:00Z`) - Date.parse(`${periodEnd}T00:00:00Z`)) / DAY_MS <= 400;
}
