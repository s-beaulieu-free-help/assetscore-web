/**
 * Filing-form policy for annual and interim reconciliation.
 * DEF 14A is corroborating evidence only. It is never the sole annual source.
 */

export const PRIMARY_ANNUAL_FORMS = new Set(["10-K", "10-K/A", "20-F", "20-F/A", "40-F", "40-F/A"]);
export const QUARTERLY_FORMS = new Set(["10-Q", "10-Q/A"]);
export const PROXY_FORMS = new Set(["DEF 14A"]);
export const AMENDMENT_FORMS = new Set(["10-K/A", "10-Q/A", "20-F/A", "40-F/A"]);

export type FormRole = "primary_annual" | "quarterly" | "proxy" | "amendment" | "other";

export function formRole(form: string | null | undefined): FormRole {
  if (!form) return "other";
  if (AMENDMENT_FORMS.has(form) && PRIMARY_ANNUAL_FORMS.has(form)) return "amendment";
  if (PRIMARY_ANNUAL_FORMS.has(form)) return "primary_annual";
  if (QUARTERLY_FORMS.has(form)) return "quarterly";
  if (PROXY_FORMS.has(form)) return "proxy";
  return "other";
}

export function isPrimaryAnnualForm(form: string | null | undefined) {
  return PRIMARY_ANNUAL_FORMS.has(form ?? "");
}

export function isQuarterlyForm(form: string | null | undefined) {
  return QUARTERLY_FORMS.has(form ?? "");
}

export function isProxyForm(form: string | null | undefined) {
  return PROXY_FORMS.has(form ?? "");
}

export function isAmendmentForm(form: string | null | undefined) {
  return AMENDMENT_FORMS.has(form ?? "");
}

export function durationDays(start: string | null | undefined, end: string | null | undefined) {
  if (!start || !end || start === end) return null;
  return (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000;
}

export function isAnnualDuration(start: string | null | undefined, end: string | null | undefined) {
  const span = durationDays(start, end);
  return span != null && span >= 280 && span <= 400;
}

export function isQuarterDuration(start: string | null | undefined, end: string | null | undefined) {
  const span = durationDays(start, end);
  return span != null && span >= 70 && span <= 120;
}

export function isInstantContext(start: string | null | undefined, instant: string | null | undefined, end: string | null | undefined) {
  return Boolean(instant) || (!start && Boolean(end));
}
