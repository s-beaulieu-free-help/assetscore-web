-- Scope B production-only verification v3.
-- Separately versioned. Frozen verifier v2 SHA-256
-- 2a49865d152b687c4c8ec0bb2ad90355089e736f7279d7eb33e3dd3c4031a15a is unchanged.
-- Pins holding triggers and the new portfolio-parent ENABLE ALWAYS triggers,
-- including pg_get_triggerdef, enablement, table ownership, function body,
-- security-definer setting, search_path, and privileges.
-- zzz_portfolio_stocks_gate remains ordinary (tgenabled = O).
-- One read-only statement. passed = false is a verification failure.
-- SQL cannot independently verify project ref egmjrygfanjnsfldzmsy.
-- Operator hostname preflight remains mandatory.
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
    'production_markers_present', coalesce((
      select pg_catalog.to_regrole('sec_facts_readonly') is not null
        and pg_catalog.to_regrole('sec_ticker_ingest') is not null
        and pg_catalog.to_regclass('public.sec_statement_facts') is not null
        and pg_catalog.to_regclass('public.score_snapshots') is not null
        and pg_catalog.to_regclass('public.on_demand_cache_state') is not null
    ), false),
    'b1_rehearsal_absent', coalesce((
      select pg_catalog.to_regnamespace('b1_rehearsal') is null
        and pg_catalog.to_regprocedure('b1_rehearsal.assert_identity()') is null
    ), false),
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
    'holdings_require_pro_absent', coalesce((
      select not exists (
        select 1 from pg_catalog.pg_trigger t
        where t.tgrelid = 'public.portfolio_stocks'::pg_catalog.regclass
          and not t.tgisinternal
          and t.tgname = 'assetscore_holdings_require_pro'
      )
    ), false),
    'freeze_columns_present', coalesce((
      select pg_catalog.string_agg(a.attname || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod) || ' ' || case when a.attnotnull then 't' else 'f' end, ', ' order by a.attname collate "C")
      from pg_catalog.pg_attribute a
      where a.attrelid = 'public.portfolio_stocks'::pg_catalog.regclass
        and a.attnum > 0 and not a.attisdropped
        and a.attname in ('freeze_price', 'freeze_price_date', 'freeze_source', 'freeze_currency', 'freeze_exchange')
    ) = 'freeze_currency text f, freeze_exchange text f, freeze_price numeric f, freeze_price_date date f, freeze_source text f', false),
    'scope_b_triggers', coalesce((
      select pg_catalog.bool_and(ok) from (
        select exists (
          select 1
          from pg_catalog.pg_trigger t
          join pg_catalog.pg_class c on c.oid = t.tgrelid
          join pg_catalog.pg_proc p on p.oid = t.tgfoid
          where t.tgrelid = 'public.portfolio_stocks'::pg_catalog.regclass
            and not t.tgisinternal
            and t.tgname = v.tgname
            and t.tgenabled = v.enabled
            and pg_catalog.pg_get_userbyid(c.relowner) = 'postgres'
            and p.oid = pg_catalog.to_regprocedure(v.fn)
            and pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
            and pg_catalog.pg_get_triggerdef(t.oid) = v.def
        ) as ok
        from (values
          ('zz_portfolio_stocks_legacy_delete', 'A', 'portfolio_guard.legacy_delete_guard()',
           'CREATE TRIGGER zz_portfolio_stocks_legacy_delete BEFORE DELETE ON public.portfolio_stocks FOR EACH ROW EXECUTE FUNCTION portfolio_guard.legacy_delete_guard()'),
          ('zz_portfolio_stocks_legacy_truncate', 'A', 'portfolio_guard.legacy_delete_guard()',
           'CREATE TRIGGER zz_portfolio_stocks_legacy_truncate BEFORE TRUNCATE ON public.portfolio_stocks FOR EACH STATEMENT EXECUTE FUNCTION portfolio_guard.legacy_delete_guard()'),
          ('zz_portfolio_stocks_legacy_preserve', 'A', 'portfolio_guard.legacy_share_preserve()',
           'CREATE TRIGGER zz_portfolio_stocks_legacy_preserve BEFORE INSERT OR DELETE OR UPDATE ON public.portfolio_stocks FOR EACH ROW EXECUTE FUNCTION portfolio_guard.legacy_share_preserve()'),
          ('zzz_portfolio_stocks_gate', 'O', 'portfolio_guard.holding_gate()',
           'CREATE TRIGGER zzz_portfolio_stocks_gate BEFORE INSERT OR DELETE OR UPDATE ON public.portfolio_stocks FOR EACH ROW EXECUTE FUNCTION portfolio_guard.holding_gate()')
        ) v(tgname, enabled, fn, def)
      ) s
    ), false),
    'portfolio_parent_triggers', coalesce((
      select pg_catalog.bool_and(ok) from (
        select exists (
          select 1
          from pg_catalog.pg_trigger t
          join pg_catalog.pg_class c on c.oid = t.tgrelid
          join pg_catalog.pg_proc p on p.oid = t.tgfoid
          where t.tgrelid = 'public.portfolios'::pg_catalog.regclass
            and not t.tgisinternal
            and t.tgname = v.tgname
            and t.tgenabled = v.enabled
            and pg_catalog.pg_get_userbyid(c.relowner) = 'postgres'
            and p.oid = pg_catalog.to_regprocedure(v.fn)
            and pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
            and p.prosecdef
            and p.proconfig = array['search_path=""']
            and pg_catalog.pg_get_triggerdef(t.oid) = v.def
        ) as ok
        from (values
          ('zz_portfolios_parent_delete', 'A', 'portfolio_guard.portfolio_parent_guard()',
           'CREATE TRIGGER zz_portfolios_parent_delete BEFORE DELETE ON public.portfolios FOR EACH ROW EXECUTE FUNCTION portfolio_guard.portfolio_parent_guard()'),
          ('zz_portfolios_parent_truncate', 'A', 'portfolio_guard.portfolio_parent_guard()',
           'CREATE TRIGGER zz_portfolios_parent_truncate BEFORE TRUNCATE ON public.portfolios FOR EACH STATEMENT EXECUTE FUNCTION portfolio_guard.portfolio_parent_guard()')
        ) v(tgname, enabled, fn, def)
      ) s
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
            and p.proacl::text = case when v.sig like 'public.%' then '{postgres=X/postgres,authenticated=X/postgres}' else '{postgres=X/postgres}' end
        ) as ok
        from (values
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
        ) v(sig, body, definer)
      ) s
    ), false),
    'deletion_rpc_execute', coalesce((
      select pg_catalog.bool_and(
        pg_catalog.has_function_privilege('authenticated', pg_catalog.to_regprocedure(v.sig), 'EXECUTE')
        and not pg_catalog.has_function_privilege('anon', pg_catalog.to_regprocedure(v.sig), 'EXECUTE')
        and not pg_catalog.has_function_privilege('service_role', pg_catalog.to_regprocedure(v.sig), 'EXECUTE')
      )
      from (values
        ('public.delete_own_account()'),
        ('public.delete_portfolios(uuid[])'),
        ('public.remove_portfolio_holding(uuid,uuid)')
      ) v(sig)
    ), false),
    'guard_not_executable_by_api', coalesce((
      select not exists (
        select 1 from pg_catalog.pg_proc p
        where p.pronamespace = pg_catalog.to_regnamespace('portfolio_guard')
          and (
            pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')
            or pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE')
            or pg_catalog.has_function_privilege('service_role', p.oid, 'EXECUTE')
          )
      )
      and not pg_catalog.has_schema_privilege('anon', 'portfolio_guard', 'USAGE')
      and not pg_catalog.has_schema_privilege('authenticated', 'portfolio_guard', 'USAGE')
      and not pg_catalog.has_schema_privilege('service_role', 'portfolio_guard', 'USAGE')
    ), false),
    'guard_rls', coalesce((
      select not exists (
        select 1 from pg_catalog.pg_class c
        where c.relnamespace = pg_catalog.to_regnamespace('portfolio_guard')
          and c.relkind = 'r'
          and (not c.relrowsecurity or c.relforcerowsecurity)
      )
      and not exists (
        select 1 from pg_catalog.pg_policy p
        join pg_catalog.pg_class c on c.oid = p.polrelid
        where c.relnamespace = pg_catalog.to_regnamespace('portfolio_guard')
      )
    ), false),
    'auth_uid_body_baseline', coalesce((
      select pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) = 'db2b6d31e36d695ba320257775be8b8a'
      from pg_catalog.pg_proc p
      where p.oid = pg_catalog.to_regprocedure('auth.uid()')
    ), false),
    'pg_write_all_data_empty', coalesce((
      select pg_catalog.to_regrole('pg_write_all_data') is not null
        and not exists (
          select 1 from pg_catalog.pg_auth_members m
          where m.roleid = 'pg_write_all_data'::pg_catalog.regrole
        )
    ), false),
    'portfolios_require_pro_present', coalesce((
      select exists (
        select 1 from pg_catalog.pg_trigger t
        where t.tgrelid = 'public.portfolios'::pg_catalog.regclass
          and not t.tgisinternal
          and t.tgname = 'assetscore_portfolios_require_pro'
      )
    ), false),
    'fk_triggers_remain_ordinary', coalesce((
      select not exists (
        select 1
        from pg_catalog.pg_trigger t
        join pg_catalog.pg_constraint k on k.oid = t.tgconstraint
        where k.contype = 'f'
          and k.conrelid in ('public.portfolios'::pg_catalog.regclass, 'public.portfolio_stocks'::pg_catalog.regclass,
            'public.portfolio_history_days'::pg_catalog.regclass, 'public.portfolio_holding_history'::pg_catalog.regclass,
            'public.portfolio_analysis_snapshots'::pg_catalog.regclass)
          and t.tgisinternal and t.tgenabled is distinct from 'O'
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
    'auth_users_scope_b_trigger_absent', coalesce((
      select not exists (
        select 1 from pg_catalog.pg_trigger t
        where t.tgrelid = 'auth.users'::pg_catalog.regclass
          and not t.tgisinternal
          and t.tgname like 'zz_%'
      )
    ), false)
  ) as items
)
select pg_catalog.jsonb_build_object(
  'verifier', 'scope_b_production_verify_v3',
  'supersedes', 'scope_b_production_verify_v2.sql',
  'supersedes_sha256', '2a49865d152b687c4c8ec0bb2ad90355089e736f7279d7eb33e3dd3c4031a15a',
  'required_project_ref', 'egmjrygfanjnsfldzmsy',
  'project_ref_verified_by_sql', false,
  'project_ref_verification', 'SQL cannot independently expose the Supabase project reference. Exact hostname confirmation is a mandatory operator preflight.',
  'passed', coalesce((select bool_and(value::boolean) from checks, pg_catalog.jsonb_each_text(checks.items)), false),
  'checks', (select items from checks),
  'session', (select pg_catalog.to_jsonb(session) from session),
  'checked_at', pg_catalog.clock_timestamp(),
  'limitations', pg_catalog.jsonb_build_array(
    'SQL does not verify Supabase project ref egmjrygfanjnsfldzmsy',
    'Auth, PostgREST, and dashboard deletion behavior are not observed',
    'Fixture catalog hashes are not applied to production',
    'After restore, re-run this verifier and confirm ENABLE ALWAYS parent and holding guards',
    'Replica-mode auth.users deletion, superuser bypass, and platform maintenance that disables customer guards remain unprotected'
  )
) as scope_b_production_verify_v3;

rollback;
