/**
 * US cash-equity session calendar (NYSE/Nasdaq regular hours).
 * Holidays and early closes are static for 2026–2027 from the NYSE Group calendar.
 * Early-close days still produce a completed EOD session; close time is 13:00 ET.
 */

export const REGULAR_SESSION_CLOSE_MINUTES_ET = 16 * 60;
export const EARLY_SESSION_CLOSE_MINUTES_ET = 13 * 60;

/** Full-day US equity market holidays (YYYY-MM-DD). */
export const US_EQUITY_HOLIDAYS_2026_2027 = new Set<string>([
  // 2026
  "2026-01-01", // New Year's Day
  "2026-01-19", // Martin Luther King, Jr. Day
  "2026-02-16", // Washington's Birthday
  "2026-04-03", // Good Friday
  "2026-05-25", // Memorial Day
  "2026-06-19", // Juneteenth
  "2026-07-03", // Independence Day observed
  "2026-09-07", // Labor Day
  "2026-11-26", // Thanksgiving
  "2026-12-25", // Christmas Day
  // 2027
  "2027-01-01", // New Year's Day
  "2027-01-18", // Martin Luther King, Jr. Day
  "2027-02-15", // Washington's Birthday
  "2027-03-26", // Good Friday
  "2027-05-31", // Memorial Day
  "2027-06-18", // Juneteenth observed
  "2027-07-05", // Independence Day observed
  "2027-09-06", // Labor Day
  "2027-11-25", // Thanksgiving
  "2027-12-24", // Christmas Day observed
]);

/** Early-close trading days (session ends 13:00 ET). Still valid EOD sessions. */
export const US_EQUITY_EARLY_CLOSE_2026_2027 = new Set<string>([
  "2026-11-27", // Day after Thanksgiving
  "2026-12-24", // Christmas Eve
  "2027-11-26", // Day after Thanksgiving
]);

function parseDateOnly(value: string): Date {
  return new Date(`${value}T00:00:00Z`);
}

export function etCalendarDate(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(now);
}

/** Minutes since local midnight in America/New_York. */
export function etMinutesSinceMidnight(now = new Date()): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? "0");
  const minute = Number(parts.find((part) => part.type === "minute")?.value ?? "0");
  return hour * 60 + minute;
}

export function dateDaysBefore(dateOnly: string, days: number): string {
  const date = parseDateOnly(dateOnly);
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

export function previousCalendarDate(dateOnly: string): string {
  return dateDaysBefore(dateOnly, 1);
}

export function isWeekendDate(dateOnly: string): boolean {
  const day = parseDateOnly(dateOnly).getUTCDay();
  return day === 0 || day === 6;
}

export function isUsEquityHoliday(dateOnly: string): boolean {
  return US_EQUITY_HOLIDAYS_2026_2027.has(dateOnly);
}

export function isUsEquityEarlyClose(dateOnly: string): boolean {
  return US_EQUITY_EARLY_CLOSE_2026_2027.has(dateOnly);
}

export function isUsEquityTradingDay(dateOnly: string): boolean {
  return !isWeekendDate(dateOnly) && !isUsEquityHoliday(dateOnly);
}

export function sessionCloseMinutesEt(dateOnly: string): number {
  return isUsEquityEarlyClose(dateOnly) ? EARLY_SESSION_CLOSE_MINUTES_ET : REGULAR_SESSION_CLOSE_MINUTES_ET;
}

/**
 * Most recent US equity session that should already be complete at `now`.
 * Before that day's cash close (16:00 ET, or 13:00 ET on early-close days),
 * returns the prior trading day. Holidays and weekends are never "expected".
 */
export function lastExpectedUsSession(now = new Date()): string {
  const todayEt = etCalendarDate(now);
  const minutes = etMinutesSinceMidnight(now);

  let candidate = todayEt;
  if (!isUsEquityTradingDay(candidate) || minutes < sessionCloseMinutesEt(candidate)) {
    candidate = previousCalendarDate(candidate);
  }

  while (!isUsEquityTradingDay(candidate)) {
    candidate = previousCalendarDate(candidate);
  }
  return candidate;
}
