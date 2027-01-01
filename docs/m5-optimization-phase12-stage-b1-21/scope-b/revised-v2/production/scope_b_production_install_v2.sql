-- Scope B production-only installation v2.
-- Separately versioned revision. Frozen production installer SHA-256
-- 6dd96d231a14c664222dcac37e6592872a7c8305cbf874b01d6e9dd241ed8753 is unchanged.
-- Adds ENABLE ALWAYS portfolio-parent DELETE and TRUNCATE guards.
-- Target: production project egmjrygfanjnsfldzmsy. SQL cannot independently verify that ref.
-- Operator hostname preflight remains mandatory.
-- Not authorized for production execution by this file.
-- Rollback: scope_b_production_rollback_v2.sql
-- Verify: scope_b_production_verify_v3.sql

begin isolation level read committed;
set local lock_timeout = '5s';
set local search_path = '';

do $env$
begin
  -- Production identity: require production-only markers. Do not use b1_rehearsal.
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

do $pre$
declare
  r record;
  v_ext oid;
  v_ver text;
begin
  -- STAGE 6R: confirm pgcrypto remains in extensions at 1.3 or later.
  select e.oid, e.extversion into v_ext, v_ver
  from pg_catalog.pg_extension e join pg_catalog.pg_namespace n on n.oid = e.extnamespace
  where e.extname = 'pgcrypto' and n.nspname = 'extensions';
  if v_ext is null or v_ver !~ '^[0-9]+(\.[0-9]+)*$'
     or pg_catalog.string_to_array(v_ver, '.')::int[] < array[1, 3] then
    raise exception 'portfolio_guard: pgcrypto 1.3 or later is required in schema extensions' using errcode = '55000';
  end if;
  if not pg_catalog.has_schema_privilege('postgres', 'extensions', 'USAGE') then
    raise exception 'portfolio_guard: postgres lacks USAGE on extensions' using errcode = '55000';
  end if;

  if pg_catalog.to_regnamespace('portfolio_guard') is not null then
    raise exception 'portfolio_guard: schema already exists' using errcode = '55000';
  end if;
  for r in select s from (values
    ('public.portfolios'), ('public.portfolio_stocks'), ('public.portfolio_history_days'),
    ('public.portfolio_holding_history'), ('public.portfolio_analysis_snapshots'),
    ('public.latest_prices'), ('public.normalized_price_bars'), ('public.subscriptions'),
    ('public.profiles'), ('public.favorite_stocks'), ('public.stock_reviews'),
    ('public.stock_evaluations'), ('public.x528_migration_ledger'), ('auth.users'),
    ('public.sec_statement_facts'), ('public.score_snapshots'), ('public.on_demand_cache_state')) v(s) loop
    if pg_catalog.to_regclass(r.s) is null then
      raise exception 'portfolio_guard: % is missing', r.s using errcode = '55000';
    end if;
  end loop;
  if exists (select 1 from public.x528_migration_ledger where migration_id in
      ('20261228100000_portfolio_guard_expand', '20261228110000_portfolio_guard_contract',
       'scope_b_deletion_only_v1', 'scope_b_deletion_only_v2',
       'scope_b_production_deletion_v1', 'scope_b_production_deletion_v2')) then
    raise exception 'portfolio_guard: ledger already records a portfolio_guard migration' using errcode = '55000';
  end if;

  -- Known production schema: holdings Pro trigger and baseline account deletion exist.
  -- STAGE 6R: confirm these objects are still present and Scope B objects are still absent.
  if pg_catalog.to_regprocedure('public.delete_own_account()') is null then
    raise exception 'portfolio_guard: public.delete_own_account() is missing' using errcode = '55000';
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
    raise exception 'portfolio_guard: public.delete_own_account() does not match the production baseline' using errcode = '55000';
  end if;
  if pg_catalog.to_regprocedure('public.reject_without_pro()') is null
     or pg_catalog.to_regprocedure('public.has_pro_access(uuid)') is null
     or pg_catalog.to_regprocedure('public.complete_portfolio(uuid)') is null then
    raise exception 'portfolio_guard: required production baseline functions are missing' using errcode = '55000';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_trigger t
    where t.tgrelid = 'public.portfolio_stocks'::pg_catalog.regclass
      and not t.tgisinternal
      and t.tgname = 'assetscore_holdings_require_pro'
  ) then
    raise exception 'portfolio_guard: assetscore_holdings_require_pro is missing' using errcode = '55000';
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
    raise exception 'portfolio_guard: Scope B holding triggers already exist' using errcode = '55000';
  end if;
  if exists (
    select 1 from pg_catalog.pg_trigger t
    where t.tgrelid = 'public.portfolios'::pg_catalog.regclass
      and not t.tgisinternal
      and t.tgname in ('zz_portfolios_parent_delete', 'zz_portfolios_parent_truncate')
  ) then
    raise exception 'portfolio_guard: portfolio-parent guards already exist' using errcode = '55000';
  end if;
  if exists (
    select 1 from pg_catalog.pg_attribute a
    where a.attrelid = 'public.portfolio_stocks'::pg_catalog.regclass
      and a.attname in ('freeze_price', 'freeze_price_date', 'freeze_source', 'freeze_currency', 'freeze_exchange')
      and a.attnum > 0 and not a.attisdropped
  ) then
    raise exception 'portfolio_guard: freeze columns already exist' using errcode = '55000';
  end if;

  -- Known repository migrations do not create these RPCs. STAGE 6R must confirm absence.
  -- If either RPC is present, refuse rather than replace an unknown production function.
  if pg_catalog.to_regprocedure('public.remove_portfolio_holding(uuid,uuid)') is not null
     or pg_catalog.to_regprocedure('public.delete_portfolios(uuid[])') is not null then
    raise exception 'portfolio_guard: unexpected deletion RPC already exists' using errcode = '55000';
  end if;

  -- Production evidence O9: portfolios and portfolio_stocks owner/ACL/RLS.
  -- STAGE 6R: reconfirm these ACLs if the live catalog has changed since O9.
  for r in select * from (values
    ('public.portfolios', '{postgres=arwdDxtm/postgres,anon=r/postgres,authenticated=arwd/postgres}'),
    ('public.portfolio_stocks', '{postgres=arwdDxtm/postgres,anon=r/postgres,authenticated=arwd/postgres}')
  ) v(rel, acl) loop
    if not exists (
      select 1 from pg_catalog.pg_class c
      where c.oid = pg_catalog.to_regclass(r.rel) and c.relacl::text = r.acl
        and pg_catalog.pg_get_userbyid(c.relowner) = 'postgres' and c.relrowsecurity and not c.relforcerowsecurity
    ) then
      raise exception 'portfolio_guard: % ACL, owner, or RLS does not match the production baseline', r.rel using errcode = '55000';
    end if;
  end loop;

  if not exists (
    select 1 from pg_catalog.pg_proc p
    where p.oid = pg_catalog.to_regprocedure('auth.uid()')
      and pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) = 'db2b6d31e36d695ba320257775be8b8a'
  ) then
    raise exception 'portfolio_guard: auth.uid() does not match the baseline' using errcode = '55000';
  end if;
  if pg_catalog.pg_get_userbyid((select relowner from pg_catalog.pg_class where oid = 'auth.users'::pg_catalog.regclass))
       is distinct from 'supabase_auth_admin'
     or (select relacl::text from pg_catalog.pg_class where oid = 'auth.users'::pg_catalog.regclass)
       is distinct from '{supabase_auth_admin=arwdDxtm/supabase_auth_admin,dashboard_user=arwdDxtm/supabase_auth_admin,postgres=ar*wdDxtm/supabase_auth_admin}' then
    raise exception 'portfolio_guard: auth.users owner or ACL does not match the production baseline' using errcode = '55000';
  end if;
  if not (pg_catalog.has_schema_privilege('postgres', 'auth', 'USAGE')
      and pg_catalog.has_table_privilege('postgres', 'auth.users', 'SELECT')
      and pg_catalog.has_table_privilege('postgres', 'auth.users', 'UPDATE')
      and pg_catalog.has_table_privilege('postgres', 'auth.users', 'DELETE')
      and pg_catalog.has_table_privilege('postgres', 'auth.users', 'TRIGGER')
      and pg_catalog.has_table_privilege('postgres', 'auth.users', 'REFERENCES')) then
    raise exception 'portfolio_guard: postgres lacks required privileges on auth.users' using errcode = '55000';
  end if;
  if pg_catalog.to_regrole('pg_write_all_data') is null
     or exists (select 1 from pg_catalog.pg_auth_members m where m.roleid = 'pg_write_all_data'::pg_catalog.regrole) then
    raise exception 'portfolio_guard: pg_write_all_data is missing or has members' using errcode = '55000';
  end if;
  if pg_catalog.to_regrole('anon') is null
     or pg_catalog.to_regrole('authenticated') is null
     or pg_catalog.to_regrole('service_role') is null
     or pg_catalog.to_regrole('supabase_auth_admin') is null then
    raise exception 'portfolio_guard: required API roles are missing' using errcode = '55000';
  end if;
