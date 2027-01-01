-- Scope B deletion-only candidate scope_b_deletion_only_v2. PENDING OWNER REVIEW.
-- Separately versioned revision of frozen candidate scope_b_deletion_only_v1
-- SHA-256 439feb24c7df8461d71cd24b24fd9c6a608659efee7fb23e2484b183cdb245bc.
-- Adds ENABLE ALWAYS portfolio-parent DELETE and TRUNCATE guards.
-- Preserves every unresolved legacy share count and does not transform data.
-- Does not modify the frozen v1 candidate, manifest, Stage 5 evidence, installer, verifier, or rollback.
-- Rollback: sql/scope_b_rollback_v2.sql.
-- Not authorized for production execution by this file.

begin isolation level read committed;
set local lock_timeout = '5s';
set local search_path = '';

do $env$
declare v_ref text; v_expected text;
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname in ('sec_facts_readonly', 'sec_ticker_ingest'))
     or pg_catalog.to_regclass('public.sec_statement_facts') is not null
     or pg_catalog.to_regclass('public.score_snapshots') is not null
     or pg_catalog.to_regclass('public.on_demand_cache_state') is not null then
    raise exception 'B1 identity: production-only objects are present' using errcode = '55000';
  end if;
  if pg_catalog.to_regprocedure('b1_rehearsal.assert_identity()') is null then
    raise exception 'B1 identity: this revision is limited to the bound B1 rehearsal project' using errcode = '55000';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_proc p join pg_catalog.pg_language l on l.oid = p.prolang
    where p.oid = pg_catalog.to_regprocedure('b1_rehearsal.assert_identity()')
      and pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) = 'ad6fc926f9b5bc40599dca0867074aaa'
      and pg_catalog.pg_get_userbyid(p.proowner) = 'postgres' and not p.prosecdef and not p.proisstrict
      and p.provolatile = 's' and l.lanname = 'plpgsql' and p.proconfig = array['search_path=""']
  ) or not exists (
    select 1 from pg_catalog.pg_proc p
    where p.oid = pg_catalog.to_regprocedure('b1_rehearsal.identity_immutable()')
      and pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) = '3f85df1c21b0ef2ea007a276babde854'
      and pg_catalog.pg_get_userbyid(p.proowner) = 'postgres' and not p.prosecdef
  ) then
    raise exception 'B1 identity: the identity functions do not match the pinned definitions' using errcode = '55000';
  end if;
  v_ref := b1_rehearsal.assert_identity();
  v_expected := pg_catalog.current_setting('b1_rehearsal.expected_project_ref', true);
  if v_ref is null or v_ref !~ '^[a-z]{20}$' or v_ref = 'egmjrygfanjnsfldzmsy' then
    raise exception 'B1 identity: the bound project reference is invalid' using errcode = '55000';
  end if;
  if v_expected is null or v_expected = '' or v_expected is distinct from v_ref then
    raise exception 'B1 identity: b1_rehearsal.expected_project_ref must equal the bound project reference' using errcode = '55000';
  end if;
  if current_user <> 'postgres' then
    raise exception 'portfolio_guard: run as postgres' using errcode = '55000';
  end if;
  if pg_catalog.current_setting('session_replication_role') <> 'origin' then
    raise exception 'portfolio_guard: session_replication_role must be origin' using errcode = '55000';
  end if;
  if pg_catalog.current_setting('server_version_num')::int < 170000 then
    raise exception 'portfolio_guard: PostgreSQL 17 or later is required' using errcode = '55000';
  end if;
end
$env$;

do $pre$
declare
  r record;
  v_ext oid;
  v_ver text;
