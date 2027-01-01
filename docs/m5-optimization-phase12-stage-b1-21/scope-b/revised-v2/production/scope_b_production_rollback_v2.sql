-- Scope B production-only rollback for scope_b_production_deletion_v2.
-- Separately versioned. Frozen rollback SHA-256
-- f1a831e0caaefb508da9b124a514b8ebf3b4bd0f86fd779440a9562693425216 is unchanged.
-- Drops portfolio-parent ENABLE ALWAYS guards before dropping portfolio_guard.
-- Not authorized for production execution by this file.
-- Prohibited while any unresolved legacy-share row exists (OP1). No override.
-- Freeze columns remain in place.
-- Restores the production baseline delete_own_account body and assetscore_holdings_require_pro.
-- Drops the two deletion RPCs created by the production install.
-- SQL cannot independently verify project ref egmjrygfanjnsfldzmsy.
-- Operator hostname preflight remains mandatory.

begin isolation level read committed;
set local lock_timeout = '5s';
set local search_path = '';

do $env$
begin
  if pg_catalog.to_regrole('sec_facts_readonly') is null
     or pg_catalog.to_regrole('sec_ticker_ingest') is null
     or pg_catalog.to_regclass('public.sec_statement_facts') is null
     or pg_catalog.to_regclass('public.score_snapshots') is null
     or pg_catalog.to_regclass('public.on_demand_cache_state') is null then
    raise exception 'portfolio_guard: production-only objects are missing' using errcode = '55000';
  end if;
  if pg_catalog.to_regnamespace('b1_rehearsal') is not null
     or pg_catalog.to_regprocedure('b1_rehearsal.assert_identity()') is not null then
    raise exception 'portfolio_guard: b1_rehearsal identity is present' using errcode = '55000';
  end if;
  if current_user <> 'postgres' or session_user <> 'postgres' then
    raise exception 'portfolio_guard: run as postgres' using errcode = '55000';
  end if;
  if pg_catalog.current_database() <> 'postgres' then
    raise exception 'portfolio_guard: database must be postgres' using errcode = '55000';
  end if;
  if pg_catalog.current_setting('session_replication_role') <> 'origin' then
    raise exception 'portfolio_guard: session_replication_role must be origin' using errcode = '55000';
  end if;
  if pg_catalog.current_setting('server_version_num')::int < 170000
     or pg_catalog.current_setting('server_version_num')::int >= 180000 then
    raise exception 'portfolio_guard: PostgreSQL 17.x is required' using errcode = '55000';
  end if;
end
$env$;

do $ledger$
begin
  if pg_catalog.to_regclass('public.x528_migration_ledger') is null then
    raise exception 'portfolio_guard: migration ledger is missing' using errcode = '55000';
  end if;
  if not exists (select 1 from public.x528_migration_ledger where migration_id = 'scope_b_production_deletion_v2') then
    raise exception 'portfolio_guard: production Scope B install is not applied' using errcode = '55000';
  end if;
  if exists (select 1 from public.x528_migration_ledger where migration_id in
      ('scope_b_deletion_only_v1', 'scope_b_deletion_only_v2', 'scope_b_production_deletion_v1',
       '20261228100000_portfolio_guard_expand', '20261228110000_portfolio_guard_contract')) then
    raise exception 'portfolio_guard: another portfolio_guard migration is recorded' using errcode = '55000';
  end if;
  if pg_catalog.to_regnamespace('portfolio_guard') is null then
    raise exception 'portfolio_guard: schema portfolio_guard is missing' using errcode = '55000';
  end if;
end
$ledger$;

do $lock$
begin
  lock table auth.users in share row exclusive mode;
  lock table public.portfolios in access exclusive mode;
  lock table public.portfolio_stocks in access exclusive mode;
exception when others then
  raise exception 'portfolio_guard: rollback could not lock public.portfolio_stocks: %', sqlerrm using errcode = '55000';
end
$lock$;

do $pins$
declare
  r record;