end
$pre$;

lock table public.portfolios in access exclusive mode;
lock table public.portfolio_stocks in access exclusive mode;

create schema portfolio_guard;
revoke all on schema portfolio_guard from public, anon, authenticated, service_role;

create unlogged table portfolio_guard.held_locks (
  xact_id xid8 not null,
  level smallint not null check (level in (0, 1, 2, 3)),
  obj_id uuid not null,
  mode text not null check (mode in ('ref', 'share', 'write', 'delete')),
  primary key (xact_id, level, obj_id),
  check (
    (level = 0 and mode = 'ref') or
    (level = 1 and mode in ('ref', 'delete')) or
    (level = 2 and mode in ('ref', 'share', 'write', 'delete')) or
    (level = 3 and mode = 'share')
  )
);

create unlogged table portfolio_guard.operations (
  xact_id xid8 primary key,
  portfolio_id uuid not null,
  actor_id uuid not null,
  operation text not null check (operation in ('add', 'update', 'remove', 'freeze', 'complete', 'settings')),
  input_mode text not null check (input_mode in ('percent', 'dollar')),
  target_holding_id uuid,
  phase text not null check (phase in ('delete', 'deleted', 'reweight', 'active')),
  expected_weights jsonb not null default '{}'::jsonb check (pg_catalog.jsonb_typeof(expected_weights) = 'object'),
  check (operation not in ('remove', 'update') or target_holding_id is not null),
  check (
    (operation = 'remove' and phase in ('delete', 'deleted', 'reweight')) or
    (operation <> 'remove' and phase = 'active' and expected_weights = '{}'::jsonb)
  )
);

alter table portfolio_guard.held_locks enable row level security;
alter table portfolio_guard.operations enable row level security;

revoke all on all tables in schema portfolio_guard from public, anon, authenticated, service_role;

alter table public.portfolio_stocks
  add column if not exists freeze_price numeric,
  add column if not exists freeze_price_date date,
  add column if not exists freeze_source text,
  add column if not exists freeze_currency text,
  add column if not exists freeze_exchange text;

do $cols$
declare r record;
begin
  for r in select * from (values
    ('public.portfolio_stocks', 'freeze_price', 'numeric'),
    ('public.portfolio_stocks', 'freeze_price_date', 'date'),
    ('public.portfolio_stocks', 'freeze_source', 'text'),
    ('public.portfolio_stocks', 'freeze_currency', 'text'),
    ('public.portfolio_stocks', 'freeze_exchange', 'text')
  ) v(rel, col, typ) loop
    if not exists (
      select 1 from pg_catalog.pg_attribute a
      where a.attrelid = pg_catalog.to_regclass(r.rel) and a.attname = r.col and not a.attisdropped
        and not a.attnotnull and not a.atthasdef and pg_catalog.format_type(a.atttypid, a.atttypmod) = r.typ
    ) then
      raise exception 'portfolio_guard: column %.% has an unexpected definition', r.rel, r.col using errcode = '55000';
    end if;
  end loop;
end
$cols$;

create function portfolio_guard.setting_ms(p_name text) returns int language sql stable set search_path = '' as $$
  select case when v = '0' then 0 else (extract(epoch from v::interval) * 1000)::int end
  from (select pg_catalog.current_setting(p_name) v) s
$$;

