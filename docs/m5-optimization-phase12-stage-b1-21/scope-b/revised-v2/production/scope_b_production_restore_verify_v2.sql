-- Scope B production restore verification v2.
-- Read-only. Run after restore, dump reload, or replica-mode maintenance.
-- Confirms ENABLE ALWAYS guards survived restore and that orphans are counted.
-- Does not install, roll back, or change production.
-- SQL cannot independently verify project ref egmjrygfanjnsfldzmsy.
-- Not authorized for production execution by this file.

begin isolation level repeatable read read only;
set local statement_timeout = '15s';
set local lock_timeout = '2s';
set local search_path = '';

select pg_catalog.jsonb_build_object(
  'restore_verifier', 'scope_b_production_restore_verify_v2',
  'required_project_ref', 'egmjrygfanjnsfldzmsy',
  'project_ref_verified_by_sql', false,
  'role_postgres', current_user = 'postgres' and session_user = 'postgres',
  'replication_origin', pg_catalog.current_setting('session_replication_role') = 'origin',
  'transaction_read_only', pg_catalog.current_setting('transaction_read_only') = 'on',
  'ledger_v2', exists (
    select 1 from public.x528_migration_ledger
    where migration_id = 'scope_b_production_deletion_v2'
  ),
  'parent_delete_always', exists (
    select 1 from pg_catalog.pg_trigger t
    join pg_catalog.pg_class c on c.oid = t.tgrelid
    join pg_catalog.pg_proc p on p.oid = t.tgfoid
    where t.tgrelid = 'public.portfolios'::pg_catalog.regclass
      and not t.tgisinternal
      and t.tgname = 'zz_portfolios_parent_delete'
      and t.tgenabled = 'A'
      and pg_catalog.pg_get_userbyid(c.relowner) = 'postgres'
      and p.oid = pg_catalog.to_regprocedure('portfolio_guard.portfolio_parent_guard()')
      and p.prosecdef
      and p.proconfig = array['search_path=""']
      and pg_catalog.pg_get_triggerdef(t.oid) = 'CREATE TRIGGER zz_portfolios_parent_delete BEFORE DELETE ON public.portfolios FOR EACH ROW EXECUTE FUNCTION portfolio_guard.portfolio_parent_guard()'
  ),
  'parent_truncate_always', exists (
    select 1 from pg_catalog.pg_trigger t
    join pg_catalog.pg_class c on c.oid = t.tgrelid
    join pg_catalog.pg_proc p on p.oid = t.tgfoid
    where t.tgrelid = 'public.portfolios'::pg_catalog.regclass
      and not t.tgisinternal
      and t.tgname = 'zz_portfolios_parent_truncate'
      and t.tgenabled = 'A'
      and pg_catalog.pg_get_userbyid(c.relowner) = 'postgres'
      and p.oid = pg_catalog.to_regprocedure('portfolio_guard.portfolio_parent_guard()')
      and pg_catalog.pg_get_triggerdef(t.oid) = 'CREATE TRIGGER zz_portfolios_parent_truncate BEFORE TRUNCATE ON public.portfolios FOR EACH STATEMENT EXECUTE FUNCTION portfolio_guard.portfolio_parent_guard()'
  ),
  'holding_always', (
    select pg_catalog.bool_and(t.tgenabled = 'A')
    from pg_catalog.pg_trigger t
    where t.tgrelid = 'public.portfolio_stocks'::pg_catalog.regclass
      and not t.tgisinternal
      and t.tgname in (
        'zz_portfolio_stocks_legacy_delete',
        'zz_portfolio_stocks_legacy_truncate',
        'zz_portfolio_stocks_legacy_preserve'
      )
  ),
  'fk_triggers_ordinary', not exists (
    select 1
    from pg_catalog.pg_trigger t
    join pg_catalog.pg_constraint k on k.oid = t.tgconstraint
    where k.contype = 'f'
      and k.conrelid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass)
      and t.tgisinternal
      and t.tgenabled is distinct from 'O'
  ),
  'orphaned_holdings', (
    select pg_catalog.count(*) from public.portfolio_stocks s
    where not exists (select 1 from public.portfolios p where p.id = s.portfolio_id)
  ),
  'orphaned_portfolios', (
    select pg_catalog.count(*) from public.portfolios p
    where not exists (select 1 from auth.users u where u.id = p.user_id)
  ),
  'limitations', pg_catalog.jsonb_build_array(
    'Replica-mode auth.users deletion can skip cascades and is not blocked by the portfolio-parent guard',
    'supabase_admin can disable or replace customer-owned guards',
    'postgres can disable or replace guards it owns',
    'Restore must leave session_replication_role = origin and ENABLE ALWAYS trigger modes intact'
  )
) as scope_b_production_restore_verify_v2;

rollback;
