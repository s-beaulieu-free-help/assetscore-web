-- X5.35: seven account and billing SECURITY DEFINER functions resolve names only
-- through pg_catalog.
--
-- They used search_path = public (delete_own_account: public, auth). Any role that
-- can create objects in public could plant a better-matching overload, such as
-- public.jsonb_build_object(text, boolean, text, boolean) or
-- public.pg_advisory_xact_lock(integer), and record_stock_evaluation would run it
-- as the function owner. With search_path '' functions, operators and types resolve
-- only in pg_catalog. Every table and non-built-in function in these bodies is
-- already schema-qualified (public.*, auth.*), so behavior is unchanged.
--
-- Only proconfig changes: ALTER FUNCTION ... SET search_path = ''. Bodies, return
-- types, owners and EXECUTE grants are untouched. Each body must match the reviewed
-- repository version, compared with whitespace collapsed; any other body aborts.
-- Functions these bodies call without their own search_path (auth.uid(),
-- public.review_rejection_reason(text), the stock_reviews and portfolios triggers)
-- use only built-ins and keep working under the inherited empty path.
--
-- Run as the function owner or a superuser, before
-- 20261222193000_x535_sec_statement_facts_write_lockdown.sql. One DO block: atomic.
-- Applying it again changes nothing. Not applied by this file's presence alone.

do $definers$
declare
  saved_search_path constant text := pg_catalog.current_setting('search_path');
  -- signature, normalized body md5, reviewed search_path setting
  reviewed constant text[][] := array[
    ['public.delete_own_account()', 'c33f96070fff2b95e9b2512153af364d', 'search_path=public, auth'],
    ['public.has_pro_access(uuid)', 'a80f4fb111e8319efd4a0dc8c215a40e', 'search_path=public'],
    ['public.increment_daily_count(date, text)', 'f8b102478f64e452cbe1cf1fe3f154b2', 'search_path=public'],
    ['public.record_stock_evaluation(text)', 'e3a96b0f90b44413d063f4a1e2a2bc81', 'search_path=public'],
    ['public.reject_without_pro()', '007a5ab3b73bbf41d60895557588b42e', 'search_path=public'],
    ['public.start_trial_on_email_confirm()', 'e50a62d61efd6f5d8bc1dfd74bdbe2ac', 'search_path=public'],
    ['public.stock_reviews_apply_moderation()', '075dd3bb7d0cf029f09b7a3f68e7cc87', 'search_path=public']
  ];
  fn oid;
  proc record;
  i integer;
begin
  perform pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);

  -- Phase 1: every function exists, is SECURITY DEFINER, has the reviewed body and
  -- either the reviewed setting or the corrected one.
  for i in 1 .. pg_catalog.array_length(reviewed, 1) loop
    fn := pg_catalog.to_regprocedure(reviewed[i][1]);
    if fn is null then
      raise exception 'precondition failed: % is missing', reviewed[i][1];
    end if;
    select p.prosecdef, p.proconfig, p.prosrc into proc from pg_catalog.pg_proc as p where p.oid = fn;
    if not proc.prosecdef then
      raise exception 'precondition failed: % is not SECURITY DEFINER', reviewed[i][1];
    end if;
    if pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(proc.prosrc), '\s+', ' ', 'g')) <> reviewed[i][2] then
      raise exception 'precondition failed: the body of % differs from the reviewed version', reviewed[i][1];
    end if;
    if proc.proconfig is distinct from array[reviewed[i][3]]
       and proc.proconfig is distinct from array['search_path=""'] then
      raise exception 'precondition failed: % has unexpected settings %', reviewed[i][1], proc.proconfig;
    end if;
  end loop;

  -- Phase 2: replace the search_path setting only.
  for i in 1 .. pg_catalog.array_length(reviewed, 1) loop
    execute pg_catalog.format('alter function %s set search_path = %L',
      pg_catalog.to_regprocedure(reviewed[i][1])::regprocedure, '');
  end loop;

  -- Phase 3: the setting is exactly '' and nothing else changed.
  for i in 1 .. pg_catalog.array_length(reviewed, 1) loop
    select p.prosecdef, p.proconfig, p.prosrc into proc
    from pg_catalog.pg_proc as p where p.oid = pg_catalog.to_regprocedure(reviewed[i][1]);
    if proc.proconfig is distinct from array['search_path=""']
       or not proc.prosecdef
       or pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(proc.prosrc), '\s+', ' ', 'g')) <> reviewed[i][2] then
      raise exception 'post-check failed: % does not have search_path '''' with the reviewed body', reviewed[i][1];
    end if;
  end loop;

  perform pg_catalog.set_config('search_path', saved_search_path, true);
end
$definers$;