create function portfolio_guard.enter() returns void language plpgsql set search_path = '' as $$
declare v_lt int; v_st int; v_want int := 5000; v_cap int; v_saved text; v_elapsed int; v_xmin xid8;
begin
  -- K1: refuse every replication mode other than origin and local before any registry lock.
  if coalesce(pg_catalog.current_setting('session_replication_role'), '') not in ('origin', 'local') then
    raise exception 'session_replication_role must be origin or local' using errcode = '55000';
  end if;
  if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'READ COMMITTED isolation is required';
  end if;
  v_lt := portfolio_guard.setting_ms('lock_timeout');
  v_st := portfolio_guard.setting_ms('statement_timeout');
  if v_st > 0 then v_want := least(v_want, greatest(v_st * 5 / 8, 1)); end if;
  v_saved := pg_catalog.current_setting('portfolio_guard.lock_cap', true);
  if v_saved ~ '^[0-9]{1,9}$' and v_saved::int > 0 then
    v_cap := least(v_saved::int, v_want);
  else
    v_cap := case when v_lt > 0 then least(v_lt, v_want) else v_want end;
    perform pg_catalog.set_config('portfolio_guard.lock_cap', v_cap::text, true);
  end if;
  v_elapsed := pg_catalog.floor(extract(epoch from (pg_catalog.clock_timestamp() - pg_catalog.statement_timestamp())) * 1000)::int;
  perform pg_catalog.set_config('lock_timeout', greatest(v_cap - v_elapsed, 1)::text, true);
  if pg_catalog.pg_try_advisory_xact_lock(28725, 1) then
    v_xmin := pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot());
    delete from portfolio_guard.held_locks where xact_id < v_xmin;
    delete from portfolio_guard.operations where xact_id < v_xmin;
  end if;
end $$;

create function portfolio_guard.rank(p_mode text) returns int language sql immutable set search_path = '' as $$
  select case p_mode when 'ref' then 1 when 'share' then 2 when 'write' then 3 when 'delete' then 4 end
$$;

create function portfolio_guard.admit(p_level smallint, p_id uuid, p_mode text) returns boolean language plpgsql set search_path = '' as $$
declare v_x xid8 := pg_catalog.pg_current_xact_id(); v_held text;
begin
  if p_id is null or portfolio_guard.rank(p_mode) is null then raise exception 'Invalid lock request'; end if;
  if exists (select 1 from portfolio_guard.held_locks where xact_id = v_x and level = 3) then
    raise exception 'No further locks are allowed after a snapshot' using errcode = '55000';
  end if;
  select mode into v_held from portfolio_guard.held_locks where xact_id = v_x and level = p_level and obj_id = p_id;
  if found then
    if portfolio_guard.rank(p_mode) > portfolio_guard.rank(v_held) then
      raise exception 'Lock upgrade is not allowed' using errcode = '55000';
    end if;
    return false;
  end if;
  if exists (select 1 from portfolio_guard.held_locks where xact_id = v_x and level = 0) then
    raise exception 'No further locks are allowed after history publication' using errcode = '55000';
  end if;
  if exists (select 1 from portfolio_guard.held_locks where xact_id = v_x and (level > p_level or (level = p_level and obj_id > p_id))) then
    raise exception 'Lock order violation' using errcode = '55000';
  end if;
  return true;
end $$;

create function portfolio_guard.record(p_level smallint, p_id uuid, p_mode text) returns void language sql set search_path = '' as $$
  insert into portfolio_guard.held_locks (xact_id, level, obj_id, mode)
  values (pg_catalog.pg_current_xact_id(), p_level, p_id, p_mode) on conflict do nothing
$$;

create function portfolio_guard.held(p_level smallint, p_id uuid) returns text language sql set search_path = '' as $$
  select mode from portfolio_guard.held_locks where xact_id = pg_catalog.pg_current_xact_id() and level = p_level and obj_id = p_id
$$;

create function portfolio_guard.lock_user(p_id uuid, p_mode text) returns boolean language plpgsql set search_path = '' as $$
begin
  perform portfolio_guard.enter();
  if p_mode is null or p_mode not in ('ref', 'delete') then raise exception 'Invalid user lock mode'; end if;
  if not portfolio_guard.admit(1::smallint, p_id, p_mode) then return true; end if;
  if p_mode = 'delete' then perform 1 from auth.users where id = p_id for update;
  else perform 1 from auth.users where id = p_id for key share; end if;
  if not found then return false; end if;
  perform portfolio_guard.record(1::smallint, p_id, p_mode);
  return true;
end $$;

create function portfolio_guard.lock_portfolio(p_id uuid, p_mode text, p_owner uuid default null) returns boolean language plpgsql set search_path = '' as $$
begin
  perform portfolio_guard.enter();
  if portfolio_guard.rank(p_mode) is null then raise exception 'Invalid portfolio lock mode'; end if;
  if p_id is null then return false; end if;
  if p_owner is not null and not exists (select 1 from public.portfolios where id = p_id and user_id = p_owner) then return false; end if;
  if not portfolio_guard.admit(2::smallint, p_id, p_mode) then return true; end if;
  if p_mode = 'delete' then
    perform 1 from public.portfolios where id = p_id and (p_owner is null or user_id = p_owner) for update;
  elsif p_mode = 'write' then
    perform 1 from public.portfolios where id = p_id and (p_owner is null or user_id = p_owner) for no key update;
  elsif p_mode = 'share' then
    perform 1 from public.portfolios where id = p_id and (p_owner is null or user_id = p_owner) for share;
  elsif p_mode = 'ref' then
    perform 1 from public.portfolios where id = p_id and (p_owner is null or user_id = p_owner) for key share;
  else
    raise exception 'Invalid portfolio lock mode';
  end if;
  if not found then return false; end if;
  perform portfolio_guard.record(2::smallint, p_id, p_mode);
  return true;
end $$;

create function portfolio_guard.lock_portfolios(p_ids uuid[], p_mode text, p_owner uuid default null) returns int language plpgsql set search_path = '' as $$
declare v_sorted uuid[]; v_id uuid; v_n int := 0;
begin
  perform portfolio_guard.enter();
  if p_mode is null or p_mode not in ('ref', 'write', 'delete') then raise exception 'Invalid portfolio lock mode'; end if;
  select coalesce(pg_catalog.array_agg(i order by i), '{}') into v_sorted from (select distinct pg_catalog.unnest(p_ids) i) s where i is not null;
  foreach v_id in array v_sorted loop
    if portfolio_guard.lock_portfolio(v_id, p_mode, p_owner) then v_n := v_n + 1; end if;
  end loop;
  return v_n;
end $$;

