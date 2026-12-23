-- X5.35: read-only review of code that runs inside the seven account SECURITY
-- DEFINER functions and would inherit their search_path '' after
-- 20261222192500_x535_definer_search_path.sql.
--
-- A trigger or called function that sets no search_path of its own resolves
-- unqualified names through the caller's path. Under '' only pg_catalog is
-- searched, so such code fails if it names a table or function outside pg_catalog
-- without a schema. It fails with an error; it does not silently change behavior.
--
-- One SELECT statement. It reads only the system catalogs and writes nothing.
-- Run it in the SQL editor as postgres, the role that owns these functions.
--
-- Tables reached: those the seven functions write, plus every table an ON DELETE
-- action reaches from them through foreign keys (Supabase auth.* tables included).
--
-- status
--   ok      cannot inherit the empty path, or is a reviewed repository or production
--           version that uses only built-ins
--   REVIEW  a person must read the body: every table and non-built-in function it
--           names must be schema-qualified, or it must set its own search_path
-- The last row counts REVIEW findings. Proceeding requires zero, or a written
-- sign-off for each one.

with recursive
  written(relid, how) as (
    select pg_catalog.to_regclass(w.name)::oid, w.how
    from (values
      ('auth.users', 'DELETE by delete_own_account'),
      ('public.profiles', 'DELETE by delete_own_account'),
      ('public.favorite_stocks', 'DELETE by delete_own_account'),
      ('public.portfolios', 'DELETE by delete_own_account'),
      ('public.portfolio_stocks', 'DELETE by delete_own_account'),
      ('public.stock_reviews', 'DELETE by delete_own_account; UPDATE by stock_reviews_apply_moderation'),
      ('public.stock_evaluations', 'DELETE by delete_own_account; INSERT by record_stock_evaluation'),
      ('public.subscriptions', 'DELETE by delete_own_account; INSERT by start_trial_on_email_confirm'),
      ('public.product_daily_counts', 'INSERT or UPDATE by increment_daily_count')
    ) as w(name, how)
  ),
  reached(relid, how, route) as (
    select relid, how, array[relid] from written where relid is not null
    union all
    select con.conrelid,
      pg_catalog.format('%s through foreign key %s from %s',
        case con.confdeltype when 'c' then 'cascaded DELETE' else 'UPDATE by ON DELETE SET NULL or SET DEFAULT' end,
        con.conname, con.confrelid::regclass) collate "default",
      r.route || con.conrelid
    from reached as r
    join pg_catalog.pg_constraint as con on con.contype = 'f' and con.confrelid = r.relid
    where con.confdeltype in ('c', 'n', 'd')
      and not con.conrelid = any (r.route)
      and pg_catalog.array_length(r.route, 1) < 10
  ),
  tables as (
    select distinct on (relid) relid, how from reached order by relid, pg_catalog.array_length(route, 1)
  ),
  definer_owner as (
    select p.proowner as oid from pg_catalog.pg_proc as p
    where p.oid = pg_catalog.to_regprocedure('public.delete_own_account()')
  ),
  -- Functions without their own search_path that use only built-ins: signature,
  -- normalized body md5, source. Production versions were read from production in
  -- X5.35 and run under search_path '' in local tests.
  reviewed(name, body_md5, source) as (
    values
      ('public.stock_reviews_force_pending()', '4d0ff6d57ca33ba9b7a7d45fc1ef7e22', 'repository'),
      ('public.keep_portfolios_private()', '57b98d71b88acec63a11c5282a5cc21d', 'repository'),
      ('public.review_rejection_reason(text)', '0c3d293a6f3e2a30ad8f64cbdbb49608', 'repository'),
      ('auth.uid()', 'db2b6d31e36d695ba320257775be8b8a', 'production'),
      ('public.normalize_ticker()', 'dbc308a000ba72050d81ca6e0856721e', 'production'),
      ('public.update_updated_at()', 'eb89fa8f774be0d9671f03cd552e6860', 'production'),
      ('public.reset_review_moderation()', '27b58f761191f07ec4e407f1748eb6b1', 'production')
  ),
  classified as (
    select p.oid,
      case
        when l.lanname in ('internal', 'c') then 'ok: built-in or C function'
        when p.prosqlbody is not null then 'ok: SQL-standard body, names bound when it was created'
        when exists (select 1 from pg_catalog.unnest(p.proconfig) as c(v) where c.v like 'search_path=%')
          then 'ok: sets its own ' || (select c.v from pg_catalog.unnest(p.proconfig) as c(v) where c.v like 'search_path=%' limit 1)
        when exists (
          select 1 from reviewed as r
          where pg_catalog.to_regprocedure(r.name) = p.oid and not p.prosecdef
            and pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) = r.body_md5)
          then (select 'ok: reviewed ' || r.source || ' version, built-ins only' from reviewed as r
                where pg_catalog.to_regprocedure(r.name) = p.oid limit 1)
        else 'REVIEW'
      end as status
    from pg_catalog.pg_proc as p
    join pg_catalog.pg_language as l on l.oid = p.prolang
  ),
  findings(check_name, subject, detail, status, body_excerpt) as (
    select 'trigger',
      pg_catalog.format('%s: %s', t.tgrelid::regclass, t.tgname),
      pg_catalog.format('%s %s calls %s; table reached by %s',
        case when t.tgtype & 2 = 2 then 'BEFORE' when t.tgtype & 64 = 64 then 'INSTEAD OF' else 'AFTER' end,
        pg_catalog.concat_ws(' or ',
          case when t.tgtype & 4 = 4 then 'INSERT' end, case when t.tgtype & 8 = 8 then 'DELETE' end,
          case when t.tgtype & 16 = 16 then 'UPDATE' end, case when t.tgtype & 32 = 32 then 'TRUNCATE' end),
        t.tgfoid::regprocedure, tb.how),
      case when t.tgenabled = 'D' then 'ok: disabled' else c.status end,
      case when t.tgenabled <> 'D' and c.status = 'REVIEW'
        then pg_catalog.left(pg_catalog.regexp_replace(p.prosrc, '\s+', ' ', 'g'), 400) end
    from tables as tb
    join pg_catalog.pg_trigger as t on t.tgrelid = tb.relid and not t.tgisinternal
    join pg_catalog.pg_proc as p on p.oid = t.tgfoid
    join classified as c on c.oid = p.oid
    union all
    select 'called function', f.name,
      'called by ' || f.caller,
      coalesce(c.status, 'REVIEW'),
      case when coalesce(c.status, 'REVIEW') = 'REVIEW'
        then coalesce(pg_catalog.left(pg_catalog.regexp_replace(p.prosrc, '\s+', ' ', 'g'), 400), 'missing') end
    from (values
      ('auth.uid()', 'delete_own_account and record_stock_evaluation'),
      ('public.review_rejection_reason(text)', 'stock_reviews_apply_moderation')
    ) as f(name, caller)
    left join pg_catalog.pg_proc as p on p.oid = pg_catalog.to_regprocedure(f.name)
    left join classified as c on c.oid = p.oid
    union all
    select 'rule', pg_catalog.format('%s: %s', r.ev_class::regclass, r.rulename),
      'rule on a reached table; table reached by ' || tb.how, 'REVIEW',
      pg_catalog.left(pg_catalog.pg_get_ruledef(r.oid), 400)
    from tables as tb
    join pg_catalog.pg_rewrite as r on r.ev_class = tb.relid and r.rulename <> '_RETURN'
    union all
    select 'row security', cl.oid::regclass::text,
      pg_catalog.format('policies apply to %s here; their functions run with the inherited path; table reached by %s',
        pg_catalog.pg_get_userbyid((select oid from definer_owner)), tb.how),
      'REVIEW', null
    from tables as tb
    join pg_catalog.pg_class as cl on cl.oid = tb.relid
    where cl.relrowsecurity
      and (cl.relforcerowsecurity
           or (cl.relowner <> (select oid from definer_owner)
               and not exists (select 1 from pg_catalog.pg_roles as ro
                               where ro.oid = (select oid from definer_owner) and (ro.rolsuper or ro.rolbypassrls))))
      and exists (select 1 from pg_catalog.pg_policy as pol where pol.polrelid = cl.oid)
    union all
    select 'table', tb.relid::regclass::text, 'reached by ' || tb.how, 'info', null
    from tables as tb
  )
select check_name, subject, detail, status, body_excerpt
from (
  select 0 as section, * from findings
  union all
  select 1, 'summary', 'REVIEW findings', pg_catalog.count(*) filter (where status = 'REVIEW')::text, '', null
  from findings
) as report
order by section, check_name, subject;