begin
  select e.oid, e.extversion into v_ext, v_ver
  from pg_catalog.pg_extension e join pg_catalog.pg_namespace n on n.oid = e.extnamespace
  where e.extname = 'pgcrypto' and n.nspname = 'extensions';
  if v_ext is null or v_ver !~ '^[0-9]+(\.[0-9]+)*$'
     or pg_catalog.string_to_array(v_ver, '.')::int[] < array[1, 3] then
    raise exception 'portfolio_guard: pgcrypto 1.3 or later is required in schema extensions' using errcode = '55000';
  end if;
  for r in select s from (values ('extensions.hmac(bytea,bytea,text)'), ('extensions.gen_random_bytes(integer)')) v(s) loop
    if pg_catalog.to_regprocedure(r.s) is null or not exists (
      select 1 from pg_catalog.pg_depend d
      where d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass and d.objid = pg_catalog.to_regprocedure(r.s)
        and d.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass and d.refobjid = v_ext and d.deptype = 'e'
    ) then
      raise exception 'portfolio_guard: % is not a pgcrypto function', r.s using errcode = '55000';
    end if;
    if not pg_catalog.has_function_privilege('postgres', pg_catalog.to_regprocedure(r.s), 'EXECUTE') then
      raise exception 'portfolio_guard: postgres cannot execute %', r.s using errcode = '55000';
    end if;
  end loop;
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
    ('public.stock_evaluations'), ('public.x528_migration_ledger'), ('auth.users')) v(s) loop
    if pg_catalog.to_regclass(r.s) is null then
      raise exception 'portfolio_guard: % is missing', r.s using errcode = '55000';
    end if;
  end loop;
  if exists (select 1 from public.x528_migration_ledger where migration_id in
      ('20261228100000_portfolio_guard_expand', '20261228110000_portfolio_guard_contract',
       'scope_b_deletion_only_v1', 'scope_b_deletion_only_v2')) then
    raise exception 'portfolio_guard: ledger already records a portfolio_guard migration' using errcode = '55000';
  end if;
  if pg_catalog.to_regprocedure('public.keep_portfolios_private()') is not null then
    raise exception 'portfolio_guard: unexpected keep_portfolios_private' using errcode = '55000';
  end if;

  for r in select * from (values
    ('public.complete_portfolio(uuid)', 'a8a973bf1130a731852bb09dc0ba0333', '{postgres=X/postgres,authenticated=X/postgres}'),
    ('public.delete_own_account()', 'c33f96070fff2b95e9b2512153af364d', '{postgres=X/postgres,authenticated=X/postgres}'),
    ('public.reject_without_pro()', '007a5ab3b73bbf41d60895557588b42e', null),
    ('public.has_pro_access(uuid)', 'a80f4fb111e8319efd4a0dc8c215a40e', '{postgres=X/postgres}'),
    ('public.normalize_ticker()', 'dbc308a000ba72050d81ca6e0856721e', null),
    ('public.update_updated_at()', 'eb89fa8f774be0d9671f03cd552e6860', null),
    ('public.portfolio_history_job_holdings()', 'bc6be72c1e4c35dd22c37e0cc91077bd', '{postgres=X/postgres,service_role=X/postgres}'),
    ('public.portfolio_history_job_portfolios()', '08f38e27e4814418ab6c0a3c8227947a', '{postgres=X/postgres,service_role=X/postgres}'),
    ('public.publish_portfolio_history_snapshot(jsonb,jsonb)', 'a24fc1ba64c4d63b0192190ee95a7339', '{postgres=X/postgres,service_role=X/postgres}'),
    ('public.handle_new_user()', 'a013b14af11ed2bc7797af999026d0c8', null),
    ('public.start_trial_on_email_confirm()', 'e50a62d61efd6f5d8bc1dfd74bdbe2ac', null)
  ) v(sig, body, acl) loop
    if not exists (
      select 1 from pg_catalog.pg_proc p
      where p.oid = pg_catalog.to_regprocedure(r.sig)
        and pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
        and pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) = r.body
        and p.proacl::text is not distinct from r.acl
    ) then
      raise exception 'portfolio_guard: % does not match the baseline', r.sig using errcode = '55000';
    end if;
  end loop;
  if not exists (
    select 1 from pg_catalog.pg_proc p
    where p.oid = pg_catalog.to_regprocedure('auth.uid()')
      and pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) = 'db2b6d31e36d695ba320257775be8b8a'
  ) then
    raise exception 'portfolio_guard: auth.uid() does not match the baseline' using errcode = '55000';
  end if;

  for r in select * from (values
    ('public.portfolios', '{postgres=arwdDxtm/postgres,anon=r/postgres,authenticated=arwd/postgres}'),
    ('public.portfolio_stocks', '{postgres=arwdDxtm/postgres,anon=r/postgres,authenticated=arwd/postgres}'),
    ('public.portfolio_history_days', '{postgres=arwdDxtm/postgres,service_role=ar/postgres,authenticated=r/postgres}'),
    ('public.portfolio_holding_history', '{postgres=arwdDxtm/postgres,service_role=ar/postgres,authenticated=r/postgres}'),
    ('public.portfolio_analysis_snapshots', '{postgres=arwdDxtm/postgres,authenticated=r/postgres}')
  ) v(rel, acl) loop
    if not exists (
      select 1 from pg_catalog.pg_class c
      where c.oid = pg_catalog.to_regclass(r.rel) and c.relacl::text = r.acl
        and pg_catalog.pg_get_userbyid(c.relowner) = 'postgres' and c.relrowsecurity and not c.relforcerowsecurity
    ) then
      raise exception 'portfolio_guard: % ACL, owner, or RLS does not match the baseline', r.rel using errcode = '55000';
    end if;
  end loop;
  if (select pg_catalog.string_agg(c.relname || '.' || a.attname || '=' || a.attacl::text, ';' order by c.relname collate "C", a.attname collate "C")
      from pg_catalog.pg_attribute a join pg_catalog.pg_class c on c.oid = a.attrelid
      where a.attacl is not null and a.attrelid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass,
        'public.portfolio_history_days'::pg_catalog.regclass, 'public.portfolio_holding_history'::pg_catalog.regclass,
        'public.portfolio_analysis_snapshots'::pg_catalog.regclass))
     is distinct from 'portfolios.is_public={authenticated=w/postgres};portfolios.name={authenticated=w/postgres}' then
    raise exception 'portfolio_guard: column ACLs do not match the baseline' using errcode = '55000';
  end if;

  if (select pg_catalog.md5(pg_catalog.string_agg(pg_catalog.concat_ws('|', c.relname, p.polname, p.polcmd, p.polpermissive,
        (select pg_catalog.string_agg(case when pr = 0 then 'public' else pg_catalog.pg_get_userbyid(pr)::text end, ','
           order by case when pr = 0 then 'public' else pg_catalog.pg_get_userbyid(pr)::text end collate "C") from pg_catalog.unnest(p.polroles) pr),
        coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), ''), coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '')),
        E'\n' order by c.relname collate "C", p.polname collate "C"))
      from pg_catalog.pg_policy p join pg_catalog.pg_class c on c.oid = p.polrelid
      where p.polrelid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass,
        'public.portfolio_history_days'::pg_catalog.regclass, 'public.portfolio_holding_history'::pg_catalog.regclass,
        'public.portfolio_analysis_snapshots'::pg_catalog.regclass)) is distinct from '7ddb3a8b5b091a12b3f088bf27e3933e' then
    raise exception 'portfolio_guard: RLS policies do not match the baseline' using errcode = '55000';
  end if;
  if (select pg_catalog.md5(pg_catalog.string_agg(pg_catalog.concat_ws('|', c.relname, a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull,
        coalesce(pg_catalog.pg_get_expr(d.adbin, d.adrelid), '')), E'\n' order by c.relname collate "C", a.attnum))
      from pg_catalog.pg_attribute a join pg_catalog.pg_class c on c.oid = a.attrelid
      left join pg_catalog.pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
      where a.attrelid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass,
        'public.portfolio_history_days'::pg_catalog.regclass, 'public.portfolio_holding_history'::pg_catalog.regclass,
        'public.portfolio_analysis_snapshots'::pg_catalog.regclass, 'public.latest_prices'::pg_catalog.regclass, 'public.normalized_price_bars'::pg_catalog.regclass)
        and a.attnum > 0 and not a.attisdropped
        and not (c.relname = 'portfolio_stocks' and a.attname like 'freeze\_%')
        and not (c.relname = 'portfolio_analysis_snapshots' and a.attname in ('analyzed_at', 'holdings_fingerprint'))) is distinct from '536ef7b94070fcb104fe034f8aa6203f' then
    raise exception 'portfolio_guard: columns do not match the baseline' using errcode = '55000';
  end if;
  if (select pg_catalog.md5(pg_catalog.string_agg(pg_catalog.concat_ws('|', c.relname, k.conname, pg_catalog.pg_get_constraintdef(k.oid), k.convalidated),
        E'\n' order by c.relname collate "C", k.conname collate "C"))
      from pg_catalog.pg_constraint k join pg_catalog.pg_class c on c.oid = k.conrelid
      where k.conrelid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass,
        'public.portfolio_history_days'::pg_catalog.regclass, 'public.portfolio_holding_history'::pg_catalog.regclass,
        'public.portfolio_analysis_snapshots'::pg_catalog.regclass)
        and k.conname <> 'portfolio_stocks_freeze_consistency' and k.contype <> 't') is distinct from '1c51b5ecc69b4b974589780770586692' then
    raise exception 'portfolio_guard: constraints or foreign keys do not match the baseline' using errcode = '55000';
  end if;
  if (select pg_catalog.count(*) from pg_catalog.pg_trigger t join pg_catalog.pg_constraint k on k.oid = t.tgconstraint
      where k.contype = 'f' and k.conrelid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass,
        'public.portfolio_history_days'::pg_catalog.regclass, 'public.portfolio_holding_history'::pg_catalog.regclass,
        'public.portfolio_analysis_snapshots'::pg_catalog.regclass) and t.tgisinternal and t.tgenabled = 'O') <> 20 then
    raise exception 'portfolio_guard: foreign-key triggers are not all enabled' using errcode = '55000';
  end if;

  if (select pg_catalog.string_agg(pg_catalog.pg_get_triggerdef(t.oid) || ' [' || t.tgenabled::text || ']', E'\n'
        order by pg_catalog.pg_get_triggerdef(t.oid) collate "C")
      from pg_catalog.pg_trigger t
      where not t.tgisinternal and t.tgrelid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass,
        'public.portfolio_history_days'::pg_catalog.regclass, 'public.portfolio_holding_history'::pg_catalog.regclass,
        'public.portfolio_analysis_snapshots'::pg_catalog.regclass, 'auth.users'::pg_catalog.regclass))
     is distinct from pg_catalog.concat_ws(E'\n',
      'CREATE TRIGGER assetscore_holdings_require_pro BEFORE INSERT OR UPDATE ON public.portfolio_stocks FOR EACH ROW EXECUTE FUNCTION public.reject_without_pro() [O]',
      'CREATE TRIGGER assetscore_portfolios_require_pro BEFORE INSERT OR UPDATE ON public.portfolios FOR EACH ROW EXECUTE FUNCTION public.reject_without_pro() [O]',
      'CREATE TRIGGER assetscore_start_trial AFTER INSERT OR UPDATE OF email_confirmed_at ON auth.users FOR EACH ROW EXECUTE FUNCTION public.start_trial_on_email_confirm() [O]',
      'CREATE TRIGGER normalize_portfolio_ticker BEFORE INSERT OR UPDATE OF ticker ON public.portfolio_stocks FOR EACH ROW EXECUTE FUNCTION public.normalize_ticker() [O]',
      'CREATE TRIGGER on_auth_user_created AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION public.handle_new_user() [O]',
      'CREATE TRIGGER portfolios_updated_at BEFORE UPDATE ON public.portfolios FOR EACH ROW EXECUTE FUNCTION public.update_updated_at() [O]') then
    raise exception 'portfolio_guard: triggers do not match the baseline' using errcode = '55000';
  end if;
  if exists (
    select 1 from pg_catalog.pg_trigger t
    where t.tgrelid = 'public.portfolios'::pg_catalog.regclass
      and not t.tgisinternal
      and t.tgname in ('zz_portfolios_parent_delete', 'zz_portfolios_parent_truncate')
  ) then
    raise exception 'portfolio_guard: portfolio-parent guards already exist' using errcode = '55000';
  end if;

  if not (pg_catalog.has_schema_privilege('postgres', 'auth', 'USAGE')
      and pg_catalog.has_table_privilege('postgres', 'auth.users', 'SELECT')
      and pg_catalog.has_table_privilege('postgres', 'auth.users', 'UPDATE')
      and pg_catalog.has_table_privilege('postgres', 'auth.users', 'DELETE')
      and pg_catalog.has_table_privilege('postgres', 'auth.users', 'TRIGGER')
      and pg_catalog.has_table_privilege('postgres', 'auth.users', 'REFERENCES')) then
    raise exception 'portfolio_guard: postgres lacks required privileges on auth.users' using errcode = '55000';
  end if;
  if exists (select 1 from pg_catalog.pg_auth_members m where m.roleid = 'pg_write_all_data'::pg_catalog.regrole) then
    raise exception 'portfolio_guard: pg_write_all_data has members' using errcode = '55000';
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
  v_expected jsonb := $expected${
  "added_column_defaults": "none",
  "added_columns": "portfolio_stocks.freeze_currency text false, portfolio_stocks.freeze_exchange text false, portfolio_stocks.freeze_price numeric false, portfolio_stocks.freeze_price_date date false, portfolio_stocks.freeze_source text false",
  "auth.uid body": "db2b6d31e36d695ba320257775be8b8a",
  "auth_fk public.favorite_stocks.favorite_stocks_user_id_fkey": "c | t | OOOO",
  "auth_fk public.portfolios.portfolios_user_id_fkey": "c | t | OOOO",
  "auth_fk public.product_events.product_events_user_id_fkey": "c | t | OOOO",
  "auth_fk public.profiles.profiles_id_fkey": "c | t | OOOO",
  "auth_fk public.stock_evaluations.stock_evaluations_user_id_fkey": "c | t | OOOO",
  "auth_fk public.stock_reviews.stock_reviews_user_id_fkey": "c | t | OOOO",
  "auth_fk public.subscriptions.subscriptions_user_id_fkey": "c | t | OOOO",
  "auth_fk_def public.favorite_stocks.favorite_stocks_user_id_fkey": "FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE",
  "auth_fk_def public.portfolios.portfolios_user_id_fkey": "FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE",
  "auth_fk_def public.product_events.product_events_user_id_fkey": "FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE",
  "auth_fk_def public.profiles.profiles_id_fkey": "FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE",
  "auth_fk_def public.stock_evaluations.stock_evaluations_user_id_fkey": "FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE",
  "auth_fk_def public.stock_reviews.stock_reviews_user_id_fkey": "FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE",
  "auth_fk_def public.subscriptions.subscriptions_user_id_fkey": "FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE",
  "column_acl public.portfolios.is_public": "{authenticated=w/postgres}",
  "column_acl public.portfolios.name": "{authenticated=w/postgres}",
  "columns": "536ef7b94070fcb104fe034f8aa6203f",
  "constraints": "1c51b5ecc69b4b974589780770586692",
  "fk_triggers_enabled": "20",
  "function portfolio_guard.admit(smallint,uuid,text)": "9eb890239f01f6c472a1091424f6854d | postgres | invoker | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | boolean",
  "function portfolio_guard.all_amounts(uuid)": "d1ade19d0bcba22a4bd8091a920e614c | postgres | invoker | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | boolean",
  "function portfolio_guard.close_operation()": "56a2a00179e7fcb0adcdcad2d7be9da0 | postgres | invoker | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | void",
  "function portfolio_guard.derive_weights(uuid)": "d707c2ef2f62144fad217a6e786a25d1 | postgres | invoker | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | TABLE(holding_id uuid, weight numeric)",
  "function portfolio_guard.enter()": "f0018c9eb9bedb46e39762e0dcceea78 | postgres | invoker | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | void",
  "function portfolio_guard.finite(numeric)": "0761c4253e6aff6c6a6e1f17412395e1 | postgres | invoker | i | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | boolean",
  "function portfolio_guard.held(smallint,uuid)": "55522c6884b414e5182fd1328bff066d | postgres | invoker | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | text",
  "function portfolio_guard.history_eligible(uuid)": "b384eac47f0a6ab0453866b36cc5e262 | postgres | invoker | s | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | boolean",
  "function portfolio_guard.holding_gate()": "aafe2a4626c9d819f003035c156d1596 | postgres | definer | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | trigger",
  "function portfolio_guard.is_frozen(public.portfolio_stocks)": "cc6976960e63d5f04758aa78e67f5b73 | postgres | invoker | i | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | boolean",
  "function portfolio_guard.legacy_delete_guard()": "778861523473d29be54d3a7f22ca8175 | postgres | definer | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | trigger",
  "function portfolio_guard.legacy_share_preserve()": "b39f255644f11f94168ac32b11f57633 | postgres | definer | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | trigger",
  "function portfolio_guard.legacy_unresolved(public.portfolio_stocks)": "f56d535175829f4e9b1a315ec4adef4f | postgres | invoker | i | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | boolean",
  "function portfolio_guard.lock_draft_portfolio(uuid)": "10c427d5eeb87f38166aa924c4a04c30 | postgres | invoker | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | text",
  "function portfolio_guard.portfolio_parent_guard()": "b825a5f61ff79f05bc7551c851f71048 | postgres | definer | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | trigger",
  "function portfolio_guard.lock_holdings(uuid)": "b82b09d2b6066ef4c3bbad8d27bcceb4 | postgres | invoker | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | void",
  "function portfolio_guard.lock_portfolio(uuid,text,uuid)": "a98a945bc85c62e89247fa91d72536e8 | postgres | invoker | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | boolean",
  "function portfolio_guard.lock_portfolios(uuid[],text,uuid)": "483d55636002ba408d43a2f0cad288cf | postgres | invoker | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | integer",
  "function portfolio_guard.lock_user(uuid,text)": "bf2f07c321e87ba1636eb61f74ef0c34 | postgres | invoker | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | boolean",
  "function portfolio_guard.locked_portfolio(uuid)": "08eeb9c272c0cc3c6b973d43b51e3d8c | postgres | invoker | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | public.portfolios",
  "function portfolio_guard.open_operation(uuid,text,text,uuid)": "da0629d700840bb38c17fc1fd71e7db6 | postgres | invoker | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | void",
  "function portfolio_guard.rank(text)": "ad35ebdeb2883f14a5fa7f327f59dbf3 | postgres | invoker | i | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | integer",
  "function portfolio_guard.record(smallint,uuid,text)": "ff428728abf13b9dc39be22786690516 | postgres | invoker | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | void",
  "function portfolio_guard.removal_reweight(uuid)": "d0cac5f78d588215cd5d92af124d80fd | postgres | invoker | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | void",
  "function portfolio_guard.setting_ms(text)": "8ee1ff8bbaa57dde5a708e1702904982 | postgres | invoker | s | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | integer",
  "function public.complete_portfolio(uuid)": "a8a973bf1130a731852bb09dc0ba0333 | postgres | definer | v | {search_path=public} | {postgres=X/postgres,authenticated=X/postgres} | void",
  "function public.delete_own_account()": "b54b182aa4ea05c3500ad387a0f99d8e | postgres | definer | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres,authenticated=X/postgres} | void",
  "function public.delete_portfolios(uuid[])": "ec6388fc42eb91c4db3a0e153e3f2db1 | postgres | definer | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres,authenticated=X/postgres} | integer",
  "function public.handle_new_user()": "a013b14af11ed2bc7797af999026d0c8 | postgres | definer | v | {search_path=public} | - | trigger",
  "function public.has_pro_access(uuid)": "a80f4fb111e8319efd4a0dc8c215a40e | postgres | definer | s | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres} | boolean",
  "function public.normalize_ticker()": "dbc308a000ba72050d81ca6e0856721e | postgres | invoker | v | - | - | trigger",
  "function public.portfolio_history_job_holdings()": "bc6be72c1e4c35dd22c37e0cc91077bd | postgres | definer | s | {search_path=pg_catalog} | {postgres=X/postgres,service_role=X/postgres} | TABLE(portfolio_id uuid, ticker text, shares numeric)",
  "function public.portfolio_history_job_portfolios()": "08f38e27e4814418ab6c0a3c8227947a | postgres | definer | s | {search_path=pg_catalog} | {postgres=X/postgres,service_role=X/postgres} | TABLE(id uuid)",
  "function public.publish_portfolio_history_snapshot(jsonb,jsonb)": "a24fc1ba64c4d63b0192190ee95a7339 | postgres | definer | v | {search_path=pg_catalog} | {postgres=X/postgres,service_role=X/postgres} | jsonb",
  "function public.reject_without_pro()": "007a5ab3b73bbf41d60895557588b42e | postgres | definer | v | {\"search_path=\\\"\\\"\"} | - | trigger",
  "function public.remove_portfolio_holding(uuid,uuid)": "d49c19ddaf6e001973bf15cca331a337 | postgres | definer | v | {\"search_path=\\\"\\\"\"} | {postgres=X/postgres,authenticated=X/postgres} | void",
  "function public.start_trial_on_email_confirm()": "e50a62d61efd6f5d8bc1dfd74bdbe2ac | postgres | definer | v | {\"search_path=\\\"\\\"\"} | - | trigger",
  "function public.update_updated_at()": "eb89fa8f774be0d9671f03cd552e6860 | postgres | invoker | v | - | - | trigger",
  "function_attrs portfolio_guard.admit(smallint,uuid,text)": "plpgsql | f | f | u | p_level,p_id,p_mode | - | 0 | -",
  "function_attrs portfolio_guard.all_amounts(uuid)": "sql | f | f | u | p_id | - | 0 | -",
  "function_attrs portfolio_guard.close_operation()": "plpgsql | f | f | u | - | - | 0 | -",
  "function_attrs portfolio_guard.derive_weights(uuid)": "plpgsql | f | f | u | p_id,holding_id,weight | itt | 0 | -",
  "function_attrs portfolio_guard.enter()": "plpgsql | f | f | u | - | - | 0 | -",
  "function_attrs portfolio_guard.finite(numeric)": "sql | f | f | u | v | - | 0 | -",
  "function_attrs portfolio_guard.held(smallint,uuid)": "sql | f | f | u | p_level,p_id | - | 0 | -",
  "function_attrs portfolio_guard.history_eligible(uuid)": "sql | f | f | u | p_id | - | 0 | -",
  "function_attrs portfolio_guard.holding_gate()": "plpgsql | f | f | u | - | - | 0 | -",
  "function_attrs portfolio_guard.is_frozen(public.portfolio_stocks)": "sql | f | f | u | h | - | 0 | -",
  "function_attrs portfolio_guard.legacy_delete_guard()": "plpgsql | f | f | u | - | - | 0 | -",
  "function_attrs portfolio_guard.legacy_share_preserve()": "plpgsql | f | f | u | - | - | 0 | -",
  "function_attrs portfolio_guard.legacy_unresolved(public.portfolio_stocks)": "sql | f | f | u | h | - | 0 | -",
  "function_attrs portfolio_guard.lock_draft_portfolio(uuid)": "plpgsql | f | f | u | p_id | - | 0 | -",
  "function_attrs portfolio_guard.lock_holdings(uuid)": "plpgsql | f | f | u | p_id | - | 0 | -",
  "function_attrs portfolio_guard.lock_portfolio(uuid,text,uuid)": "plpgsql | f | f | u | p_id,p_mode,p_owner | - | 1 | NULL::uuid",
  "function_attrs portfolio_guard.lock_portfolios(uuid[],text,uuid)": "plpgsql | f | f | u | p_ids,p_mode,p_owner | - | 1 | NULL::uuid",
  "function_attrs portfolio_guard.lock_user(uuid,text)": "plpgsql | f | f | u | p_id,p_mode | - | 0 | -",
  "function_attrs portfolio_guard.locked_portfolio(uuid)": "plpgsql | f | f | u | p_id | - | 0 | -",
  "function_attrs portfolio_guard.open_operation(uuid,text,text,uuid)": "plpgsql | f | f | u | p_portfolio,p_operation,p_mode,p_target | - | 1 | NULL::uuid",
  "function_attrs portfolio_guard.portfolio_parent_guard()": "plpgsql | f | f | u | - | - | 0 | -",
  "function_attrs portfolio_guard.rank(text)": "sql | f | f | u | p_mode | - | 0 | -",
  "function_attrs portfolio_guard.record(smallint,uuid,text)": "sql | f | f | u | p_level,p_id,p_mode | - | 0 | -",
  "function_attrs portfolio_guard.removal_reweight(uuid)": "plpgsql | f | f | u | p_id | - | 0 | -",
  "function_attrs portfolio_guard.setting_ms(text)": "sql | f | f | u | p_name | - | 0 | -",
  "function_attrs public.complete_portfolio(uuid)": "plpgsql | f | f | u | p_portfolio_id | - | 0 | -",
  "function_attrs public.delete_own_account()": "plpgsql | f | f | u | - | - | 0 | -",
  "function_attrs public.delete_portfolios(uuid[])": "plpgsql | f | f | u | p_portfolio_ids | - | 0 | -",
  "function_attrs public.handle_new_user()": "plpgsql | f | f | u | - | - | 0 | -",
  "function_attrs public.has_pro_access(uuid)": "sql | f | f | u | uid | - | 0 | -",
  "function_attrs public.normalize_ticker()": "plpgsql | f | f | u | - | - | 0 | -",
  "function_attrs public.portfolio_history_job_holdings()": "sql | f | f | u | portfolio_id,ticker,shares | ttt | 0 | -",
  "function_attrs public.portfolio_history_job_portfolios()": "sql | f | f | u | id | t | 0 | -",
  "function_attrs public.publish_portfolio_history_snapshot(jsonb,jsonb)": "plpgsql | f | f | u | p_days,p_holdings | - | 0 | -",
  "function_attrs public.reject_without_pro()": "plpgsql | f | f | u | - | - | 0 | -",
  "function_attrs public.remove_portfolio_holding(uuid,uuid)": "plpgsql | f | f | u | p_portfolio_id,p_holding_id | - | 0 | -",
  "function_attrs public.start_trial_on_email_confirm()": "plpgsql | f | f | u | - | - | 0 | -",
  "function_attrs public.update_updated_at()": "plpgsql | f | f | u | - | - | 0 | -",
  "guard_columns portfolio_guard.held_locks": "xact_id xid8 t -; level smallint t -; obj_id uuid t -; mode text t -",
  "guard_columns portfolio_guard.operations": "xact_id xid8 t -; portfolio_id uuid t -; actor_id uuid t -; operation text t -; input_mode text t -; target_holding_id uuid f -; phase text t -; expected_weights jsonb t '{}'::jsonb",
  "guard_constraint portfolio_guard.held_locks.held_locks_check": "CHECK ((((level = 0) AND (mode = 'ref'::text)) OR ((level = 1) AND (mode = ANY (ARRAY['ref'::text, 'delete'::text]))) OR ((level = 2) AND (mode = ANY (ARRAY['ref'::text, 'share'::text, 'write'::text, 'delete'::text]))) OR ((level = 3) AND (mode = 'share'::text))))",
  "guard_constraint portfolio_guard.held_locks.held_locks_level_check": "CHECK ((level = ANY (ARRAY[0, 1, 2, 3])))",
  "guard_constraint portfolio_guard.held_locks.held_locks_mode_check": "CHECK ((mode = ANY (ARRAY['ref'::text, 'share'::text, 'write'::text, 'delete'::text])))",
  "guard_constraint portfolio_guard.held_locks.held_locks_pkey": "PRIMARY KEY (xact_id, level, obj_id)",
  "guard_constraint portfolio_guard.operations.operations_check": "CHECK (((operation <> ALL (ARRAY['remove'::text, 'update'::text])) OR (target_holding_id IS NOT NULL)))",
  "guard_constraint portfolio_guard.operations.operations_check1": "CHECK ((((operation = 'remove'::text) AND (phase = ANY (ARRAY['delete'::text, 'deleted'::text, 'reweight'::text]))) OR ((operation <> 'remove'::text) AND (phase = 'active'::text) AND (expected_weights = '{}'::jsonb))))",
  "guard_constraint portfolio_guard.operations.operations_expected_weights_check": "CHECK ((jsonb_typeof(expected_weights) = 'object'::text))",
  "guard_constraint portfolio_guard.operations.operations_input_mode_check": "CHECK ((input_mode = ANY (ARRAY['percent'::text, 'dollar'::text])))",
  "guard_constraint portfolio_guard.operations.operations_operation_check": "CHECK ((operation = ANY (ARRAY['add'::text, 'update'::text, 'remove'::text, 'freeze'::text, 'complete'::text, 'settings'::text])))",
  "guard_constraint portfolio_guard.operations.operations_phase_check": "CHECK ((phase = ANY (ARRAY['delete'::text, 'deleted'::text, 'reweight'::text, 'active'::text])))",
  "guard_constraint portfolio_guard.operations.operations_pkey": "PRIMARY KEY (xact_id)",
  "guard_index portfolio_guard.held_locks_pkey": "CREATE UNIQUE INDEX held_locks_pkey ON portfolio_guard.held_locks USING btree (xact_id, level, obj_id) valid=true",
  "guard_index portfolio_guard.operations_pkey": "CREATE UNIQUE INDEX operations_pkey ON portfolio_guard.operations USING btree (xact_id) valid=true",
  "guard_policies": "0",
  "index public.idx_portfolios_user": "CREATE INDEX idx_portfolios_user ON public.portfolios USING btree (user_id) valid=true",
  "index public.portfolio_analysis_snapshots_pkey": "CREATE UNIQUE INDEX portfolio_analysis_snapshots_pkey ON public.portfolio_analysis_snapshots USING btree (portfolio_id, snapshot_date, methodology_version) valid=true",
  "index public.portfolio_history_days_pkey": "CREATE UNIQUE INDEX portfolio_history_days_pkey ON public.portfolio_history_days USING btree (portfolio_id, snapshot_date) valid=true",
  "index public.portfolio_holding_history_pkey": "CREATE UNIQUE INDEX portfolio_holding_history_pkey ON public.portfolio_holding_history USING btree (portfolio_id, snapshot_date, ticker) valid=true",
  "index public.portfolio_stocks_pkey": "CREATE UNIQUE INDEX portfolio_stocks_pkey ON public.portfolio_stocks USING btree (id) valid=true",
  "index public.portfolio_stocks_portfolio_id_ticker_key": "CREATE UNIQUE INDEX portfolio_stocks_portfolio_id_ticker_key ON public.portfolio_stocks USING btree (portfolio_id, ticker) valid=true",
  "index public.portfolios_pkey": "CREATE UNIQUE INDEX portfolios_pkey ON public.portfolios USING btree (id) valid=true",
  "inheritance": "0",
  "omitted_public_rpcs": "0",
  "pg_write_all_data_members": "0",
  "pgcrypto": "extensions | t | t | t",
  "policies": "7ddb3a8b5b091a12b3f088bf27e3933e",
  "relation portfolio_guard.held_locks": "r | u | postgres | t | f | {postgres=arwdDxtm/postgres}",
  "relation portfolio_guard.operations": "r | u | postgres | t | f | {postgres=arwdDxtm/postgres}",
  "relation public.portfolio_analysis_snapshots": "r | p | postgres | t | f | {postgres=arwdDxtm/postgres,authenticated=r/postgres}",
  "relation public.portfolio_history_days": "r | p | postgres | t | f | {postgres=arwdDxtm/postgres,service_role=ar/postgres,authenticated=r/postgres}",
  "relation public.portfolio_holding_history": "r | p | postgres | t | f | {postgres=arwdDxtm/postgres,service_role=ar/postgres,authenticated=r/postgres}",
  "relation public.portfolio_stocks": "r | p | postgres | t | f | {postgres=arwdDxtm/postgres,anon=r/postgres,authenticated=arwd/postgres}",
  "relation public.portfolios": "r | p | postgres | t | f | {postgres=arwdDxtm/postgres,anon=r/postgres,authenticated=arwd/postgres}",
  "rewrite_rules": "0",
  "schema portfolio_guard": "postgres | {postgres=UC/postgres}",
  "subscriptions_policies": "0",
  "trigger auth.users.assetscore_start_trial": "CREATE TRIGGER assetscore_start_trial AFTER INSERT OR UPDATE OF email_confirmed_at ON auth.users FOR EACH ROW EXECUTE FUNCTION public.start_trial_on_email_confirm() [O]",
  "trigger auth.users.on_auth_user_created": "CREATE TRIGGER on_auth_user_created AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION public.handle_new_user() [O]",
  "trigger public.portfolio_stocks.normalize_portfolio_ticker": "CREATE TRIGGER normalize_portfolio_ticker BEFORE INSERT OR UPDATE OF ticker ON public.portfolio_stocks FOR EACH ROW EXECUTE FUNCTION public.normalize_ticker() [O]",
  "trigger public.portfolio_stocks.zz_portfolio_stocks_legacy_delete": "CREATE TRIGGER zz_portfolio_stocks_legacy_delete BEFORE DELETE ON public.portfolio_stocks FOR EACH ROW EXECUTE FUNCTION portfolio_guard.legacy_delete_guard() [A]",
  "trigger public.portfolio_stocks.zz_portfolio_stocks_legacy_preserve": "CREATE TRIGGER zz_portfolio_stocks_legacy_preserve BEFORE INSERT OR DELETE OR UPDATE ON public.portfolio_stocks FOR EACH ROW EXECUTE FUNCTION portfolio_guard.legacy_share_preserve() [A]",
  "trigger public.portfolio_stocks.zz_portfolio_stocks_legacy_truncate": "CREATE TRIGGER zz_portfolio_stocks_legacy_truncate BEFORE TRUNCATE ON public.portfolio_stocks FOR EACH STATEMENT EXECUTE FUNCTION portfolio_guard.legacy_delete_guard() [A]",
  "trigger public.portfolio_stocks.zzz_portfolio_stocks_gate": "CREATE TRIGGER zzz_portfolio_stocks_gate BEFORE INSERT OR DELETE OR UPDATE ON public.portfolio_stocks FOR EACH ROW EXECUTE FUNCTION portfolio_guard.holding_gate() [O]",
  "trigger public.portfolios.assetscore_portfolios_require_pro": "CREATE TRIGGER assetscore_portfolios_require_pro BEFORE INSERT OR UPDATE ON public.portfolios FOR EACH ROW EXECUTE FUNCTION public.reject_without_pro() [O]",
  "trigger public.portfolios.portfolios_updated_at": "CREATE TRIGGER portfolios_updated_at BEFORE UPDATE ON public.portfolios FOR EACH ROW EXECUTE FUNCTION public.update_updated_at() [O]",
  "trigger public.portfolios.zz_portfolios_parent_delete": "CREATE TRIGGER zz_portfolios_parent_delete BEFORE DELETE ON public.portfolios FOR EACH ROW EXECUTE FUNCTION portfolio_guard.portfolio_parent_guard() [A]",
  "trigger public.portfolios.zz_portfolios_parent_truncate": "CREATE TRIGGER zz_portfolios_parent_truncate BEFORE TRUNCATE ON public.portfolios FOR EACH STATEMENT EXECUTE FUNCTION portfolio_guard.portfolio_parent_guard() [A]"
}$expected$::jsonb;
  v_actual jsonb;
  v_diff text;