create function portfolio_guard.finite(v numeric) returns boolean language sql immutable set search_path = '' as $$
  select v is not null and v <> 'NaN'::numeric and v <> 'Infinity'::numeric and v <> '-Infinity'::numeric
$$;

create function portfolio_guard.locked_portfolio(p_id uuid) returns public.portfolios language plpgsql set search_path = '' as $$
declare v_uid uuid := auth.uid(); r public.portfolios;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  perform portfolio_guard.enter();
  if p_id is null or not exists (select 1 from public.portfolios where id = p_id and user_id = v_uid) then raise exception 'Portfolio not found or access denied'; end if;
  if not portfolio_guard.lock_user(v_uid, 'ref') then raise exception 'Portfolio not found or access denied'; end if;
  if not portfolio_guard.lock_portfolio(p_id, 'write', v_uid) then raise exception 'Portfolio not found or access denied'; end if;
  select * into r from public.portfolios where id = p_id and user_id = v_uid;
  if not found then raise exception 'Portfolio not found or access denied'; end if;
  return r;
end $$;

create function portfolio_guard.lock_draft_portfolio(p_id uuid) returns text language plpgsql set search_path = '' as $$
declare r public.portfolios;
begin
  r := portfolio_guard.locked_portfolio(p_id);
  if r.status is distinct from 'draft' then raise exception 'Portfolio is not a draft'; end if;
  return r.input_mode;
end $$;

create function portfolio_guard.lock_holdings(p_id uuid) returns void language plpgsql set search_path = '' as $$
declare v_ids uuid[]; v_id uuid;
begin
  if coalesce(portfolio_guard.held(2::smallint, p_id), '') not in ('write', 'delete') then
    raise exception 'Portfolio lock required before holding lock' using errcode = '55000';
  end if;
  perform portfolio_guard.enter();
  select coalesce(pg_catalog.array_agg(id order by id), '{}') into v_ids from public.portfolio_stocks where portfolio_id = p_id;
  foreach v_id in array v_ids loop
    perform 1 from public.portfolio_stocks where id = v_id for update;
  end loop;
end $$;

create function portfolio_guard.open_operation(p_portfolio uuid, p_operation text, p_mode text, p_target uuid default null) returns void
language plpgsql set search_path = '' as $$
declare v_x xid8 := pg_catalog.pg_current_xact_id();
begin
  if exists (select 1 from portfolio_guard.operations where xact_id = v_x) then
    raise exception 'An operation context is already open' using errcode = '55000';
  end if;
  if portfolio_guard.held(2::smallint, p_portfolio) is distinct from 'write' then
    raise exception 'Portfolio lock required before opening an operation' using errcode = '55000';
  end if;
  insert into portfolio_guard.operations (xact_id, portfolio_id, actor_id, operation, input_mode, target_holding_id, phase)
  values (v_x, p_portfolio, auth.uid(), p_operation, p_mode, p_target,
          case when p_operation = 'remove' then 'delete' else 'active' end);
end $$;

create function portfolio_guard.close_operation() returns void language plpgsql set search_path = '' as $$
begin
  delete from portfolio_guard.operations where xact_id = pg_catalog.pg_current_xact_id();
  if not found then raise exception 'No operation context is open' using errcode = '55000'; end if;
end $$;

create function portfolio_guard.derive_weights(p_id uuid) returns table(holding_id uuid, weight numeric) language plpgsql set search_path = '' as $$
declare ids uuid[]; amts numeric[]; units numeric[] := '{}'; total numeric; drift numeric := 1000000; big int := 1; i int;
begin
  select pg_catalog.array_agg(s.id order by s.created_at nulls last, s.id), pg_catalog.array_agg(s.amount order by s.created_at nulls last, s.id), pg_catalog.sum(s.amount)
    into ids, amts, total from public.portfolio_stocks s where s.portfolio_id = p_id;
  if ids is null then raise exception 'Portfolio has no holdings'; end if;
  for i in 1 .. pg_catalog.array_length(ids, 1) loop
    if not portfolio_guard.finite(amts[i]) or amts[i] <= 0 then raise exception 'Every holding needs a positive amount'; end if;
  end loop;
  for i in 1 .. pg_catalog.array_length(ids, 1) loop
    units[i] := pg_catalog.round(amts[i] / total * 1000000);
    drift := drift - units[i];
    if amts[i] > amts[big] then big := i; end if;
  end loop;
  units[big] := units[big] + drift;
  for i in 1 .. pg_catalog.array_length(ids, 1) loop
    if units[i] <= 0 then raise exception 'Dollar weight rounds to zero'; end if;
    holding_id := ids[i]; weight := units[i] / 10000; return next;
  end loop;
end $$;

create function portfolio_guard.all_amounts(p_id uuid) returns boolean language sql set search_path = '' as $$
  select exists (select 1 from public.portfolio_stocks where portfolio_id = p_id)
     and not exists (select 1 from public.portfolio_stocks where portfolio_id = p_id and (not portfolio_guard.finite(amount) or amount <= 0))
$$;

create function portfolio_guard.is_frozen(h public.portfolio_stocks) returns boolean language sql immutable set search_path = '' as $$
  select coalesce(
    portfolio_guard.finite(h.amount) and h.amount > 0
    and portfolio_guard.finite(h.shares) and h.shares > 0
    and portfolio_guard.finite(h.freeze_price) and h.freeze_price > 0
    and h.freeze_price_date is not null
    and h.freeze_source in ('latest_prices', 'on_demand')
    and h.shares = pg_catalog.round(h.amount / nullif(h.freeze_price, 0), 6),
    false)
$$;

create function portfolio_guard.history_eligible(p_id uuid) returns boolean language sql stable set search_path = '' as $$
  select exists (
    select 1 from public.portfolios p
    where p.id = p_id and p.status = 'complete' and p.input_mode = 'dollar'
      and exists (select 1 from public.portfolio_stocks s where s.portfolio_id = p.id)
      and not exists (select 1 from public.portfolio_stocks s where s.portfolio_id = p.id and not portfolio_guard.is_frozen(s))
  )
$$;

create function portfolio_guard.legacy_unresolved(h public.portfolio_stocks) returns boolean language sql immutable set search_path = '' as $$
  select not (
    (h.shares is null and h.freeze_price is null and h.freeze_price_date is null and h.freeze_source is null
     and h.freeze_currency is null and h.freeze_exchange is null)
    or portfolio_guard.is_frozen(h))
$$;