begin
  for r in select * from (values
    ('portfolio_guard.legacy_unresolved(public.portfolio_stocks)', 'f56d535175829f4e9b1a315ec4adef4f', false),
    ('portfolio_guard.legacy_delete_guard()', '778861523473d29be54d3a7f22ca8175', true),
    ('portfolio_guard.legacy_share_preserve()', 'b39f255644f11f94168ac32b11f57633', true),
    ('portfolio_guard.holding_gate()', 'aafe2a4626c9d819f003035c156d1596', true),
    ('portfolio_guard.portfolio_parent_guard()', 'b825a5f61ff79f05bc7551c851f71048', true),
    ('public.delete_own_account()', 'b54b182aa4ea05c3500ad387a0f99d8e', true),
    ('public.delete_portfolios(uuid[])', 'ec6388fc42eb91c4db3a0e153e3f2db1', true),
    ('public.remove_portfolio_holding(uuid,uuid)', 'd49c19ddaf6e001973bf15cca331a337', true)
  ) v(sig, body, definer) loop
    if not exists (
      select 1 from pg_catalog.pg_proc p
      where p.oid = pg_catalog.to_regprocedure(r.sig)
        and pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
        and p.prosecdef = r.definer
        and p.proconfig = array['search_path=""']
        and pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) = r.body
    ) then
      raise exception 'portfolio_guard: % does not match the installed Scope B definition', r.sig using errcode = '55000';
    end if;
  end loop;
  if (select pg_catalog.string_agg(t.tgname || ' ' || t.tgenabled::text, ', ' order by t.tgname collate "C")
      from pg_catalog.pg_trigger t
      where t.tgrelid = 'public.portfolio_stocks'::pg_catalog.regclass
        and not t.tgisinternal
        and t.tgname in (
          'zz_portfolio_stocks_legacy_delete',
          'zz_portfolio_stocks_legacy_preserve',
          'zz_portfolio_stocks_legacy_truncate',
          'zzz_portfolio_stocks_gate'
        ))
     is distinct from 'zz_portfolio_stocks_legacy_delete A, zz_portfolio_stocks_legacy_preserve A, zz_portfolio_stocks_legacy_truncate A, zzz_portfolio_stocks_gate O' then
    raise exception 'portfolio_guard: installed Scope B holding triggers do not match the accepted enablement' using errcode = '55000';
  end if;
  if exists (
    select 1 from pg_catalog.pg_trigger t
    where t.tgrelid = 'public.portfolio_stocks'::pg_catalog.regclass
      and not t.tgisinternal
      and t.tgname = 'assetscore_holdings_require_pro'
  ) then
    raise exception 'portfolio_guard: unexpected assetscore_holdings_require_pro is present before rollback' using errcode = '55000';
  end if;
  if (select pg_catalog.string_agg(t.tgname || ' ' || t.tgenabled::text, ', ' order by t.tgname collate "C")
      from pg_catalog.pg_trigger t
      where t.tgrelid = 'public.portfolios'::pg_catalog.regclass
        and not t.tgisinternal
        and t.tgname in ('zz_portfolios_parent_delete', 'zz_portfolios_parent_truncate'))
     is distinct from 'zz_portfolios_parent_delete A, zz_portfolios_parent_truncate A' then
    raise exception 'portfolio_guard: installed portfolio-parent triggers do not match the accepted enablement' using errcode = '55000';
  end if;
end
$pins$;

-- OP1. No override. Refuses while any unresolved or unclassifiable row exists.
do $legacy$
declare v_found boolean;
begin
  if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'portfolio_guard: rollback requires READ COMMITTED' using errcode = '55000';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_locks l
    where l.locktype = 'relation' and l.pid = pg_catalog.pg_backend_pid()
      and l.relation = 'public.portfolio_stocks'::pg_catalog.regclass
      and l.mode = 'AccessExclusiveLock' and l.granted
  ) then
    raise exception 'portfolio_guard: rollback does not hold the exclusive lock on public.portfolio_stocks' using errcode = '55000';
  end if;
  if coalesce(pg_catalog.row_security_active('public.portfolio_stocks'::pg_catalog.regclass), true) then
    raise exception 'portfolio_guard: rollback refused while row security is active on public.portfolio_stocks' using errcode = '55000';
  end if;
  begin
    select exists (select 1 from public.portfolio_stocks s where coalesce(portfolio_guard.legacy_unresolved(s), true)) into v_found;
  exception when others then
    v_found := true;
  end;
  if coalesce(v_found, true) then
    raise exception 'portfolio_guard: rollback refused while unresolved legacy shares exist' using errcode = '55000';
  end if;
end
$legacy$;

