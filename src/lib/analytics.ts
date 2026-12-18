import { cookies } from "next/headers";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { loadViewer } from "@/lib/viewer";

const DAILY_EVENTS = [
  "site_view",
  "homepage_view",
  "registration_page_view",
  "stock_page_view",
  "screener_page_view",
  "pricing_page_view",
  "upgrade_click",
  "portfolio_page_view",
] as const;
const CONSENT_EVENTS = [
  "registration_completed",
  "first_stock_evaluation",
  "first_portfolio_created",
  "free_activity",
  "trial_started",
  "upgrade_clicked",
] as const;
const OPERATIONAL_EVENTS = ["checkout_started", "subscription_started", "subscription_canceled"] as const;

export type DailyEvent = (typeof DAILY_EVENTS)[number];
export type ConsentEvent = (typeof CONSENT_EVENTS)[number];
export type OperationalEvent = (typeof OPERATIONAL_EVENTS)[number];

/** Optional context captured while the request is live (safe to pass into `after()`). */
export type AnalyticsConsentOptions = {
  consented?: boolean;
  userId?: string | null;
};

let cookieReadCount = 0;

/** Test seam: number of live cookie jar reads since last reset. */
export function __analyticsCookieReadCount() {
  return cookieReadCount;
}

export function __resetAnalyticsCookieReadCount() {
  cookieReadCount = 0;
}

async function consentGranted() {
  cookieReadCount += 1;
  const jar = await cookies();
  return jar.get("analytics_consent")?.value === "granted";
}

/** Read consent during the live request. Pass the result into `after()` callbacks. */
export async function readAnalyticsConsent(): Promise<boolean> {
  return consentGranted();
}

function previewWritesDisabled() {
  return process.env.VERCEL_ENV === "preview";
}

async function resolveConsent(options?: AnalyticsConsentOptions): Promise<boolean> {
  if (typeof options?.consented === "boolean") return options.consented;
  return consentGranted();
}

async function resolveUserId(options?: AnalyticsConsentOptions): Promise<string | null> {
  if (options && "userId" in options) return options.userId ?? null;
  const { user } = await loadViewer();
  return user?.id ?? null;
}

export async function recordDailyCount(event: DailyEvent, options?: AnalyticsConsentOptions) {
  if (previewWritesDisabled()) return;
  if (!(await resolveConsent(options))) return;
  const admin = createSupabaseAdmin();
  if (!admin) return;
  const day = new Date().toISOString().slice(0, 10);
  const incremented = await admin.rpc("increment_daily_count", { p_day: day, p_event: event });
  if (!incremented.error) return;
  if (!/increment_daily_count|schema cache|does not exist|could not find/i.test(incremented.error.message)) return;
  const { data, error } = await admin
    .from("product_daily_counts")
    .select("total")
    .eq("day", day)
    .eq("event_name", event)
    .maybeSingle();
  if (error) return;
  if (!data) {
    await admin.from("product_daily_counts").insert({ day, event_name: event, total: 1 });
    return;
  }
  await admin
    .from("product_daily_counts")
    .update({ total: Number(data.total) + 1 })
    .eq("day", day)
    .eq("event_name", event);
}

export async function recordConsentedEvent(
  event: ConsentEvent,
  detail?: string,
  options?: AnalyticsConsentOptions,
) {
  if (previewWritesDisabled()) return;
  if (!(await resolveConsent(options))) return;
  const admin = createSupabaseAdmin();
  if (!admin) return;
  const userId = await resolveUserId(options);
  if (!userId) return;
  const once = event !== "free_activity";
  const day = new Date().toISOString().slice(0, 10);
  const storedDetail = event === "free_activity" ? day : detail ?? null;
  if (once || event === "free_activity") {
    let query = admin.from("product_events").select("id").eq("user_id", userId).eq("event_name", event);
    if (event === "free_activity") query = query.eq("detail", day);
    const { data, error } = await query.limit(1);
    if (error || (data && data.length > 0)) return;
  }
  await admin.from("product_events").insert({
    user_id: userId,
    event_name: event,
    detail: storedDetail,
  });
}

export async function recordOperationalEvent(
  admin: NonNullable<ReturnType<typeof createSupabaseAdmin>>,
  userId: string,
  event: OperationalEvent,
  detail: string,
) {
  const { error } = await admin.from("product_events").insert({
    user_id: userId,
    event_name: event,
    detail,
  });
  if (error && !/product_events|schema cache|does not exist|check constraint|23514/i.test(error.message)) {
    throw new Error(error.message);
  }
}
