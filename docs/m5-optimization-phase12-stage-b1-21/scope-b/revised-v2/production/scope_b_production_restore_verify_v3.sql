-- Scope B production restore verification v3.
-- Separately versioned. production/scope_b_production_restore_verify_v2.sql
-- SHA-256 e7f6fb056235d251f608f97449dba4cd2217944c88d92f8f755fb1ef6a39917f
-- is unchanged.
-- Read-only. Run after restore, dump reload, or replica-mode maintenance.
-- Confirms the production ledger identity written by
-- scope_b_production_install_v2.sql: scope_b_production_deletion_v2.
-- Checks every required holding and portfolio-parent trigger individually,
-- pins the associated guard functions, requires ordinary foreign-key triggers,
-- and fails if any holding or portfolio is orphaned.
-- One read-only statement. passed = false is a verification failure.
-- Does not install, roll back, or change production.
-- SQL cannot independently verify project ref egmjrygfanjnsfldzmsy.
-- Not authorized for production execution by this file.

begin isolation level repeatable read read only;
set local statement_timeout = '15s';
set local lock_timeout = '2s';
set local search_path = '';

with cfg as materialized (
  select pg_catalog.set_config('search_path', '', true) as sp
), session as materialized (
  select
    current_user as current_user,
    session_user as session_user,
    pg_catalog.current_database() as database,
    pg_catalog.current_setting('server_version_num') as server_version_num,
    pg_catalog.current_setting('session_replication_role') as session_replication_role,
    pg_catalog.current_setting('transaction_read_only') as transaction_read_only
  from cfg
), checks as materialized (
  select pg_catalog.jsonb_build_object(
    'role_postgres', coalesce((select current_user = 'postgres' and session_user = 'postgres' from session), false),
    'database_postgres', coalesce((select database = 'postgres' from session), false),
    'replication_origin', coalesce((select session_replication_role = 'origin' from session), false),
    'postgresql_17', coalesce((select server_version_num::int >= 170000 and server_version_num::int < 180000 from session), false),
    'transaction_read_only', coalesce((select transaction_read_only = 'on' from session), false),
    'ledger_present', coalesce(pg_catalog.to_regclass('public.x528_migration_ledger') is not null, false),
    'production_ledger_recorded', coalesce((
      select exists (
        select 1 from public.x528_migration_ledger
        where migration_id = 'scope_b_production_deletion_v2'
      )
    ), false),
    'foreign_ledger_absent', coalesce((
      select not exists (
        select 1 from public.x528_migration_ledger
        where migration_id in (
          'scope_b_deletion_only_v1',
          'scope_b_deletion_only_v2',
          'scope_b_production_deletion_v1',
          '20261228100000_portfolio_guard_expand',
          '20261228110000_portfolio_guard_contract'
        )
      )
    ), false),
    'portfolio_guard_present', coalesce(pg_catalog.to_regnamespace('portfolio_guard') is not null, false),
    'holding_legacy_delete', coalesce((
      select exists (
        select 1
        from pg_catalog.pg_trigger t
        join pg_catalog.pg_class c on c.oid = t.tgrelid
        join pg_catalog.pg_proc p on p.oid = t.tgfoid
        where t.tgrelid = 'public.portfolio_stocks'::pg_catalog.regclass
          and not t.tgisinternal
          and t.tgname = 'zz_portfolio_stocks_legacy_delete'
          and t.tgenabled = 'A'
          and pg_catalog.pg_get_userbyid(c.relowner) = 'postgres'
          and p.oid = pg_catalog.to_regprocedure('portfolio_guard.legacy_delete_guard()')
          and pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
          and pg_catalog.pg_get_triggerdef(t.oid) = 'CREATE TRIGGER zz_portfolio_stocks_legacy_delete BEFORE DELETE ON public.portfolio_stocks FOR EACH ROW EXECUTE FUNCTION portfolio_guard.legacy_delete_guard()'
      )
    ), false),
    'holding_legacy_truncate', coalesce((
      select exists (
        select 1
        from pg_catalog.pg_trigger t
        join pg_catalog.pg_class c on c.oid = t.tgrelid
        join pg_catalog.pg_proc p on p.oid = t.tgfoid
        where t.tgrelid = 'public.portfolio_stocks'::pg_catalog.regclass
          and not t.tgisinternal
          and t.tgname = 'zz_portfolio_stocks_legacy_truncate'
          and t.tgenabled = 'A'
          and pg_catalog.pg_get_userbyid(c.relowner) = 'postgres'
          and p.oid = pg_catalog.to_regprocedure('portfolio_guard.legacy_delete_guard()')
          and pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
          and pg_catalog.pg_get_triggerdef(t.oid) = 'CREATE TRIGGER zz_portfolio_stocks_legacy_truncate BEFORE TRUNCATE ON public.portfolio_stocks FOR EACH STATEMENT EXECUTE FUNCTION portfolio_guard.legacy_delete_guard()'
      )
    ), false),
    'holding_legacy_preserve', coalesce((
      select exists (
        select 1
        from pg_catalog.pg_trigger t
        join pg_catalog.pg_class c on c.oid = t.tgrelid
        join pg_catalog.pg_proc p on p.oid = t.tgfoid
        where t.tgrelid = 'public.portfolio_stocks'::pg_catalog.regclass
          and not t.tgisinternal
          and t.tgname = 'zz_portfolio_stocks_legacy_preserve'
          and t.tgenabled = 'A'
          and pg_catalog.pg_get_userbyid(c.relowner) = 'postgres'
          and p.oid = pg_catalog.to_regprocedure('portfolio_guard.legacy_share_preserve()')
          and pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
          and pg_catalog.pg_get_triggerdef(t.oid) = 'CREATE TRIGGER zz_portfolio_stocks_legacy_preserve BEFORE INSERT OR DELETE OR UPDATE ON public.portfolio_stocks FOR EACH ROW EXECUTE FUNCTION portfolio_guard.legacy_share_preserve()'
      )
    ), false),
    'holding_gate', coalesce((
      select exists (
        select 1
        from pg_catalog.pg_trigger t
        join pg_catalog.pg_class c on c.oid = t.tgrelid
        join pg_catalog.pg_proc p on p.oid = t.tgfoid
        where t.tgrelid = 'public.portfolio_stocks'::pg_catalog.regclass
          and not t.tgisinternal
          and t.tgname = 'zzz_portfolio_stocks_gate'
          and t.tgenabled = 'O'
          and pg_catalog.pg_get_userbyid(c.relowner) = 'postgres'
          and p.oid = pg_catalog.to_regprocedure('portfolio_guard.holding_gate()')
          and pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
          and pg_catalog.pg_get_triggerdef(t.oid) = 'CREATE TRIGGER zzz_portfolio_stocks_gate BEFORE INSERT OR DELETE OR UPDATE ON public.portfolio_stocks FOR EACH ROW EXECUTE FUNCTION portfolio_guard.holding_gate()'
      )
    ), false),
    'parent_delete', coalesce((
      select exists (
        select 1
        from pg_catalog.pg_trigger t
        join pg_catalog.pg_class c on c.oid = t.tgrelid
        join pg_catalog.pg_proc p on p.oid = t.tgfoid
        where t.tgrelid = 'public.portfolios'::pg_catalog.regclass
          and not t.tgisinternal
          and t.tgname = 'zz_portfolios_parent_delete'
          and t.tgenabled = 'A'
          and pg_catalog.pg_get_userbyid(c.relowner) = 'postgres'
          and p.oid = pg_catalog.to_regprocedure('portfolio_guard.portfolio_parent_guard()')
          and pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
          and p.prosecdef
          and p.proconfig = array['search_path=""']
          and pg_catalog.pg_get_triggerdef(t.oid) = 'CREATE TRIGGER zz_portfolios_parent_delete BEFORE DELETE ON public.portfolios FOR EACH ROW EXECUTE FUNCTION portfolio_guard.portfolio_parent_guard()'
      )
    ), false),
    'parent_truncate', coalesce((
      select exists (
        select 1
        from pg_catalog.pg_trigger t
        join pg_catalog.pg_class c on c.oid = t.tgrelid
        join pg_catalog.pg_proc p on p.oid = t.tgfoid
        where t.tgrelid = 'public.portfolios'::pg_catalog.regclass
          and not t.tgisinternal
          and t.tgname = 'zz_portfolios_parent_truncate'
          and t.tgenabled = 'A'
          and pg_catalog.pg_get_userbyid(c.relowner) = 'postgres'
          and p.oid = pg_catalog.to_regprocedure('portfolio_guard.portfolio_parent_guard()')
          and pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
          and p.prosecdef
          and p.proconfig = array['search_path=""']
          and pg_catalog.pg_get_triggerdef(t.oid) = 'CREATE TRIGGER zz_portfolios_parent_truncate BEFORE TRUNCATE ON public.portfolios FOR EACH STATEMENT EXECUTE FUNCTION portfolio_guard.portfolio_parent_guard()'
      )
    ), false),
    'unexpected_scope_b_triggers_absent', coalesce((
      select not exists (
        select 1
        from pg_catalog.pg_trigger t
        where t.tgrelid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass)
          and not t.tgisinternal
          and (t.tgname like 'zz_%' or t.tgname like 'zzz_%')
          and t.tgname not in (
            'zz_portfolio_stocks_legacy_delete',
            'zz_portfolio_stocks_legacy_truncate',
            'zz_portfolio_stocks_legacy_preserve',
            'zzz_portfolio_stocks_gate',
            'zz_portfolios_parent_delete',
            'zz_portfolios_parent_truncate'
          )
      )
    ), false),
    'guard_functions_pinned', coalesce((
      select pg_catalog.bool_and(ok) from (
        select exists (
          select 1 from pg_catalog.pg_proc p
          where p.oid = pg_catalog.to_regprocedure(v.sig)
            and pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
            and p.prosecdef = v.definer
            and p.proconfig = array['search_path=""']
            and pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) = v.body
            and p.proacl::text = '{postgres=X/postgres}'
        ) as ok
        from (values
          ('portfolio_guard.legacy_delete_guard()', '778861523473d29be54d3a7f22ca8175', true),
          ('portfolio_guard.legacy_share_preserve()', 'b39f255644f11f94168ac32b11f57633', true),
          ('portfolio_guard.holding_gate()', 'aafe2a4626c9d819f003035c156d1596', true),
          ('portfolio_guard.legacy_unresolved(public.portfolio_stocks)', 'f56d535175829f4e9b1a315ec4adef4f', false),
          ('portfolio_guard.portfolio_parent_guard()', 'b825a5f61ff79f05bc7551c851f71048', true)
        ) v(sig, body, definer)
      ) s
    ), false),
    'fk_triggers_ordinary', coalesce((
      select not exists (
        select 1
        from pg_catalog.pg_trigger t
        join pg_catalog.pg_constraint k on k.oid = t.tgconstraint
        where k.contype = 'f'
          and k.conrelid in (
            'public.portfolios'::pg_catalog.regclass,
            'public.portfolio_stocks'::pg_catalog.regclass,
            'public.portfolio_history_days'::pg_catalog.regclass,
            'public.portfolio_holding_history'::pg_catalog.regclass,
            'public.portfolio_analysis_snapshots'::pg_catalog.regclass
          )
          and t.tgisinternal
          and t.tgenabled is distinct from 'O'
      )
      and exists (
        select 1 from pg_catalog.pg_constraint k
        where k.conname = 'portfolios_user_id_fkey'
          and k.conrelid = 'public.portfolios'::pg_catalog.regclass
      )
      and exists (
        select 1 from pg_catalog.pg_constraint k
        where k.conname = 'portfolio_stocks_portfolio_id_fkey'
          and k.conrelid = 'public.portfolio_stocks'::pg_catalog.regclass
      )
    ), false),
    'no_orphaned_holdings', coalesce((
      select pg_catalog.count(*) = 0 from public.portfolio_stocks s
      where not exists (select 1 from public.portfolios p where p.id = s.portfolio_id)
    ), false),
    'no_orphaned_portfolios', coalesce((
      select pg_catalog.count(*) = 0 from public.portfolios p
      where not exists (select 1 from auth.users u where u.id = p.user_id)
    ), false)
  ) as items
)
select pg_catalog.jsonb_build_object(
  'restore_verifier', 'scope_b_production_restore_verify_v3',
  'supersedes', 'scope_b_production_restore_verify_v2.sql',
  'supersedes_sha256', 'e7f6fb056235d251f608f97449dba4cd2217944c88d92f8f755fb1ef6a39917f',
  'required_project_ref', 'egmjrygfanjnsfldzmsy',
  'project_ref_verified_by_sql', false,
  'ledger_identity', 'scope_b_production_deletion_v2',
  'passed', coalesce((select bool_and(value::boolean) from checks, pg_catalog.jsonb_each_text(checks.items)), false),
  'checks', (select items from checks),
  'orphaned_holdings', (
    select pg_catalog.count(*) from public.portfolio_stocks s
    where not exists (select 1 from public.portfolios p where p.id = s.portfolio_id)
  ),
  'orphaned_portfolios', (
    select pg_catalog.count(*) from public.portfolios p
    where not exists (select 1 from auth.users u where u.id = p.user_id)
  ),
  'session', (select pg_catalog.to_jsonb(session) from session),
  'checked_at', pg_catalog.clock_timestamp(),
  'limitations', pg_catalog.jsonb_build_array(
    'SQL does not verify Supabase project ref egmjrygfanjnsfldzmsy',
    'Replica-mode auth.users deletion can skip cascades and is not blocked by the portfolio-parent guard',
    'supabase_admin can disable or replace customer-owned guards',
    'postgres can disable or replace guards it owns',
    'Platform maintenance that disables, drops, or fails to restore ENABLE ALWAYS customer guards remains unprotected',
    'Restore must leave session_replication_role = origin and ENABLE ALWAYS trigger modes intact'
  )
) as scope_b_production_restore_verify_v3;

rollback;
