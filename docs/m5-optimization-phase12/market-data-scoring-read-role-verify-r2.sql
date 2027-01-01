-- Read-only verification for the prepared market_data_scoring_read installation revision r2.
-- No writes. No credential values. LOGIN is expected to remain disabled until
-- a separately authorized owner-controlled credential step.
-- Default PUBLIC EXECUTE on trigger-returning functions is reported, not treated
-- as an installation grant. Explicit EXECUTE grants to market_data_scoring_read
-- remain fail-closed.

select jsonb_pretty(jsonb_build_object(
  'session', jsonb_build_object(
    'database_name', current_database(),
    'current_user', current_user,
    'server_version_num', current_setting('server_version_num')
  ),
  'role', (
    select jsonb_build_object(
      'exists', true,
      'rolcanlogin', r.rolcanlogin,
      'rolinherit', r.rolinherit,
      'rolsuper', r.rolsuper,
      'rolcreatedb', r.rolcreatedb,
      'rolcreaterole', r.rolcreaterole,
      'rolbypassrls', r.rolbypassrls,
      'rolreplication', r.rolreplication,
      'default_transaction_read_only', (
        select option_value
        from pg_catalog.pg_options_to_table(coalesce(r.rolconfig, array[]::text[])) as cfg(option_name, option_value)
        where option_name = 'default_transaction_read_only'
      ),
      'statement_timeout', (
        select option_value
        from pg_catalog.pg_options_to_table(coalesce(r.rolconfig, array[]::text[])) as cfg(option_name, option_value)
        where option_name = 'statement_timeout'
      )
    )
    from pg_catalog.pg_roles r
    where r.rolname = 'market_data_scoring_read'
  ),
  'memberships', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'role', granted.rolname,
      'member', member.rolname,
      'admin_option', am.admin_option
    ) order by granted.rolname, member.rolname), '[]'::jsonb)
    from pg_catalog.pg_auth_members am
    join pg_catalog.pg_roles granted on granted.oid = am.roleid
    join pg_catalog.pg_roles member on member.oid = am.member
    where granted.rolname = 'market_data_scoring_read'
       or member.rolname = 'market_data_scoring_read'
  ),
  'database_access', jsonb_build_object(
    'connect', has_database_privilege('market_data_scoring_read', 'postgres', 'CONNECT'),
    'create', has_database_privilege('market_data_scoring_read', 'postgres', 'CREATE'),
    'temp', has_database_privilege('market_data_scoring_read', 'postgres', 'TEMP')
  ),
  'schema_access', jsonb_build_object(
    'public_usage', has_schema_privilege('market_data_scoring_read', 'public', 'USAGE'),
    'public_create', has_schema_privilege('market_data_scoring_read', 'public', 'CREATE')
  ),
  'table_grants', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'table_schema', g.table_schema,
      'table_name', g.table_name,
      'privilege_type', g.privilege_type
    ) order by g.table_schema, g.table_name, g.privilege_type), '[]'::jsonb)
    from information_schema.role_table_grants g
    where g.grantee = 'market_data_scoring_read'
  ),
  'required_select', jsonb_build_object(
    'latest_prices', has_table_privilege('market_data_scoring_read', 'public.latest_prices', 'SELECT'),
    'normalized_price_bars', has_table_privilege('market_data_scoring_read', 'public.normalized_price_bars', 'SELECT'),
    'corporate_actions', has_table_privilege('market_data_scoring_read', 'public.corporate_actions', 'SELECT'),
    'normalization_decisions', has_table_privilege('market_data_scoring_read', 'public.normalization_decisions', 'SELECT')
  ),
  'forbidden_table_writes', jsonb_build_object(
    'latest_prices_insert', has_table_privilege('market_data_scoring_read', 'public.latest_prices', 'INSERT'),
    'normalized_price_bars_insert', has_table_privilege('market_data_scoring_read', 'public.normalized_price_bars', 'INSERT'),
    'corporate_actions_insert', has_table_privilege('market_data_scoring_read', 'public.corporate_actions', 'INSERT'),
    'normalization_decisions_insert', has_table_privilege('market_data_scoring_read', 'public.normalization_decisions', 'INSERT'),
    'latest_prices_update', has_table_privilege('market_data_scoring_read', 'public.latest_prices', 'UPDATE'),
    'normalized_price_bars_update', has_table_privilege('market_data_scoring_read', 'public.normalized_price_bars', 'UPDATE'),
    'corporate_actions_update', has_table_privilege('market_data_scoring_read', 'public.corporate_actions', 'UPDATE'),
    'normalization_decisions_update', has_table_privilege('market_data_scoring_read', 'public.normalization_decisions', 'UPDATE'),
    'latest_prices_delete', has_table_privilege('market_data_scoring_read', 'public.latest_prices', 'DELETE'),
    'normalized_price_bars_delete', has_table_privilege('market_data_scoring_read', 'public.normalized_price_bars', 'DELETE'),
    'corporate_actions_delete', has_table_privilege('market_data_scoring_read', 'public.corporate_actions', 'DELETE'),
    'normalization_decisions_delete', has_table_privilege('market_data_scoring_read', 'public.normalization_decisions', 'DELETE'),
    'latest_prices_truncate', has_table_privilege('market_data_scoring_read', 'public.latest_prices', 'TRUNCATE'),
    'normalized_price_bars_truncate', has_table_privilege('market_data_scoring_read', 'public.normalized_price_bars', 'TRUNCATE'),
    'corporate_actions_truncate', has_table_privilege('market_data_scoring_read', 'public.corporate_actions', 'TRUNCATE'),
    'normalization_decisions_truncate', has_table_privilege('market_data_scoring_read', 'public.normalization_decisions', 'TRUNCATE'),
    'latest_prices_trigger', has_table_privilege('market_data_scoring_read', 'public.latest_prices', 'TRIGGER'),
    'normalized_price_bars_trigger', has_table_privilege('market_data_scoring_read', 'public.normalized_price_bars', 'TRIGGER'),
    'corporate_actions_trigger', has_table_privilege('market_data_scoring_read', 'public.corporate_actions', 'TRIGGER'),
    'normalization_decisions_trigger', has_table_privilege('market_data_scoring_read', 'public.normalization_decisions', 'TRIGGER')
  ),
  'unrelated_select', jsonb_build_object(
    'raw_price_bars', case when pg_catalog.to_regclass('public.raw_price_bars') is null then null else has_table_privilege('market_data_scoring_read', 'public.raw_price_bars', 'SELECT') end,
    'sec_statement_facts', case when pg_catalog.to_regclass('public.sec_statement_facts') is null then null else has_table_privilege('market_data_scoring_read', 'public.sec_statement_facts', 'SELECT') end,
    'sec_companyfacts_raw', case when pg_catalog.to_regclass('public.sec_companyfacts_raw') is null then null else has_table_privilege('market_data_scoring_read', 'public.sec_companyfacts_raw', 'SELECT') end,
    'sec_canonical_derived_metrics', case when pg_catalog.to_regclass('public.sec_canonical_derived_metrics') is null then null else has_table_privilege('market_data_scoring_read', 'public.sec_canonical_derived_metrics', 'SELECT') end,
    'sec_canonical_snapshot_integrity', case when pg_catalog.to_regclass('public.sec_canonical_snapshot_integrity') is null then null else has_table_privilege('market_data_scoring_read', 'public.sec_canonical_snapshot_integrity', 'SELECT') end,
    'ingestion_runs', case when pg_catalog.to_regclass('public.ingestion_runs') is null then null else has_table_privilege('market_data_scoring_read', 'public.ingestion_runs', 'SELECT') end
  ),
  'canonical_scoring_read_market_select', case
    when pg_catalog.to_regrole('canonical_scoring_read') is null then null
    else jsonb_build_object(
      'latest_prices', has_table_privilege('canonical_scoring_read', 'public.latest_prices', 'SELECT'),
      'normalized_price_bars', has_table_privilege('canonical_scoring_read', 'public.normalized_price_bars', 'SELECT'),
      'corporate_actions', has_table_privilege('canonical_scoring_read', 'public.corporate_actions', 'SELECT'),
      'normalization_decisions', has_table_privilege('canonical_scoring_read', 'public.normalization_decisions', 'SELECT')
    )
  end,
  'tables', (
    select jsonb_agg(jsonb_build_object(
      'table_name', c.relname,
      'rls_enabled', c.relrowsecurity,
      'rls_forced', c.relforcerowsecurity,
      'owner', pg_catalog.pg_get_userbyid(c.relowner),
      'policy_count', (
        select count(*)::integer
        from pg_catalog.pg_policy p
        where p.polrelid = c.oid
      )
    ) order by c.relname)
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname in (
        'latest_prices',
        'normalized_price_bars',
        'corporate_actions',
        'normalization_decisions'
      )
  ),
  'policies', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'table_name', c.relname,
      'policy_name', p.polname,
      'command', p.polcmd,
      'permissive', p.polpermissive,
      'roles', (
        select coalesce(jsonb_agg(r.rolname order by r.rolname), '[]'::jsonb)
        from pg_catalog.pg_roles r
        where r.oid = any (p.polroles)
      ),
      'using', pg_catalog.pg_get_expr(p.polqual, p.polrelid),
      'with_check', pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid)
    ) order by c.relname, p.polname), '[]'::jsonb)
    from pg_catalog.pg_policy p
    join pg_catalog.pg_class c on c.oid = p.polrelid
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname in (
        'latest_prices',
        'normalized_price_bars',
        'corporate_actions',
        'normalization_decisions'
      )
      and p.polname like 'market_data_scoring_read_%'
  ),
  'trigger_functions', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'name', p.proname,
      'owner', pg_catalog.pg_get_userbyid(p.proowner),
      'security_definer', p.prosecdef,
      'return_type', p.prorettype::regtype::text,
      'acl', p.proacl,
      'public_execute', has_function_privilege('public', p.oid, 'EXECUTE'),
      'role_has_function_privilege_execute', has_function_privilege('market_data_scoring_read', p.oid, 'EXECUTE'),
      'explicit_role_execute', exists (
        select 1
        from pg_catalog.aclexplode(
          coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))
        ) as acl
        join pg_catalog.pg_roles granted on granted.oid = acl.grantee
        where granted.rolname = 'market_data_scoring_read'
          and acl.privilege_type = 'EXECUTE'
      )
    ) order by p.proname), '[]'::jsonb)
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'keep_validated_latest_price',
        'keep_newer_normalized_price'
      )
  ),
  'explicit_function_grants', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'schema', n.nspname,
      'name', p.proname,
      'privilege_type', acl.privilege_type
    ) order by n.nspname, p.proname, acl.privilege_type), '[]'::jsonb)
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    cross join lateral pg_catalog.aclexplode(
      coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))
    ) as acl
    join pg_catalog.pg_roles granted on granted.oid = acl.grantee
    where granted.rolname = 'market_data_scoring_read'
  )
)) as verification;