create function portfolio_guard.legacy_share_preserve() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  -- Explicit owner deletion discards the row. It is not a silent reprice and is
  -- documented separately. It is allowed so account and portfolio deletion remain possible.
  if tg_op = 'DELETE' then
    return old;
  end if;
  if tg_op = 'INSERT' then
    if portfolio_guard.legacy_unresolved(new) then
      raise exception 'portfolio_guard: legacy share count is preserved' using errcode = '55000';
    end if;
    return new;
  end if;
  if portfolio_guard.legacy_unresolved(old) and (
       new.shares is distinct from old.shares
       or new.amount is distinct from old.amount
       or new.ticker is distinct from old.ticker
       or new.portfolio_id is distinct from old.portfolio_id
       or new.id is distinct from old.id
       or new.freeze_price is distinct from old.freeze_price
       or new.freeze_price_date is distinct from old.freeze_price_date
       or new.freeze_source is distinct from old.freeze_source
       or new.freeze_currency is distinct from old.freeze_currency
       or new.freeze_exchange is distinct from old.freeze_exchange) then
    raise exception 'portfolio_guard: legacy share count is preserved' using errcode = '55000';
  end if;
  if portfolio_guard.legacy_unresolved(new) and not portfolio_guard.legacy_unresolved(old) then
    raise exception 'portfolio_guard: legacy share count is preserved' using errcode = '55000';
  end if;
  return new;
end $$;

create function portfolio_guard.legacy_delete_guard() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'TRUNCATE' then
    if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then
      raise exception 'READ COMMITTED isolation is required';
    end if;
    if exists (select 1 from public.portfolio_stocks s where portfolio_guard.legacy_unresolved(s)) then
      raise exception 'portfolio_guard: deletion is blocked by unresolved legacy shares' using errcode = 'LSD01';
    end if;
    return null;
  end if;
  if tg_op <> 'DELETE' then
    raise exception 'portfolio_guard: legacy deletion guard is attached to an unexpected event' using errcode = '55000';
  end if;
  if coalesce(portfolio_guard.legacy_unresolved(old), true) then
    raise exception 'portfolio_guard: deletion is blocked by unresolved legacy shares' using errcode = 'LSD01';
  end if;
  return old;
end $$;

create function portfolio_guard.portfolio_parent_guard() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'TRUNCATE' then
    if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then
      raise exception 'READ COMMITTED isolation is required';
    end if;
    if coalesce(pg_catalog.current_setting('session_replication_role'), '') not in ('origin', 'local') then
      raise exception 'portfolio_guard: portfolio deletion is blocked in replica mode' using errcode = '55000';
    end if;
    raise exception 'portfolio_guard: portfolio truncation is not allowed' using errcode = '55000';
  end if;
  if tg_op <> 'DELETE' then
    raise exception 'portfolio_guard: portfolio parent guard is attached to an unexpected event' using errcode = '55000';
  end if;
  if coalesce(pg_catalog.current_setting('session_replication_role'), '') not in ('origin', 'local') then
    raise exception 'portfolio_guard: portfolio deletion is blocked in replica mode' using errcode = '55000';
  end if;
  perform 1 from public.portfolio_stocks s where s.portfolio_id = old.id order by s.id for update;
  if exists (
    select 1 from public.portfolio_stocks s
    where s.portfolio_id = old.id
      and coalesce(portfolio_guard.legacy_unresolved(s), true)
  ) then
    raise exception 'portfolio_guard: deletion is blocked by unresolved legacy shares' using errcode = 'LSD01';
  end if;
  return old;
end $$;

create function portfolio_guard.holding_gate() returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_x xid8 := pg_catalog.pg_current_xact_id();
  op portfolio_guard.operations;
  v_pid uuid;
  v_w jsonb;
  v_expected numeric;
begin
  select * into op from portfolio_guard.operations o where o.xact_id = v_x;
  if not found then
    if tg_op = 'DELETE' then return old; end if;
    if auth.uid() is null then
      raise exception 'You need to be logged in.' using errcode = '42501';
    end if;
    if public.has_pro_access(auth.uid()) then return new; end if;
    raise exception 'This action is included with AssetScore Pro.' using errcode = '42501';
  end if;

  v_pid := case when tg_op = 'INSERT' then new.portfolio_id else old.portfolio_id end;
  if v_pid is distinct from op.portfolio_id
     or (tg_op = 'UPDATE' and new.portfolio_id is distinct from op.portfolio_id)
     or auth.uid() is distinct from op.actor_id then
    raise exception 'Holding write is outside the operation context' using errcode = '42501';
  end if;

  if op.operation in ('add', 'update', 'freeze', 'complete', 'settings') then
    if tg_op = 'DELETE' then
      raise exception 'Holding deletion is not allowed in this operation' using errcode = '42501';
    end if;
    if not coalesce(public.has_pro_access(op.actor_id), false) then
      raise exception 'This action is included with AssetScore Pro.' using errcode = '42501';
    end if;
    return new;
  end if;

  if op.operation is distinct from 'remove' then
    raise exception 'Unknown operation context' using errcode = '42501';
  end if;
  if portfolio_guard.held(2::smallint, op.portfolio_id) is distinct from 'write'
     or not exists (select 1 from public.portfolios p where p.id = op.portfolio_id and p.user_id = op.actor_id
                    and p.status = 'draft' and p.input_mode = op.input_mode) then
    raise exception 'Removal context is not valid' using errcode = '42501';
  end if;

  if tg_op = 'DELETE' then
    if op.phase <> 'delete' or old.id is distinct from op.target_holding_id then
      raise exception 'Removal context does not cover this holding' using errcode = '42501';
    end if;
    update portfolio_guard.operations o set phase = 'deleted' where o.xact_id = v_x;
    return old;
  elsif tg_op = 'UPDATE' then
    if op.phase <> 'reweight' or op.input_mode <> 'dollar' or old.id = op.target_holding_id then
      raise exception 'Removal context does not allow this update' using errcode = '42501';
    end if;
    v_w := op.expected_weights -> old.id::text;
    if v_w is null or pg_catalog.jsonb_typeof(v_w) <> 'number' then
      raise exception 'Removal context does not allow this update' using errcode = '42501';
    end if;
    v_expected := v_w::numeric;
    if not portfolio_guard.finite(v_expected) or not portfolio_guard.finite(new.allocation)
       or v_expected <= 0 or v_expected > 100 or v_expected <> pg_catalog.round(v_expected, 4)
       or new.allocation <> v_expected then
      raise exception 'Allocation does not match the derived weight' using errcode = '42501';
    end if;
    if (pg_catalog.to_jsonb(old) - 'allocation') is distinct from (pg_catalog.to_jsonb(new) - 'allocation') then
      raise exception 'Removal may change only allocation' using errcode = '42501';
    end if;
    update portfolio_guard.operations o set expected_weights = o.expected_weights - old.id::text where o.xact_id = v_x;
    return new;
  end if;
  raise exception 'Removal context does not allow inserts' using errcode = '42501';
