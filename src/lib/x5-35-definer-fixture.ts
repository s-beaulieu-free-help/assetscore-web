import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS = path.join(process.cwd(), "supabase", "migrations");

/** Migrations that define the seven account and billing SECURITY DEFINER functions, in order. */
export const ACCOUNT_CHAIN = [
  "20261125010000_user_features.sql",
  "20261125020000_subscriptions.sql",
  "20261125030000_product_events.sql",
  "20261126070000_conversion_events.sql",
  "20261126080000_portfolio_page_view.sql",
  "20261127010000_operational_guards.sql",
  "20261127030000_review_text_length.sql",
  "20261201180000_free_evaluation_limit.sql",
];

export const DEFINER_FIX = "20261222192500_x535_definer_search_path.sql";

export const SEVEN_DEFINERS = [
  "public.delete_own_account()",
  "public.has_pro_access(uuid)",
  "public.increment_daily_count(date, text)",
  "public.record_stock_evaluation(text)",
  "public.reject_without_pro()",
  "public.start_trial_on_email_confirm()",
  "public.stock_reviews_apply_moderation()",
];

/**
 * Supabase objects the account migrations expect but do not create. auth.uid() matches
 * the Supabase definition: unqualified built-ins, no search_path of its own.
 * The API roles can create objects in public, which is the case the fix defends against.
 */
export const PREREQUISITES = `
  create role anon nologin noinherit;
  create role authenticated nologin noinherit;
  create role service_role nologin noinherit bypassrls;
  grant usage, create on schema public to anon, authenticated, service_role;
  create schema auth;
  grant usage on schema auth to anon, authenticated, service_role;
  create table auth.users (id uuid primary key, email text, email_confirmed_at timestamptz);
  create function auth.uid() returns uuid language sql stable as $$
    select coalesce(
      nullif(current_setting('request.jwt.claim.sub', true), ''),
      (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
    )::uuid
  $$;
  create table public.profiles (id uuid primary key references auth.users (id) on delete cascade, display_name text);
  create table public.favorite_stocks (
    id bigint generated always as identity primary key,
    user_id uuid not null references auth.users (id) on delete cascade,
    ticker text not null
  );
  create table public.portfolios (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users (id) on delete cascade,
    name text,
    is_public boolean not null default false
  );
  create table public.portfolio_stocks (
    id bigint generated always as identity primary key,
    portfolio_id uuid not null references public.portfolios (id) on delete cascade,
    ticker text not null
  );
  create table public.stock_reviews (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users (id) on delete cascade,
    ticker text not null,
    review_text varchar(500),
    moderation_status text not null default 'pending'
  );
  alter table public.profiles enable row level security;
  alter table public.favorite_stocks enable row level security;
  alter table public.portfolios enable row level security;
  alter table public.portfolio_stocks enable row level security;
  alter table public.stock_reviews enable row level security;
  create view public.stock_review_summary as
    select ticker, count(*) as reviews from public.stock_reviews where moderation_status = 'approved' group by ticker;
  create function public.complete_portfolio(p_portfolio uuid) returns boolean language sql as $$ select true $$;
`;

/**
 * The repository has no definition of complete_portfolio(uuid), so PREREQUISITES has a
 * stand-in for 20261125010000. The lockdown aborts on any definition other than the
 * pinned production one; tests that do not review it drop the stand-in.
 */
export const DROP_STAND_IN = "drop function public.complete_portfolio(uuid);";

/** Normalized body md5, as the lockdown and the read-only queries compute it. */
export function bodyMd5(body: string) {
  return createHash("md5").update(body.replace(/^ +| +$/g, "").replace(/\s+/g, " ")).digest("hex");
}

/**
 * complete_portfolio(uuid) and handle_new_user() with the production shape: language,
 * SECURITY DEFINER, search_path, EXECUTE holders, statements and qualification. The
 * exact production text is not in the repository; only its md5 is, from the X5.35
 * production read.
 */
const COMPLETE_PORTFOLIO_BODY = `
DECLARE
  v_total numeric;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  PERFORM 1 FROM public.portfolios WHERE id = p_portfolio_id AND user_id = auth.uid() FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Portfolio not found';
  END IF;
  SELECT COALESCE(SUM(allocation), 0) INTO v_total FROM public.portfolio_stocks WHERE portfolio_id = p_portfolio_id;
  IF ABS(v_total - 100) > 0.0001 THEN
    RAISE EXCEPTION 'Allocations must total 100';
  END IF;
  UPDATE public.portfolios SET status = 'complete' WHERE id = p_portfolio_id;
END;
`;
const HANDLE_NEW_USER_BODY = `
BEGIN
  INSERT INTO public.profiles (id, display_name) VALUES (NEW.id, NEW.raw_user_meta_data ->> 'display_name');
  RETURN NEW;
END;
`;
export const PRODUCTION_DEFINERS = `
  ${DROP_STAND_IN}
  create function public.complete_portfolio(p_portfolio_id uuid) returns void
    language plpgsql security definer set search_path = public as $function$${COMPLETE_PORTFOLIO_BODY}$function$;
  revoke all on function public.complete_portfolio(uuid) from public;
  grant execute on function public.complete_portfolio(uuid) to authenticated;
  alter table auth.users add column if not exists raw_user_meta_data jsonb;
  create function public.handle_new_user() returns trigger
    language plpgsql security definer set search_path = public as $function$${HANDLE_NEW_USER_BODY}$function$;
  create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();
`;
const PINNED_PRODUCTION_MD5 = {
  complete_portfolio: "a8a973bf1130a731852bb09dc0ba0333",
  handle_new_user: "a013b14af11ed2bc7797af999026d0c8",
};

/**
 * The given lockdown or verification SQL with the two production md5 values replaced by
 * the stand-ins' md5, so the matching path can run locally. Every other pinned value,
 * and every check, is the file's own. Only production confirms the real md5 values.
 */
export function withStandInPins(sql: string) {
  const replaced = sql
    .replaceAll(PINNED_PRODUCTION_MD5.complete_portfolio, bodyMd5(COMPLETE_PORTFOLIO_BODY))
    .replaceAll(PINNED_PRODUCTION_MD5.handle_new_user, bodyMd5(HANDLE_NEW_USER_BODY));
  if (replaced === sql) throw new Error("the pinned production md5 values are not in this SQL");
  return replaced;
}

export function migration(file: string) {
  return readFileSync(path.join(MIGRATIONS, file), "utf8");
}

export async function accountDatabase(options: { fix: boolean }) {
  const db = new PGlite();
  await db.exec(PREREQUISITES);
  for (const file of ACCOUNT_CHAIN) await db.exec(migration(file));
  if (options.fix) await db.exec(migration(DEFINER_FIX));
  return db;
}
