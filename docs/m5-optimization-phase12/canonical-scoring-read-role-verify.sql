-- Read-only verification for the prepared canonical_scoring_read installation.
-- No writes. No credential values. LOGIN is expected to remain disabled until
-- a separately authorized owner-controlled credential step.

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
      'rolreplication', r.rolreplication
    )
    from pg_catalog.pg_roles r
    where r.rolname = 'canonical_scoring_read'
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
    where granted.rolname = 'canonical_scoring_read'
       or member.rolname = 'canonical_scoring_read'
  ),
  'database_access', jsonb_build_object(
    'connect', has_database_privilege('canonical_scoring_read', 'postgres', 'CONNECT'),
    'create', has_database_privilege('canonical_scoring_read', 'postgres', 'CREATE'),
    'temp', has_database_privilege('canonical_scoring_read', 'postgres', 'TEMP')
  ),
  'schema_access', jsonb_build_object(
    'public_usage', has_schema_privilege('canonical_scoring_read', 'public', 'USAGE'),
    'public_create', has_schema_privilege('canonical_scoring_read', 'public', 'CREATE')
  ),
  'table_grants', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'table_schema', g.table_schema,
      'table_name', g.table_name,
      'privilege_type', g.privilege_type
    ) order by g.table_schema, g.table_name, g.privilege_type), '[]'::jsonb)
    from information_schema.role_table_grants g
    where g.grantee = 'canonical_scoring_read'
  ),
  'required_select', jsonb_build_object(
    'sec_companyfacts_raw', has_table_privilege('canonical_scoring_read', 'public.sec_companyfacts_raw', 'SELECT'),
    'sec_canonical_derived_metrics', has_table_privilege('canonical_scoring_read', 'public.sec_canonical_derived_metrics', 'SELECT'),
    'sec_canonical_snapshot_integrity', has_table_privilege('canonical_scoring_read', 'public.sec_canonical_snapshot_integrity', 'SELECT')
  ),
  'forbidden_table_writes', jsonb_build_object(
    'companyfacts_insert', has_table_privilege('canonical_scoring_read', 'public.sec_companyfacts_raw', 'INSERT'),
    'derived_insert', has_table_privilege('canonical_scoring_read', 'public.sec_canonical_derived_metrics', 'INSERT'),
    'snapshot_insert', has_table_privilege('canonical_scoring_read', 'public.sec_canonical_snapshot_integrity', 'INSERT'),
    'companyfacts_update', has_table_privilege('canonical_scoring_read', 'public.sec_companyfacts_raw', 'UPDATE'),
    'derived_update', has_table_privilege('canonical_scoring_read', 'public.sec_canonical_derived_metrics', 'UPDATE'),
    'snapshot_update', has_table_privilege('canonical_scoring_read', 'public.sec_canonical_snapshot_integrity', 'UPDATE'),
    'companyfacts_delete', has_table_privilege('canonical_scoring_read', 'public.sec_companyfacts_raw', 'DELETE'),
    'derived_delete', has_table_privilege('canonical_scoring_read', 'public.sec_canonical_derived_metrics', 'DELETE'),
    'snapshot_delete', has_table_privilege('canonical_scoring_read', 'public.sec_canonical_snapshot_integrity', 'DELETE')
  ),
  'unrelated_select', jsonb_build_object(
    'sec_companyfacts_observations', has_table_privilege('canonical_scoring_read', 'public.sec_companyfacts_observations', 'SELECT'),
    'sec_filing_evidence_raw_documents', has_table_privilege('canonical_scoring_read', 'public.sec_filing_evidence_raw_documents', 'SELECT'),
    'sec_filing_evidence_documents', has_table_privilege('canonical_scoring_read', 'public.sec_filing_evidence_documents', 'SELECT'),
    'sec_filing_evidence_observations', has_table_privilege('canonical_scoring_read', 'public.sec_filing_evidence_observations', 'SELECT')
  ),
  'writer_execute', jsonb_build_object(
    'insert_sec_companyfacts_evidence', has_function_privilege('canonical_scoring_read', 'public.insert_sec_companyfacts_evidence(jsonb,jsonb)', 'EXECUTE'),
    'insert_sec_filing_evidence', has_function_privilege('canonical_scoring_read', 'public.insert_sec_filing_evidence(jsonb,jsonb)', 'EXECUTE'),
    'insert_sec_canonical_derived_metrics', has_function_privilege('canonical_scoring_read', 'public.insert_sec_canonical_derived_metrics(jsonb)', 'EXECUTE'),
    'insert_sec_canonical_snapshot_integrity', has_function_privilege('canonical_scoring_read', 'public.insert_sec_canonical_snapshot_integrity(jsonb)', 'EXECUTE')
  ),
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
        'sec_companyfacts_raw',
        'sec_canonical_derived_metrics',
        'sec_canonical_snapshot_integrity'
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
        'sec_companyfacts_raw',
        'sec_canonical_derived_metrics',
        'sec_canonical_snapshot_integrity'
      )
  ),
  'phase11_writer_execute', jsonb_build_object(
    'sec_ticker_ingest_companyfacts', has_function_privilege('sec_ticker_ingest', 'public.insert_sec_companyfacts_evidence(jsonb,jsonb)', 'EXECUTE'),
    'sec_ticker_ingest_filing', has_function_privilege('sec_ticker_ingest', 'public.insert_sec_filing_evidence(jsonb,jsonb)', 'EXECUTE'),
    'sec_ticker_ingest_derived', has_function_privilege('sec_ticker_ingest', 'public.insert_sec_canonical_derived_metrics(jsonb)', 'EXECUTE'),
    'sec_ticker_ingest_snapshot', has_function_privilege('sec_ticker_ingest', 'public.insert_sec_canonical_snapshot_integrity(jsonb)', 'EXECUTE'),
    'anon_companyfacts', has_function_privilege('anon', 'public.insert_sec_companyfacts_evidence(jsonb,jsonb)', 'EXECUTE'),
    'authenticated_companyfacts', has_function_privilege('authenticated', 'public.insert_sec_companyfacts_evidence(jsonb,jsonb)', 'EXECUTE'),
    'service_role_companyfacts', has_function_privilege('service_role', 'public.insert_sec_companyfacts_evidence(jsonb,jsonb)', 'EXECUTE')
  ),
  'existing_table_select', jsonb_build_object(
    'service_role_companyfacts', has_table_privilege('service_role', 'public.sec_companyfacts_raw', 'SELECT'),
    'service_role_derived', has_table_privilege('service_role', 'public.sec_canonical_derived_metrics', 'SELECT'),
    'service_role_snapshot', has_table_privilege('service_role', 'public.sec_canonical_snapshot_integrity', 'SELECT'),
    'anon_companyfacts', has_table_privilege('anon', 'public.sec_companyfacts_raw', 'SELECT'),
    'authenticated_companyfacts', has_table_privilege('authenticated', 'public.sec_companyfacts_raw', 'SELECT'),
    'sec_ticker_ingest_companyfacts', has_table_privilege('sec_ticker_ingest', 'public.sec_companyfacts_raw', 'SELECT'),
    'sec_facts_readonly_companyfacts', case
      when pg_catalog.to_regrole('sec_facts_readonly') is null then null
      else has_table_privilege('sec_facts_readonly', 'public.sec_companyfacts_raw', 'SELECT')
    end
  ),
  'scope_b', jsonb_build_object(
    'portfolio_guard_present', pg_catalog.to_regnamespace('portfolio_guard') is not null,
    'sec_facts_readonly_present', pg_catalog.to_regrole('sec_facts_readonly') is not null,
    'holding_triggers', (
      select coalesce(jsonb_agg(t.tgname order by t.tgname), '[]'::jsonb)
      from pg_catalog.pg_trigger t
      join pg_catalog.pg_class c on c.oid = t.tgrelid
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relname = 'portfolio_stocks'
        and not t.tgisinternal
        and t.tgname in (
          'zz_portfolio_stocks_legacy_delete',
          'zz_portfolio_stocks_legacy_truncate',
          'zz_portfolio_stocks_legacy_preserve',
          'zzz_portfolio_stocks_gate'
        )
    ),
    'portfolio_triggers', (
      select coalesce(jsonb_agg(t.tgname order by t.tgname), '[]'::jsonb)
      from pg_catalog.pg_trigger t
      join pg_catalog.pg_class c on c.oid = t.tgrelid
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relname = 'portfolios'
        and not t.tgisinternal
        and t.tgname in (
          'zz_portfolios_parent_delete',
          'zz_portfolios_parent_truncate'
        )
    )
  )
)) as verification;