end $$;

create function portfolio_guard.removal_reweight(p_id uuid) returns void language plpgsql set search_path = '' as $$
declare v_x xid8 := pg_catalog.pg_current_xact_id(); v_map jsonb := '{}'::jsonb; r record;
begin
  if not exists (select 1 from portfolio_guard.operations o where o.xact_id = v_x and o.portfolio_id = p_id
                 and o.operation = 'remove' and o.phase = 'deleted' and o.input_mode = 'dollar') then
    raise exception 'Removal context is not ready for reweighting' using errcode = '55000';
  end if;
  for r in select d.holding_id, d.weight from portfolio_guard.derive_weights(p_id) d
           join public.portfolio_stocks s on s.id = d.holding_id
           where s.allocation <> d.weight order by d.holding_id loop
    if not portfolio_guard.finite(r.weight) or r.weight <= 0 or r.weight > 100 or r.weight <> pg_catalog.round(r.weight, 4) then
      raise exception 'Derived weight is invalid' using errcode = '55000';
    end if;
    v_map := v_map || pg_catalog.jsonb_build_object(r.holding_id::text, r.weight);
  end loop;
  update portfolio_guard.operations o set phase = 'reweight', expected_weights = v_map where o.xact_id = v_x;
  for r in select e.key::uuid as holding_id, e.value::numeric as weight from pg_catalog.jsonb_each(v_map) e order by e.key::uuid loop
    update public.portfolio_stocks s set allocation = r.weight where s.id = r.holding_id and s.portfolio_id = p_id;
  end loop;
  if (select o.expected_weights from portfolio_guard.operations o where o.xact_id = v_x) is distinct from '{}'::jsonb then
    raise exception 'Removal reweight was not fully applied' using errcode = '55000';
  end if;
  if exists (select 1 from portfolio_guard.derive_weights(p_id) d join public.portfolio_stocks s on s.id = d.holding_id
             where s.allocation <> d.weight) then
    raise exception 'Stored allocations do not match dollar amounts';
  end if;
end $$;

create function public.remove_portfolio_holding(p_portfolio_id uuid, p_holding_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_mode text; v_rows int;
begin
  v_mode := portfolio_guard.lock_draft_portfolio(p_portfolio_id);
  perform portfolio_guard.lock_holdings(p_portfolio_id);
  if not exists (select 1 from public.portfolio_stocks s where s.id = p_holding_id and s.portfolio_id = p_portfolio_id) then
    raise exception 'Holding not found';
  end if;
  perform portfolio_guard.open_operation(p_portfolio_id, 'remove', v_mode, p_holding_id);
  delete from public.portfolio_stocks s where s.id = p_holding_id and s.portfolio_id = p_portfolio_id;
  get diagnostics v_rows = row_count;
  if v_rows <> 1 then raise exception 'Holding could not be removed'; end if;
  if v_mode = 'dollar' and portfolio_guard.all_amounts(p_portfolio_id) then
    perform portfolio_guard.removal_reweight(p_portfolio_id);
  end if;
  if (select o.expected_weights from portfolio_guard.operations o where o.xact_id = pg_catalog.pg_current_xact_id()) is distinct from '{}'::jsonb then
    raise exception 'Removal reweight was not fully applied' using errcode = '55000';
  end if;
  perform portfolio_guard.close_operation();
end $$;

create function public.delete_portfolios(p_portfolio_ids uuid[]) returns int
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := auth.uid(); v_ids uuid[]; v_id uuid; v_n int := 0;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  perform portfolio_guard.enter();
  if p_portfolio_ids is null or pg_catalog.cardinality(p_portfolio_ids) not between 1 and 100
     or pg_catalog.array_position(p_portfolio_ids, null) is not null then
    raise exception 'Invalid portfolio list';
  end if;
  select pg_catalog.array_agg(i order by i) into v_ids from (select distinct pg_catalog.unnest(p_portfolio_ids) i) s;
  if (select pg_catalog.count(*) from public.portfolios where id = any(v_ids) and user_id = v_uid) <> pg_catalog.cardinality(v_ids) then
    raise exception 'Portfolio not found or access denied';
  end if;
  if not portfolio_guard.lock_user(v_uid, 'ref') then raise exception 'Portfolio not found or access denied'; end if;
  if portfolio_guard.lock_portfolios(v_ids, 'delete', v_uid) <> pg_catalog.cardinality(v_ids) then
    raise exception 'Portfolio not found or access denied';
  end if;
  foreach v_id in array v_ids loop
    perform portfolio_guard.lock_holdings(v_id);
    delete from public.portfolios where id = v_id and user_id = v_uid;
    if not found then raise exception 'Portfolio could not be deleted'; end if;
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

drop trigger assetscore_holdings_require_pro on public.portfolio_stocks;

create trigger zz_portfolio_stocks_legacy_delete before delete on public.portfolio_stocks
  for each row execute function portfolio_guard.legacy_delete_guard();
alter table public.portfolio_stocks enable always trigger zz_portfolio_stocks_legacy_delete;

create trigger zz_portfolio_stocks_legacy_truncate before truncate on public.portfolio_stocks
  for each statement execute function portfolio_guard.legacy_delete_guard();
alter table public.portfolio_stocks enable always trigger zz_portfolio_stocks_legacy_truncate;

create trigger zz_portfolio_stocks_legacy_preserve before insert or update or delete on public.portfolio_stocks
  for each row execute function portfolio_guard.legacy_share_preserve();
alter table public.portfolio_stocks enable always trigger zz_portfolio_stocks_legacy_preserve;

create trigger zzz_portfolio_stocks_gate before insert or update or delete on public.portfolio_stocks
  for each row execute function portfolio_guard.holding_gate();

create trigger zz_portfolios_parent_delete before delete on public.portfolios
  for each row execute function portfolio_guard.portfolio_parent_guard();
alter table public.portfolios enable always trigger zz_portfolios_parent_delete;

create trigger zz_portfolios_parent_truncate before truncate on public.portfolios
  for each statement execute function portfolio_guard.portfolio_parent_guard();
alter table public.portfolios enable always trigger zz_portfolios_parent_truncate;

create or replace function public.delete_own_account() returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); v_ids uuid[]; v_id uuid;
begin
  if uid is null then raise exception 'You need to be logged in to delete an account.'; end if;
  if not portfolio_guard.lock_user(uid, 'delete') then raise exception 'Account not found'; end if;
  select coalesce(pg_catalog.array_agg(id order by id), '{}') into v_ids from public.portfolios where user_id = uid;
  perform portfolio_guard.lock_portfolios(v_ids, 'delete', uid);
  foreach v_id in array v_ids loop
    perform portfolio_guard.lock_holdings(v_id);
    delete from public.portfolios where id = v_id and user_id = uid;
  end loop;
  delete from public.favorite_stocks where user_id = uid;
  delete from public.stock_reviews where user_id = uid;
  delete from public.stock_evaluations where user_id = uid;
  delete from public.subscriptions where user_id = uid;
  delete from public.profiles where id = uid;
  delete from auth.users where id = uid;
