/**
 * Configurable Marketstack accounting-period boundaries.
 *
 * The provider renewal date and request-limit reset boundary are not established
 * from local account evidence. The default remains the UTC calendar month as an
 * internal accounting boundary, not as a claim about the provider reset.
 */

export type QuotaPeriodMode = "utc_calendar_month" | "billing_anniversary" | "explicit_window";

export type QuotaPeriodConfig = {
  mode: QuotaPeriodMode;
  anniversaryDay?: number | null;
  startsAt?: string | Date | null;
  endsAt?: string | Date | null;
};

export type QuotaPeriodBounds = {
  periodKey: string;
  startsAt: Date;
  endsAt: Date;
  mode: QuotaPeriodMode;
};

export const DEFAULT_QUOTA_PERIOD_CONFIG: QuotaPeriodConfig = {
  mode: "utc_calendar_month",
  anniversaryDay: null,
  startsAt: null,
  endsAt: null,
};

function asDate(value: string | Date): Date {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error("explicit accounting window is invalid");
  return date;
}

function utcDate(year: number, monthIndex: number, day: number): Date {
  return new Date(Date.UTC(year, monthIndex, day));
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

function stamp(date: Date): string {
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  );
}

export function loadQuotaPeriodConfig(env: Record<string, string | undefined> = process.env): QuotaPeriodConfig {
  const mode = (env.MARKETSTACK_QUOTA_PERIOD_MODE ?? "utc_calendar_month").trim() as QuotaPeriodMode;
  if (mode !== "utc_calendar_month" && mode !== "billing_anniversary" && mode !== "explicit_window") {
    throw new Error("unsupported accounting period mode");
  }
  if (mode === "utc_calendar_month") return { ...DEFAULT_QUOTA_PERIOD_CONFIG };
  if (mode === "billing_anniversary") {
    const raw = env.MARKETSTACK_QUOTA_ANNIVERSARY_DAY;
    const day = raw == null || raw.trim() === "" ? null : Number(raw);
    if (day == null || !Number.isInteger(day) || day < 1 || day > 28) {
      throw new Error("billing anniversary is not configured");
    }
    return { mode, anniversaryDay: day, startsAt: null, endsAt: null };
  }
  const startsAt = env.MARKETSTACK_QUOTA_PERIOD_START;
  const endsAt = env.MARKETSTACK_QUOTA_PERIOD_END;
  if (!startsAt || !endsAt) throw new Error("explicit accounting window is not configured");
  const start = asDate(startsAt);
  const end = asDate(endsAt);
  if (end.getTime() <= start.getTime()) throw new Error("explicit accounting window is invalid");
  return { mode, anniversaryDay: null, startsAt: start, endsAt: end };
}

export function resolveQuotaPeriod(now: Date, config: QuotaPeriodConfig = DEFAULT_QUOTA_PERIOD_CONFIG): QuotaPeriodBounds {
  if (config.mode === "utc_calendar_month") {
    const startsAt = utcDate(now.getUTCFullYear(), now.getUTCMonth(), 1);
    const endsAt = utcDate(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
    return {
      periodKey: `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}`,
      startsAt,
      endsAt,
      mode: config.mode,
    };
  }

  if (config.mode === "billing_anniversary") {
    const day = config.anniversaryDay;
    if (day == null || !Number.isInteger(day) || day < 1 || day > 28) {
      throw new Error("billing anniversary is not configured");
    }
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth();
    const startMonth = now.getUTCDate() >= day ? month : month - 1;
    const startsAt = utcDate(year, startMonth, day);
    const endsAt = utcDate(startsAt.getUTCFullYear(), startsAt.getUTCMonth() + 1, day);
    return {
      periodKey: `ANN-${startsAt.getUTCFullYear()}-${pad(startsAt.getUTCMonth() + 1)}-${pad(startsAt.getUTCDate())}`,
      startsAt,
      endsAt,
      mode: config.mode,
    };
  }

  if (config.startsAt == null || config.endsAt == null) {
    throw new Error("explicit accounting window is not configured");
  }
  const startsAt = asDate(config.startsAt);
  const endsAt = asDate(config.endsAt);
  if (endsAt.getTime() <= startsAt.getTime()) throw new Error("explicit accounting window is invalid");
  if (now.getTime() < startsAt.getTime() || now.getTime() >= endsAt.getTime()) {
    throw new Error("accounting period window does not cover the requested time");
  }
  return {
    periodKey: `EXP-${stamp(startsAt)}-${stamp(endsAt)}`,
    startsAt,
    endsAt,
    mode: "explicit_window",
  };
}

export function sameQuotaPeriodConfig(left: QuotaPeriodConfig, right: QuotaPeriodConfig): boolean {
  const leftStart = left.startsAt == null ? null : asDate(left.startsAt).toISOString();
  const rightStart = right.startsAt == null ? null : asDate(right.startsAt).toISOString();
  const leftEnd = left.endsAt == null ? null : asDate(left.endsAt).toISOString();
  const rightEnd = right.endsAt == null ? null : asDate(right.endsAt).toISOString();
  return (
    left.mode === right.mode &&
    (left.anniversaryDay ?? null) === (right.anniversaryDay ?? null) &&
    leftStart === rightStart &&
    leftEnd === rightEnd
  );
}

export type QuotaReconciliationInput = {
  periodKey: string;
  confirmed: number;
  failed: number;
  ambiguous: number;
  reservedOutstanding: number;
  providerReported: number | null;
};

export function reconcileQuotaReport(input: QuotaReconciliationInput) {
  const internalCharged = input.confirmed + input.failed + input.ambiguous + input.reservedOutstanding;
  return {
    periodKey: input.periodKey,
    internalConfirmed: input.confirmed,
    internalFailed: input.failed,
    internalAmbiguous: input.ambiguous,
    internalReservedOutstanding: input.reservedOutstanding,
    internalCharged,
    providerReported: input.providerReported,
    difference: input.providerReported == null ? null : internalCharged - input.providerReported,
    status: input.providerReported == null ? "provider_usage_unavailable" : "compared",
    failedRequestsRemainChargedInternally: true,
  };
}