begin
  v_actual := (select pg_catalog.jsonb_object_agg(e.k, e.v) from (
    select 'function ' || p.oid::pg_catalog.regprocedure::text as k,
      pg_catalog.concat_ws(' | ', pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')),
        pg_catalog.pg_get_userbyid(p.proowner), case when p.prosecdef then 'definer' else 'invoker' end, p.provolatile,
        coalesce(p.proconfig::text, '-'), coalesce(p.proacl::text, '-'), pg_catalog.pg_get_function_result(p.oid)) as v
    from pg_catalog.pg_proc p
    where p.pronamespace = pg_catalog.to_regnamespace('portfolio_guard') or p.oid in (
      pg_catalog.to_regprocedure('public.create_portfolio(text,text,text)'),
      pg_catalog.to_regprocedure('public.update_portfolio_settings(uuid,jsonb)'),
      pg_catalog.to_regprocedure('public.add_portfolio_holding(uuid,text,text,numeric)'),
      pg_catalog.to_regprocedure('public.update_portfolio_holding(uuid,uuid,text,numeric)'),
      pg_catalog.to_regprocedure('public.remove_portfolio_holding(uuid,uuid)'),
      pg_catalog.to_regprocedure('public.freeze_portfolio_shares(uuid)'),
      pg_catalog.to_regprocedure('public.complete_portfolio(uuid)'),
      pg_catalog.to_regprocedure('public.reopen_portfolio(uuid)'),
      pg_catalog.to_regprocedure('public.delete_portfolios(uuid[])'),
      pg_catalog.to_regprocedure('public.delete_own_account()'),
      pg_catalog.to_regprocedure('public.portfolio_valuation_quotes(uuid)'),
      pg_catalog.to_regprocedure('public.portfolio_analysis_inputs(uuid)'),
      pg_catalog.to_regprocedure('public.record_on_demand_quote(text,date,numeric,text,text,timestamptz,text)'),
      pg_catalog.to_regprocedure('public.read_on_demand_quote(text)'),
      pg_catalog.to_regprocedure('public.record_portfolio_analysis_snapshot(uuid,timestamptz,text,text,jsonb)'),
      pg_catalog.to_regprocedure('public.portfolio_history_job_portfolios()'),
      pg_catalog.to_regprocedure('public.portfolio_history_job_holdings()'),
      pg_catalog.to_regprocedure('public.publish_portfolio_history_snapshot(jsonb,jsonb)'),
      pg_catalog.to_regprocedure('public.reject_without_pro()'),
      pg_catalog.to_regprocedure('public.has_pro_access(uuid)'),
      pg_catalog.to_regprocedure('public.normalize_ticker()'),
      pg_catalog.to_regprocedure('public.update_updated_at()'),
      pg_catalog.to_regprocedure('public.handle_new_user()'),
      pg_catalog.to_regprocedure('public.start_trial_on_email_confirm()'))
    union all
    select 'trigger ' || t.tgrelid::pg_catalog.regclass::text || '.' || t.tgname,
      pg_catalog.pg_get_triggerdef(t.oid) || ' [' || t.tgenabled::text || ']'
    from pg_catalog.pg_trigger t
    where not t.tgisinternal and (t.tgrelid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass,
        'public.portfolio_history_days'::pg_catalog.regclass, 'public.portfolio_holding_history'::pg_catalog.regclass,
        'public.portfolio_analysis_snapshots'::pg_catalog.regclass, 'auth.users'::pg_catalog.regclass)
      or t.tgrelid in (select c.oid from pg_catalog.pg_class c where c.relnamespace = pg_catalog.to_regnamespace('portfolio_guard')))
    union all
    select 'relation ' || c.oid::pg_catalog.regclass::text,
      pg_catalog.concat_ws(' | ', c.relkind, c.relpersistence, pg_catalog.pg_get_userbyid(c.relowner), c.relrowsecurity, c.relforcerowsecurity,
        coalesce(c.relacl::text, '-'))
    from pg_catalog.pg_class c
    where c.oid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass,
        'public.portfolio_history_days'::pg_catalog.regclass, 'public.portfolio_holding_history'::pg_catalog.regclass,
        'public.portfolio_analysis_snapshots'::pg_catalog.regclass) or (c.relnamespace = pg_catalog.to_regnamespace('portfolio_guard') and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S'))
    union all
    select 'column_acl ' || a.attrelid::pg_catalog.regclass::text || '.' || a.attname, a.attacl::text
    from pg_catalog.pg_attribute a join pg_catalog.pg_class c on c.oid = a.attrelid
    where a.attacl is not null and (c.oid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass,
        'public.portfolio_history_days'::pg_catalog.regclass, 'public.portfolio_holding_history'::pg_catalog.regclass,
        'public.portfolio_analysis_snapshots'::pg_catalog.regclass) or c.relnamespace = pg_catalog.to_regnamespace('portfolio_guard'))
    union all
    select 'guard_constraint ' || k.conrelid::pg_catalog.regclass::text || '.' || k.conname, pg_catalog.pg_get_constraintdef(k.oid)
    from pg_catalog.pg_constraint k
    where k.connamespace = pg_catalog.to_regnamespace('portfolio_guard')
       or (k.conrelid = 'public.portfolio_stocks'::pg_catalog.regclass and k.conname = 'portfolio_stocks_freeze_consistency')
    union all
    select 'index ' || i.indexrelid::pg_catalog.regclass::text, pg_catalog.pg_get_indexdef(i.indexrelid) || ' valid=' || i.indisvalid::text
    from pg_catalog.pg_index i
    where i.indrelid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass,
        'public.portfolio_history_days'::pg_catalog.regclass, 'public.portfolio_holding_history'::pg_catalog.regclass,
        'public.portfolio_analysis_snapshots'::pg_catalog.regclass)
    union all
    select 'schema portfolio_guard', pg_catalog.concat_ws(' | ', pg_catalog.pg_get_userbyid(n.nspowner), coalesce(n.nspacl::text, '-'))
    from pg_catalog.pg_namespace n where n.nspname = 'portfolio_guard'
    union all
    select 'added_columns', pg_catalog.string_agg(c.relname || '.' || a.attname || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod) || ' ' || a.attnotnull::text, ', ' order by c.relname collate "C", a.attname collate "C")
    from pg_catalog.pg_attribute a join pg_catalog.pg_class c on c.oid = a.attrelid
    where a.attrelid in ('public.portfolio_stocks'::pg_catalog.regclass, 'public.portfolio_analysis_snapshots'::pg_catalog.regclass)
      and not a.attisdropped and (a.attname like 'freeze\_%' or a.attname in ('analyzed_at', 'holdings_fingerprint'))
    union all select 'auth.uid body', (select pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) from pg_catalog.pg_proc p where p.oid = pg_catalog.to_regprocedure('auth.uid()'))
    union all select 'policies', (select pg_catalog.md5(pg_catalog.string_agg(pg_catalog.concat_ws('|', c.relname, p.polname, p.polcmd, p.polpermissive,
        (select pg_catalog.string_agg(case when pr = 0 then 'public' else pg_catalog.pg_get_userbyid(pr)::text end, ','
           order by case when pr = 0 then 'public' else pg_catalog.pg_get_userbyid(pr)::text end collate "C") from pg_catalog.unnest(p.polroles) pr),
        coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), ''), coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '')),
        E'\n' order by c.relname collate "C", p.polname collate "C"))
      from pg_catalog.pg_policy p join pg_catalog.pg_class c on c.oid = p.polrelid
      where p.polrelid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass,
        'public.portfolio_history_days'::pg_catalog.regclass, 'public.portfolio_holding_history'::pg_catalog.regclass,
        'public.portfolio_analysis_snapshots'::pg_catalog.regclass))
    union all select 'columns', (select pg_catalog.md5(pg_catalog.string_agg(pg_catalog.concat_ws('|', c.relname, a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull,
        coalesce(pg_catalog.pg_get_expr(d.adbin, d.adrelid), '')), E'\n' order by c.relname collate "C", a.attnum))
      from pg_catalog.pg_attribute a join pg_catalog.pg_class c on c.oid = a.attrelid
      left join pg_catalog.pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
      where a.attrelid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass,
        'public.portfolio_history_days'::pg_catalog.regclass, 'public.portfolio_holding_history'::pg_catalog.regclass,
        'public.portfolio_analysis_snapshots'::pg_catalog.regclass, 'public.latest_prices'::pg_catalog.regclass, 'public.normalized_price_bars'::pg_catalog.regclass)
        and a.attnum > 0 and not a.attisdropped
        and not (c.relname = 'portfolio_stocks' and a.attname like 'freeze\_%')
        and not (c.relname = 'portfolio_analysis_snapshots' and a.attname in ('analyzed_at', 'holdings_fingerprint')))
    union all select 'constraints', (select pg_catalog.md5(pg_catalog.string_agg(pg_catalog.concat_ws('|', c.relname, k.conname, pg_catalog.pg_get_constraintdef(k.oid), k.convalidated),
        E'\n' order by c.relname collate "C", k.conname collate "C"))
      from pg_catalog.pg_constraint k join pg_catalog.pg_class c on c.oid = k.conrelid
      where k.conrelid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass,
        'public.portfolio_history_days'::pg_catalog.regclass, 'public.portfolio_holding_history'::pg_catalog.regclass,
        'public.portfolio_analysis_snapshots'::pg_catalog.regclass)
        and k.conname <> 'portfolio_stocks_freeze_consistency' and k.contype <> 't')
    union all select 'fk_triggers_enabled', (select pg_catalog.count(*) from pg_catalog.pg_trigger t join pg_catalog.pg_constraint k on k.oid = t.tgconstraint
      where k.contype = 'f' and k.conrelid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass,
        'public.portfolio_history_days'::pg_catalog.regclass, 'public.portfolio_holding_history'::pg_catalog.regclass,
        'public.portfolio_analysis_snapshots'::pg_catalog.regclass) and t.tgisinternal and t.tgenabled = 'O')::text
    union all
    select 'auth_fk ' || k.conrelid::pg_catalog.regclass::text || '.' || k.conname,
      pg_catalog.concat_ws(' | ', k.confdeltype, k.convalidated,
        (select pg_catalog.string_agg(t.tgenabled::text, '' order by t.tgenabled) from pg_catalog.pg_trigger t where t.tgconstraint = k.oid and t.tgisinternal))
    from pg_catalog.pg_constraint k
    where k.contype = 'f' and k.confrelid = 'auth.users'::pg_catalog.regclass and k.connamespace = 'public'::pg_catalog.regnamespace
    union all
    select 'pg_write_all_data_members', (select pg_catalog.count(*)::text from pg_catalog.pg_auth_members m where m.roleid = 'pg_write_all_data'::pg_catalog.regrole)
    union all
    select 'pgcrypto', (select pg_catalog.concat_ws(' | ', n.nspname,
        pg_catalog.has_schema_privilege('postgres', n.oid, 'USAGE'),
        pg_catalog.has_function_privilege('postgres', pg_catalog.to_regprocedure('extensions.hmac(bytea,bytea,text)'), 'EXECUTE'),
        pg_catalog.has_function_privilege('postgres', pg_catalog.to_regprocedure('extensions.gen_random_bytes(integer)'), 'EXECUTE'))
      from pg_catalog.pg_extension x join pg_catalog.pg_namespace n on n.oid = x.extnamespace where x.extname = 'pgcrypto')
    union all
    select 'function_attrs ' || p.oid::pg_catalog.regprocedure::text,
      pg_catalog.concat_ws(' | ', l.lanname, p.proisstrict, p.proleakproof, p.proparallel,
        coalesce(pg_catalog.array_to_string(p.proargnames, ','), '-'), coalesce(pg_catalog.array_to_string(p.proargmodes, ''), '-'),
        p.pronargdefaults, coalesce(pg_catalog.pg_get_expr(p.proargdefaults, 0), '-'))
    from pg_catalog.pg_proc p join pg_catalog.pg_language l on l.oid = p.prolang
    where p.pronamespace = pg_catalog.to_regnamespace('portfolio_guard') or p.oid in (
      pg_catalog.to_regprocedure('public.create_portfolio(text,text,text)'),
      pg_catalog.to_regprocedure('public.update_portfolio_settings(uuid,jsonb)'),
      pg_catalog.to_regprocedure('public.add_portfolio_holding(uuid,text,text,numeric)'),
      pg_catalog.to_regprocedure('public.update_portfolio_holding(uuid,uuid,text,numeric)'),
      pg_catalog.to_regprocedure('public.remove_portfolio_holding(uuid,uuid)'),
      pg_catalog.to_regprocedure('public.freeze_portfolio_shares(uuid)'),
      pg_catalog.to_regprocedure('public.complete_portfolio(uuid)'),
      pg_catalog.to_regprocedure('public.reopen_portfolio(uuid)'),
      pg_catalog.to_regprocedure('public.delete_portfolios(uuid[])'),
      pg_catalog.to_regprocedure('public.delete_own_account()'),
      pg_catalog.to_regprocedure('public.portfolio_valuation_quotes(uuid)'),
      pg_catalog.to_regprocedure('public.portfolio_analysis_inputs(uuid)'),
      pg_catalog.to_regprocedure('public.record_on_demand_quote(text,date,numeric,text,text,timestamptz,text)'),
      pg_catalog.to_regprocedure('public.read_on_demand_quote(text)'),
      pg_catalog.to_regprocedure('public.record_portfolio_analysis_snapshot(uuid,timestamptz,text,text,jsonb)'),
      pg_catalog.to_regprocedure('public.portfolio_history_job_portfolios()'),
      pg_catalog.to_regprocedure('public.portfolio_history_job_holdings()'),
      pg_catalog.to_regprocedure('public.publish_portfolio_history_snapshot(jsonb,jsonb)'),
      pg_catalog.to_regprocedure('public.reject_without_pro()'),
      pg_catalog.to_regprocedure('public.has_pro_access(uuid)'),
      pg_catalog.to_regprocedure('public.normalize_ticker()'),
      pg_catalog.to_regprocedure('public.update_updated_at()'),
      pg_catalog.to_regprocedure('public.handle_new_user()'),
      pg_catalog.to_regprocedure('public.start_trial_on_email_confirm()'))
    union all
    select 'auth_fk_def ' || k.conrelid::pg_catalog.regclass::text || '.' || k.conname, pg_catalog.pg_get_constraintdef(k.oid)
    from pg_catalog.pg_constraint k
    where k.contype = 'f' and k.confrelid = 'auth.users'::pg_catalog.regclass and k.connamespace = 'public'::pg_catalog.regnamespace
    union all
    select 'added_column_defaults', coalesce((select pg_catalog.string_agg(c.relname || '.' || a.attname || '=' || coalesce(pg_catalog.pg_get_expr(d.adbin, d.adrelid), '?'), ', ' order by c.relname collate "C", a.attname collate "C")
      from pg_catalog.pg_attribute a join pg_catalog.pg_class c on c.oid = a.attrelid
      left join pg_catalog.pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
      where a.attrelid in ('public.portfolio_stocks'::pg_catalog.regclass, 'public.portfolio_analysis_snapshots'::pg_catalog.regclass)
        and not a.attisdropped and (a.attname like 'freeze\_%' or a.attname in ('analyzed_at', 'holdings_fingerprint'))
        and (a.atthasdef or d.adbin is not null or a.attidentity <> '' or a.attgenerated <> '')), 'none')
    union all
    select 'guard_columns ' || c.oid::pg_catalog.regclass::text,
      pg_catalog.string_agg(a.attname || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod) || ' ' || case when a.attnotnull then 't' else 'f' end || ' '
        || coalesce(pg_catalog.pg_get_expr(d.adbin, d.adrelid), '-'), '; ' order by a.attnum)
    from pg_catalog.pg_class c join pg_catalog.pg_attribute a on a.attrelid = c.oid
    left join pg_catalog.pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
    where c.relnamespace = pg_catalog.to_regnamespace('portfolio_guard') and c.relkind in ('r', 'p', 'v', 'm', 'f')
      and a.attnum > 0 and not a.attisdropped
    group by c.oid
    union all
    select 'guard_index ' || i.indexrelid::pg_catalog.regclass::text, pg_catalog.pg_get_indexdef(i.indexrelid) || ' valid=' || i.indisvalid::text
    from pg_catalog.pg_index i join pg_catalog.pg_class c on c.oid = i.indrelid
    where c.relnamespace = pg_catalog.to_regnamespace('portfolio_guard')
    union all
    select 'guard_policies', (select pg_catalog.count(*) from pg_catalog.pg_policy p join pg_catalog.pg_class c on c.oid = p.polrelid
      where c.relnamespace = pg_catalog.to_regnamespace('portfolio_guard'))::text
    union all
    select 'rewrite_rules', (select pg_catalog.count(*) from pg_catalog.pg_rewrite w join pg_catalog.pg_class c on c.oid = w.ev_class
      where c.oid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass,
        'public.portfolio_history_days'::pg_catalog.regclass, 'public.portfolio_holding_history'::pg_catalog.regclass,
        'public.portfolio_analysis_snapshots'::pg_catalog.regclass) or c.relnamespace = pg_catalog.to_regnamespace('portfolio_guard'))::text
    union all
    select 'inheritance', (select pg_catalog.count(*) from pg_catalog.pg_inherits h
      join pg_catalog.pg_class ch on ch.oid = h.inhrelid join pg_catalog.pg_class pa on pa.oid = h.inhparent
      where ch.oid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass,
        'public.portfolio_history_days'::pg_catalog.regclass, 'public.portfolio_holding_history'::pg_catalog.regclass,
        'public.portfolio_analysis_snapshots'::pg_catalog.regclass) or pa.oid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass,
        'public.portfolio_history_days'::pg_catalog.regclass, 'public.portfolio_holding_history'::pg_catalog.regclass,
        'public.portfolio_analysis_snapshots'::pg_catalog.regclass)
        or ch.relnamespace = pg_catalog.to_regnamespace('portfolio_guard') or pa.relnamespace = pg_catalog.to_regnamespace('portfolio_guard'))::text
    union all
    select 'subscriptions_policies', (select pg_catalog.count(*) from pg_catalog.pg_policy p where p.polrelid = 'public.subscriptions'::pg_catalog.regclass)::text
    union all
    select 'omitted_public_rpcs', (select pg_catalog.count(*) from pg_catalog.pg_proc p where p.pronamespace = 'public'::pg_catalog.regnamespace and p.proname in ('create_portfolio', 'update_portfolio_settings', 'add_portfolio_holding', 'update_portfolio_holding', 'freeze_portfolio_shares', 'reopen_portfolio', 'portfolio_valuation_quotes', 'portfolio_analysis_inputs', 'record_on_demand_quote', 'read_on_demand_quote', 'record_portfolio_analysis_snapshot'))::text
  ) e);
  if v_actual is null then
    raise exception 'portfolio_guard: catalog is empty' using errcode = '55000';
  end if;
  select pg_catalog.string_agg(k, ', ' order by k) into v_diff from (
    select pg_catalog.jsonb_object_keys(v_expected) k union select pg_catalog.jsonb_object_keys(v_actual)
  ) s where (v_expected -> k) is distinct from (v_actual -> k);
  if v_diff is not null then
    raise exception 'portfolio_guard: catalog does not match the Scope B pins: %', v_diff using errcode = '55000';
  end if;
end
$pins$;

insert into public.x528_migration_ledger (migration_id, notes)
values ('scope_b_deletion_only_v2', 'Scope B deletion-only verification candidate with portfolio-parent guards.');

notify pgrst, 'reload schema';

commit;