end $$;

revoke all on all functions in schema portfolio_guard from public, anon, authenticated, service_role;

revoke all on function
  public.remove_portfolio_holding(uuid, uuid),
  public.delete_portfolios(uuid[]),
  public.delete_own_account()
from public, anon, authenticated, service_role;

grant execute on function
  public.remove_portfolio_holding(uuid, uuid),
  public.delete_portfolios(uuid[]),
  public.delete_own_account()
to authenticated;

do $pins$
declare
  r record;
begin
  if pg_catalog.to_regrole('sec_facts_readonly') is null
     or pg_catalog.to_regrole('sec_ticker_ingest') is null
     or pg_catalog.to_regclass('public.sec_statement_facts') is null
     or pg_catalog.to_regclass('public.score_snapshots') is null
     or pg_catalog.to_regclass('public.on_demand_cache_state') is null then
    raise exception 'portfolio_guard: production-only objects are missing after install' using errcode = '55000';
  end if;
  if pg_catalog.to_regnamespace('b1_rehearsal') is not null then
    raise exception 'portfolio_guard: b1_rehearsal identity is present after install' using errcode = '55000';
  end if;
  if pg_catalog.to_regnamespace('portfolio_guard') is null then
    raise exception 'portfolio_guard: schema portfolio_guard is missing after install' using errcode = '55000';
  end if;
  if exists (
    select 1 from pg_catalog.pg_trigger t
    where t.tgrelid = 'public.portfolio_stocks'::pg_catalog.regclass
      and not t.tgisinternal
      and t.tgname = 'assetscore_holdings_require_pro'
  ) then
    raise exception 'portfolio_guard: assetscore_holdings_require_pro is still present' using errcode = '55000';
  end if;
  if (select pg_catalog.string_agg(a.attname || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod) || ' ' || case when a.attnotnull then 't' else 'f' end, ', ' order by a.attname collate "C")
      from pg_catalog.pg_attribute a
      where a.attrelid = 'public.portfolio_stocks'::pg_catalog.regclass
        and a.attnum > 0 and not a.attisdropped
        and a.attname in ('freeze_price', 'freeze_price_date', 'freeze_source', 'freeze_currency', 'freeze_exchange'))
     is distinct from 'freeze_currency text f, freeze_exchange text f, freeze_price numeric f, freeze_price_date date f, freeze_source text f' then
    raise exception 'portfolio_guard: freeze columns do not match the accepted Scope B definition' using errcode = '55000';
  end if;
  if exists (
    select 1 from pg_catalog.pg_attribute a
    left join pg_catalog.pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
    where a.attrelid = 'public.portfolio_stocks'::pg_catalog.regclass
      and a.attname like 'freeze\_%'
      and not a.attisdropped
      and (a.atthasdef or d.adbin is not null or a.attidentity <> '' or a.attgenerated <> '')
  ) then
    raise exception 'portfolio_guard: freeze columns must not have defaults' using errcode = '55000';
  end if;

  for r in select * from (values
    ('portfolio_guard.admit(smallint,uuid,text)', '9eb890239f01f6c472a1091424f6854d', false),
    ('portfolio_guard.all_amounts(uuid)', 'd1ade19d0bcba22a4bd8091a920e614c', false),
    ('portfolio_guard.close_operation()', '56a2a00179e7fcb0adcdcad2d7be9da0', false),
    ('portfolio_guard.derive_weights(uuid)', 'd707c2ef2f62144fad217a6e786a25d1', false),
    ('portfolio_guard.enter()', 'f0018c9eb9bedb46e39762e0dcceea78', false),
    ('portfolio_guard.finite(numeric)', '0761c4253e6aff6c6a6e1f17412395e1', false),
    ('portfolio_guard.held(smallint,uuid)', '55522c6884b414e5182fd1328bff066d', false),
    ('portfolio_guard.history_eligible(uuid)', 'b384eac47f0a6ab0453866b36cc5e262', false),
    ('portfolio_guard.holding_gate()', 'aafe2a4626c9d819f003035c156d1596', true),
    ('portfolio_guard.is_frozen(public.portfolio_stocks)', 'cc6976960e63d5f04758aa78e67f5b73', false),
    ('portfolio_guard.legacy_delete_guard()', '778861523473d29be54d3a7f22ca8175', true),
    ('portfolio_guard.legacy_share_preserve()', 'b39f255644f11f94168ac32b11f57633', true),
    ('portfolio_guard.legacy_unresolved(public.portfolio_stocks)', 'f56d535175829f4e9b1a315ec4adef4f', false),
    ('portfolio_guard.lock_draft_portfolio(uuid)', '10c427d5eeb87f38166aa924c4a04c30', false),
    ('portfolio_guard.lock_holdings(uuid)', 'b82b09d2b6066ef4c3bbad8d27bcceb4', false),
    ('portfolio_guard.lock_portfolio(uuid,text,uuid)', 'a98a945bc85c62e89247fa91d72536e8', false),
    ('portfolio_guard.lock_portfolios(uuid[],text,uuid)', '483d55636002ba408d43a2f0cad288cf', false),
    ('portfolio_guard.lock_user(uuid,text)', 'bf2f07c321e87ba1636eb61f74ef0c34', false),
    ('portfolio_guard.locked_portfolio(uuid)', '08eeb9c272c0cc3c6b973d43b51e3d8c', false),
    ('portfolio_guard.open_operation(uuid,text,text,uuid)', 'da0629d700840bb38c17fc1fd71e7db6', false),
    ('portfolio_guard.portfolio_parent_guard()', 'b825a5f61ff79f05bc7551c851f71048', true),
    ('portfolio_guard.rank(text)', 'ad35ebdeb2883f14a5fa7f327f59dbf3', false),
    ('portfolio_guard.record(smallint,uuid,text)', 'ff428728abf13b9dc39be22786690516', false),
    ('portfolio_guard.removal_reweight(uuid)', 'd0cac5f78d588215cd5d92af124d80fd', false),
    ('portfolio_guard.setting_ms(text)', '8ee1ff8bbaa57dde5a708e1702904982', false),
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
      raise exception 'portfolio_guard: % does not match the accepted Scope B definition', r.sig using errcode = '55000';
    end if;
  end loop;

  for r in select * from (values
    ('public.delete_own_account()'),
    ('public.delete_portfolios(uuid[])'),
    ('public.remove_portfolio_holding(uuid,uuid)')
  ) v(sig) loop
    if (select p.proacl::text from pg_catalog.pg_proc p where p.oid = pg_catalog.to_regprocedure(r.sig))
         is distinct from '{postgres=X/postgres,authenticated=X/postgres}' then
      raise exception 'portfolio_guard: % ACL does not match the accepted deletion RPC protection', r.sig using errcode = '55000';
    end if;
    if not pg_catalog.has_function_privilege('authenticated', pg_catalog.to_regprocedure(r.sig), 'EXECUTE')
       or pg_catalog.has_function_privilege('anon', pg_catalog.to_regprocedure(r.sig), 'EXECUTE')
       or pg_catalog.has_function_privilege('service_role', pg_catalog.to_regprocedure(r.sig), 'EXECUTE') then
      raise exception 'portfolio_guard: % EXECUTE grants do not match the accepted deletion RPC protection', r.sig using errcode = '55000';
    end if;
  end loop;

  if exists (
    select 1 from pg_catalog.pg_proc p
    where p.pronamespace = 'portfolio_guard'::pg_catalog.regnamespace
      and (
        pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')
        or pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE')
        or pg_catalog.has_function_privilege('service_role', p.oid, 'EXECUTE')
        or p.proacl::text is distinct from '{postgres=X/postgres}'
      )
  ) then
    raise exception 'portfolio_guard: guard functions are executable outside postgres' using errcode = '55000';
  end if;
  if pg_catalog.has_schema_privilege('anon', 'portfolio_guard', 'USAGE')
     or pg_catalog.has_schema_privilege('authenticated', 'portfolio_guard', 'USAGE')
     or pg_catalog.has_schema_privilege('service_role', 'portfolio_guard', 'USAGE') then
    raise exception 'portfolio_guard: API roles have USAGE on portfolio_guard' using errcode = '55000';
  end if;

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
    raise exception 'portfolio_guard: Scope B holding triggers do not match the accepted enablement' using errcode = '55000';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_trigger t
    where t.tgrelid = 'public.portfolios'::pg_catalog.regclass
      and not t.tgisinternal
      and t.tgname = 'assetscore_portfolios_require_pro'
  ) then
    raise exception 'portfolio_guard: assetscore_portfolios_require_pro is missing after install' using errcode = '55000';
  end if;
  if (select pg_catalog.string_agg(t.tgname || ' ' || t.tgenabled::text || ' ' || pg_catalog.pg_get_triggerdef(t.oid), E'\n' order by t.tgname collate "C")
      from pg_catalog.pg_trigger t
      where t.tgrelid = 'public.portfolios'::pg_catalog.regclass
        and not t.tgisinternal
        and t.tgname in ('zz_portfolios_parent_delete', 'zz_portfolios_parent_truncate'))
     is distinct from pg_catalog.concat_ws(E'\n',
      'zz_portfolios_parent_delete A CREATE TRIGGER zz_portfolios_parent_delete BEFORE DELETE ON public.portfolios FOR EACH ROW EXECUTE FUNCTION portfolio_guard.portfolio_parent_guard()',
      'zz_portfolios_parent_truncate A CREATE TRIGGER zz_portfolios_parent_truncate BEFORE TRUNCATE ON public.portfolios FOR EACH STATEMENT EXECUTE FUNCTION portfolio_guard.portfolio_parent_guard()') then
    raise exception 'portfolio_guard: portfolio-parent triggers do not match the accepted definition' using errcode = '55000';
  end if;
  if (select pg_catalog.pg_get_userbyid(c.relowner) from pg_catalog.pg_class c
      where c.oid = 'public.portfolios'::pg_catalog.regclass) is distinct from 'postgres' then
    raise exception 'portfolio_guard: public.portfolios is not owned by postgres' using errcode = '55000';
  end if;

  if exists (
    select 1 from pg_catalog.pg_class c
    where c.relnamespace = 'portfolio_guard'::pg_catalog.regnamespace
      and c.relkind = 'r'
      and (not c.relrowsecurity or c.relforcerowsecurity)
  ) then
    raise exception 'portfolio_guard: guard tables must have RLS enabled and not forced' using errcode = '55000';
  end if;
  if exists (
    select 1 from pg_catalog.pg_policy p
    join pg_catalog.pg_class c on c.oid = p.polrelid
    where c.relnamespace = 'portfolio_guard'::pg_catalog.regnamespace
  ) then
    raise exception 'portfolio_guard: guard tables must not have policies' using errcode = '55000';
  end if;
  if pg_catalog.to_regrole('pg_write_all_data') is null
     or exists (select 1 from pg_catalog.pg_auth_members m where m.roleid = 'pg_write_all_data'::pg_catalog.regrole) then
    raise exception 'portfolio_guard: pg_write_all_data is missing or has members' using errcode = '55000';
  end if;
end
$pins$;

insert into public.x528_migration_ledger (migration_id, notes)
values ('scope_b_production_deletion_v2', 'Scope B production-only deletion guard with portfolio-parent protection.');

notify pgrst, 'reload schema';

commit;