CREATE OR REPLACE FUNCTION public.delete_own_account()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  uid uuid := auth.uid();
begin
  if uid is null then
    raise exception 'You need to be logged in to delete an account.';
  end if;

  delete from public.portfolio_stocks
  where portfolio_id in (select id from public.portfolios where user_id = uid);
  delete from public.portfolios where user_id = uid;
  delete from public.favorite_stocks where user_id = uid;
  delete from public.stock_reviews where user_id = uid;
  delete from public.stock_evaluations where user_id = uid;
  delete from public.subscriptions where user_id = uid;
  delete from public.profiles where id = uid;
  delete from auth.users where id = uid;
end;
$function$;

revoke all on function public.delete_own_account() from public, anon, authenticated, service_role;
grant execute on function public.delete_own_account() to authenticated;

drop trigger zz_portfolios_parent_delete on public.portfolios;
drop trigger zz_portfolios_parent_truncate on public.portfolios;
drop trigger zz_portfolio_stocks_legacy_delete on public.portfolio_stocks;
drop trigger zz_portfolio_stocks_legacy_truncate on public.portfolio_stocks;
drop trigger zz_portfolio_stocks_legacy_preserve on public.portfolio_stocks;
drop trigger zzz_portfolio_stocks_gate on public.portfolio_stocks;
create trigger assetscore_holdings_require_pro before insert or update on public.portfolio_stocks
  for each row execute function public.reject_without_pro();

drop function public.remove_portfolio_holding(uuid, uuid);
drop function public.delete_portfolios(uuid[]);

-- Every dependency on a guard relation, function, or type must come from inside portfolio_guard.
do $deps$
declare
  v_ns oid := 'portfolio_guard'::pg_catalog.regnamespace;
  v_ext text;
begin
  with guarded as (
    select 'pg_catalog.pg_class'::pg_catalog.regclass::oid as cls, c.oid from pg_catalog.pg_class c where c.relnamespace = v_ns
    union all select 'pg_catalog.pg_proc'::pg_catalog.regclass::oid, p.oid from pg_catalog.pg_proc p where p.pronamespace = v_ns
    union all select 'pg_catalog.pg_type'::pg_catalog.regclass::oid, t.oid from pg_catalog.pg_type t where t.typnamespace = v_ns
  ), dependents as (
    select distinct d.classid, d.objid, d.objsubid
    from pg_catalog.pg_depend d join guarded g on g.cls = d.refclassid and g.oid = d.refobjid
  ), located as (
    select x.*, case x.classid
      when 'pg_catalog.pg_class'::pg_catalog.regclass then (select c.relnamespace from pg_catalog.pg_class c where c.oid = x.objid)
      when 'pg_catalog.pg_proc'::pg_catalog.regclass then (select p.pronamespace from pg_catalog.pg_proc p where p.oid = x.objid)
      when 'pg_catalog.pg_type'::pg_catalog.regclass then (select t.typnamespace from pg_catalog.pg_type t where t.oid = x.objid)
      when 'pg_catalog.pg_constraint'::pg_catalog.regclass then (select k.connamespace from pg_catalog.pg_constraint k where k.oid = x.objid)
      when 'pg_catalog.pg_attrdef'::pg_catalog.regclass then (select c.relnamespace from pg_catalog.pg_attrdef a join pg_catalog.pg_class c on c.oid = a.adrelid where a.oid = x.objid)
      when 'pg_catalog.pg_trigger'::pg_catalog.regclass then (select c.relnamespace from pg_catalog.pg_trigger t join pg_catalog.pg_class c on c.oid = t.tgrelid where t.oid = x.objid)
      when 'pg_catalog.pg_rewrite'::pg_catalog.regclass then (select c.relnamespace from pg_catalog.pg_rewrite w join pg_catalog.pg_class c on c.oid = w.ev_class where w.oid = x.objid)
      when 'pg_catalog.pg_policy'::pg_catalog.regclass then (select c.relnamespace from pg_catalog.pg_policy p join pg_catalog.pg_class c on c.oid = p.polrelid where p.oid = x.objid)
      else null end as ns
    from dependents x
  )
  select pg_catalog.string_agg(pg_catalog.pg_describe_object(l.classid, l.objid, l.objsubid), '; ' order by l.classid, l.objid) into v_ext
  from located l
  where l.ns is distinct from v_ns
    and not (l.ns = 'pg_toast'::pg_catalog.regnamespace and l.classid = 'pg_catalog.pg_class'::pg_catalog.regclass);
  if v_ext is not null then
    raise exception 'portfolio_guard: external dependents of portfolio_guard: %', v_ext using errcode = '55000';
  end if;
