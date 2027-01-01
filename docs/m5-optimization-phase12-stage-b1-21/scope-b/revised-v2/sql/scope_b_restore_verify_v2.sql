-- Scope B restore verification for scope_b_deletion_only_v2.
-- Read-only. After any restore, dump reload, or replica-mode maintenance:
-- 1. Confirm session_replication_role is origin.
-- 2. Confirm ENABLE ALWAYS holding and portfolio-parent guards.
-- 3. Confirm foreign-key triggers remain ordinary.
-- 4. Run orphan detection.
-- This file does not install, roll back, or change catalog objects.
-- Not authorized for production execution by this file.

begin isolation level repeatable read read only;
set local statement_timeout = '15s';
set local search_path = '';

select pg_catalog.jsonb_build_object(
  'restore_verifier', 'scope_b_restore_verify_v2',
  'replication_origin', pg_catalog.current_setting('session_replication_role') = 'origin',
  'parent_delete_always', exists (
    select 1 from pg_catalog.pg_trigger t
    where t.tgrelid = 'public.portfolios'::pg_catalog.regclass
      and not t.tgisinternal
      and t.tgname = 'zz_portfolios_parent_delete'
      and t.tgenabled = 'A'
      and pg_catalog.pg_get_triggerdef(t.oid) = 'CREATE TRIGGER zz_portfolios_parent_delete BEFORE DELETE ON public.portfolios FOR EACH ROW EXECUTE FUNCTION portfolio_guard.portfolio_parent_guard()'
  ),
  'parent_truncate_always', exists (
    select 1 from pg_catalog.pg_trigger t
    where t.tgrelid = 'public.portfolios'::pg_catalog.regclass
      and not t.tgisinternal
      and t.tgname = 'zz_portfolios_parent_truncate'
      and t.tgenabled = 'A'
      and pg_catalog.pg_get_triggerdef(t.oid) = 'CREATE TRIGGER zz_portfolios_parent_truncate BEFORE TRUNCATE ON public.portfolios FOR EACH STATEMENT EXECUTE FUNCTION portfolio_guard.portfolio_parent_guard()'
  ),
  'holding_delete_always', exists (
    select 1 from pg_catalog.pg_trigger t
    where t.tgrelid = 'public.portfolio_stocks'::pg_catalog.regclass
      and not t.tgisinternal
      and t.tgname = 'zz_portfolio_stocks_legacy_delete'
      and t.tgenabled = 'A'
  ),
  'holding_truncate_always', exists (
    select 1 from pg_catalog.pg_trigger t
    where t.tgrelid = 'public.portfolio_stocks'::pg_catalog.regclass
      and not t.tgisinternal
      and t.tgname = 'zz_portfolio_stocks_legacy_truncate'
      and t.tgenabled = 'A'
  ),
  'holding_preserve_always', exists (
    select 1 from pg_catalog.pg_trigger t
    where t.tgrelid = 'public.portfolio_stocks'::pg_catalog.regclass
      and not t.tgisinternal
      and t.tgname = 'zz_portfolio_stocks_legacy_preserve'
      and t.tgenabled = 'A'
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
  )
) as scope_b_restore_verify_v2;

rollback;