end
$deps$;
-- Drop each object without CASCADE so that PostgreSQL also refuses any remaining dependent.
do $drop$
declare r record;
begin
  for r in select p.oid::pg_catalog.regprocedure as f from pg_catalog.pg_proc p
           where p.pronamespace = 'portfolio_guard'::pg_catalog.regnamespace order by p.oid::pg_catalog.regprocedure::text loop
    execute pg_catalog.format('drop function %s restrict', r.f);
  end loop;
  for r in select c.oid::pg_catalog.regclass as t from pg_catalog.pg_class c
           where c.relnamespace = 'portfolio_guard'::pg_catalog.regnamespace and c.relkind = 'r' order by c.relname loop
    execute pg_catalog.format('drop table %s restrict', r.t);
  end loop;
end
$drop$;
drop schema portfolio_guard restrict;

delete from public.x528_migration_ledger where migration_id = 'scope_b_production_deletion_v2';

do $post$
begin
  if pg_catalog.to_regnamespace('portfolio_guard') is not null then
    raise exception 'portfolio_guard: schema still exists after rollback' using errcode = '55000';
  end if;
  if pg_catalog.to_regprocedure('public.remove_portfolio_holding(uuid,uuid)') is not null
     or pg_catalog.to_regprocedure('public.delete_portfolios(uuid[])') is not null then
    raise exception 'portfolio_guard: deletion RPCs created by install are still present' using errcode = '55000';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_proc p
    where p.oid = pg_catalog.to_regprocedure('public.delete_own_account()')
      and pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
      and p.prosecdef
      and pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) = 'c33f96070fff2b95e9b2512153af364d'
      and p.proconfig = array['search_path=""']
      and p.proacl::text = '{postgres=X/postgres,authenticated=X/postgres}'
  ) then
    raise exception 'portfolio_guard: public.delete_own_account() was not restored to the production baseline' using errcode = '55000';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_trigger t
    where t.tgrelid = 'public.portfolio_stocks'::pg_catalog.regclass
      and not t.tgisinternal
      and t.tgname = 'assetscore_holdings_require_pro'
  ) then
    raise exception 'portfolio_guard: assetscore_holdings_require_pro was not restored' using errcode = '55000';
  end if;
  if exists (
    select 1 from pg_catalog.pg_trigger t
    where t.tgrelid = 'public.portfolio_stocks'::pg_catalog.regclass
      and not t.tgisinternal
      and t.tgname in (
        'zz_portfolio_stocks_legacy_delete',
        'zz_portfolio_stocks_legacy_preserve',
        'zz_portfolio_stocks_legacy_truncate',
        'zzz_portfolio_stocks_gate'
      )
  ) then
    raise exception 'portfolio_guard: Scope B holding triggers remain after rollback' using errcode = '55000';
  end if;
  if (select pg_catalog.count(*) from pg_catalog.pg_attribute a
      where a.attrelid = 'public.portfolio_stocks'::pg_catalog.regclass
        and a.attnum > 0 and not a.attisdropped
        and a.attname in ('freeze_price', 'freeze_price_date', 'freeze_source', 'freeze_currency', 'freeze_exchange')) <> 5 then
    raise exception 'portfolio_guard: freeze columns must remain after rollback' using errcode = '55000';
  end if;
  if exists (select 1 from public.x528_migration_ledger where migration_id = 'scope_b_production_deletion_v2') then
    raise exception 'portfolio_guard: production ledger row remains after rollback' using errcode = '55000';
  end if;
  if exists (
    select 1 from pg_catalog.pg_trigger t
    where t.tgrelid = 'public.portfolios'::pg_catalog.regclass
      and not t.tgisinternal
      and t.tgname in ('zz_portfolios_parent_delete', 'zz_portfolios_parent_truncate')
  ) then
    raise exception 'portfolio_guard: portfolio-parent triggers remain after rollback' using errcode = '55000';
  end if;
  if pg_catalog.to_regrole('sec_facts_readonly') is null
     or pg_catalog.to_regrole('sec_ticker_ingest') is null
     or pg_catalog.to_regclass('public.sec_statement_facts') is null
     or pg_catalog.to_regclass('public.score_snapshots') is null
     or pg_catalog.to_regclass('public.on_demand_cache_state') is null then
    raise exception 'portfolio_guard: production-only objects are missing after rollback' using errcode = '55000';
  end if;
end
$post$;

notify pgrst, 'reload schema';
commit;
