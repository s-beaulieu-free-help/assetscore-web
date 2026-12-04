-- Read-only hosted catalog audit for Architecture C, version 2.
-- The hosted database has not been audited. Do not apply a migration from these results.
--
-- How to run this script
-- Run one statement at a time in the Supabase SQL Editor.
-- Copy every result grid, including an empty grid.
-- Label every grid with its section number.
-- A permission error means UNKNOWN. It is not proof that row-level security is on or off.
-- Section 4 is the exact row count. It is required before reconciliation.
-- If query_to_xml is rejected, copy the exact error. Do not read a missing count as zero.
-- Section 20 may also be skipped when query_to_xml is rejected. Copy that error too.
-- There are 26 statements. Partial results are not enough to reconcile or migrate.
--
-- Every statement is a SELECT. None of them insert, update, delete, or change schema or grants.
-- A missing table returns an absent or missing row. It does not make the statement fail.
-- query_to_xml is used only in sections 4 and 20, and only around a fixed SELECT.
-- No function or scheduled job is executed.
-- Expected columns, indexes, constraints, triggers, identity columns, and grants come from
-- supabase/migrations/20261203180000_sec_fact_versions.sql.
-- Static inspection cannot see dynamic SQL inside a function, application code, or the runtime
-- result of a policy. Those limits are repeated on the sections they affect.

-- Section 1. Database identity.
select
  version() as postgres_version,
  current_database() as database_name,
  current_user as current_user_name,
  session_user as session_user_name,
  current_schema() as current_schema_name,
  current_setting('server_version', true) as server_version,
  current_setting('cluster_name', true) as cluster_name,
  inet_server_addr() as server_address,
  inet_server_port() as server_port;

-- Section 2. Schemas and owners. Skips the internal catalogs.
select
  n.nspname as schema_name,
  pg_get_userbyid(n.nspowner) as owner_name,
  n.nspacl::text as schema_acl
from pg_namespace n
where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
  and n.nspname not like 'pg_temp%'
  and n.nspname not like 'pg_toast_temp%'
order by n.nspname;

-- Section 3. Target tables: presence, owner, storage, and the statistics estimate.
-- reltuples is an estimate. A value of -1 means the estimate is unknown, not that the table is empty.
-- Section 4 is the exact count.
select
  wanted.name as table_name,
  (c.oid is not null) as present,
  case when c.oid is null then null else pg_get_userbyid(c.relowner) end as owner_name,
  case when c.oid is null then null else c.relrowsecurity end as rls_enabled,
  case when c.oid is null then null else c.relforcerowsecurity end as rls_forced,
  case when c.oid is null then null else c.reltuples::bigint end as estimated_rows,
  case
    when c.oid is null then null
    when c.reltuples < 0 then 'unknown'
    else 'estimate'
  end as estimate_status,
  case when c.oid is null then null else pg_relation_size(c.oid) end as heap_bytes,
  case when c.oid is null then null else pg_indexes_size(c.oid) end as index_bytes,
  case when c.oid is null then null else pg_total_relation_size(c.oid) end as total_bytes,
  case when c.oid is null then null else c.relacl is null end as acl_is_default
from (
  values
    ('sec_statement_facts'),
    ('sec_fact_observations'),
    ('sec_fact_decisions'),
    ('sec_fact_selections'),
    ('sec_fact_conflicts')
) as wanted(name)
left join pg_class c
  on c.relname = wanted.name
 and c.relnamespace = 'public'::regnamespace
 and c.relkind in ('r', 'p')
order by wanted.name;

-- Section 4. Exact row counts.
-- The embedded statement is select count(*) and nothing else.
-- query_to_xml with tableforest false wraps that row in <table>, so the path is /table/row/exact_rows/text().
-- present false and exact_rows null means the table is absent. present true and exact_rows 0 means the table exists and is empty.
-- Null is not zero. If this statement is rejected, report the error and do not invent a count.
-- The count runs as the current role from section 1. A superuser, a table owner, or a role with bypassrls sees the physical row count when row-level security is not forced.
-- A role that is subject to row-level security can receive a smaller count. That smaller count is not the physical count.
select
  wanted.name as table_name,
  (c.oid is not null) as present,
  case
    when c.oid is null then null
    else (
      xpath(
        '/table/row/exact_rows/text()',
        query_to_xml(format('select count(*)::bigint as exact_rows from %s', c.oid::regclass), false, false, '')
      )
    )[1]::text::bigint
  end as exact_rows
from (
  values
    ('sec_statement_facts'),
    ('sec_fact_observations'),
    ('sec_fact_decisions'),
    ('sec_fact_selections'),
    ('sec_fact_conflicts')
) as wanted(name)
left join pg_class c
  on c.relname = wanted.name
 and c.relnamespace = 'public'::regnamespace
 and c.relkind in ('r', 'p')
order by wanted.name;

-- Section 5. Other relations whose names look like SEC, fact, statement, or score data.
select
  n.nspname as schema_name,
  c.relname as relation_name,
  c.relkind as relation_kind,
  pg_get_userbyid(c.relowner) as owner_name
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname not in ('pg_catalog', 'information_schema')
  and n.nspname not like 'pg_%'
  and c.relkind in ('r', 'p', 'v', 'm', 'f')
  and c.relname ~* 'sec|fact|statement|score'
order by n.nspname, c.relname;

-- Section 6. Columns, including tables that are absent.
-- is_identity and identity_generation are listed here. Section 25 classifies them.
select
  wanted.name as table_name,
  (c.oid is not null) as table_present,
  cols.column_name,
  cols.ordinal_position,
  cols.data_type,
  cols.udt_name,
  cols.is_nullable,
  cols.column_default,
  cols.is_identity,
  cols.identity_generation,
  cols.is_generated,
  cols.generation_expression
from (
  values
    ('sec_statement_facts'),
    ('sec_fact_observations'),
    ('sec_fact_decisions'),
    ('sec_fact_selections'),
    ('sec_fact_conflicts')
) as wanted(name)
left join pg_class c
  on c.relname = wanted.name
 and c.relnamespace = 'public'::regnamespace
 and c.relkind in ('r', 'p')
left join information_schema.columns cols
  on cols.table_schema = 'public'
 and cols.table_name = wanted.name
 and c.oid is not null
order by wanted.name, cols.ordinal_position nulls first;

-- Section 7. Constraints as stored. Section 23 compares them with the migration.
select
  wanted.name as table_name,
  (c.oid is not null) as table_present,
  con.conname as constraint_name,
  con.contype as constraint_type,
  pg_get_constraintdef(con.oid, true) as definition,
  con.convalidated as is_validated
from (
  values
    ('sec_statement_facts'),
    ('sec_fact_observations'),
    ('sec_fact_decisions'),
    ('sec_fact_selections'),
    ('sec_fact_conflicts')
) as wanted(name)
left join pg_class c
  on c.relname = wanted.name
 and c.relnamespace = 'public'::regnamespace
 and c.relkind in ('r', 'p')
left join pg_constraint con on con.conrelid = c.oid
order by wanted.name, con.contype, con.conname;

-- Section 8. Indexes, including validity and whether the build finished.
-- Section 22 compares definitions. A matching name in this grid is not that comparison.
select
  wanted.name as table_name,
  (c.oid is not null) as table_present,
  idx_class.relname as index_name,
  pg_get_indexdef(idx.indexrelid) as index_definition,
  idx.indisunique as is_unique,
  idx.indisprimary as is_primary,
  idx.indisvalid as is_valid,
  idx.indisready as is_ready,
  idx.indpred is not null as is_partial,
  idx.indexprs is not null as is_expression
from (
  values
    ('sec_statement_facts'),
    ('sec_fact_observations'),
    ('sec_fact_decisions'),
    ('sec_fact_selections'),
    ('sec_fact_conflicts')
) as wanted(name)
left join pg_class c
  on c.relname = wanted.name
 and c.relnamespace = 'public'::regnamespace
 and c.relkind in ('r', 'p')
left join pg_index idx on idx.indrelid = c.oid
left join pg_class idx_class on idx_class.oid = idx.indexrelid
order by wanted.name, idx_class.relname;

-- Section 9. Triggers and their function bodies. Internal constraint triggers are omitted.
-- This does not execute the functions. Section 24 classifies timing and the function identity.
-- tgenabled O means enabled for origin sessions. D means disabled. R means replica only. A means always.
select
  wanted.name as table_name,
  (c.oid is not null) as table_present,
  tg.tgname as trigger_name,
  tg.tgenabled as enabled_code,
  pg_get_triggerdef(tg.oid, true) as trigger_definition,
  n.nspname as function_schema,
  p.proname as function_name,
  pg_get_functiondef(p.oid) as function_definition
from (
  values
    ('sec_statement_facts'),
    ('sec_fact_observations'),
    ('sec_fact_decisions'),
    ('sec_fact_selections'),
    ('sec_fact_conflicts')
) as wanted(name)
left join pg_class c
  on c.relname = wanted.name
 and c.relnamespace = 'public'::regnamespace
 and c.relkind in ('r', 'p')
left join pg_trigger tg on tg.tgrelid = c.oid and not tg.tgisinternal
left join pg_proc p on p.oid = tg.tgfoid
left join pg_namespace n on n.oid = p.pronamespace
order by wanted.name, tg.tgname;

-- Section 10. Functions whose source text names one of the five tables.
-- prosrc covers ordinary function bodies. prosqlbody covers SQL-standard bodies whose prosrc is empty.
-- This does not execute those functions. A name built only at runtime is not visible here.
select
  n.nspname as schema_name,
  p.proname as function_name,
  p.prokind as function_kind,
  pg_get_function_identity_arguments(p.oid) as identity_arguments,
  l.lanname as language_name
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
join pg_language l on l.oid = p.prolang
where n.nspname not in ('pg_catalog', 'information_schema')
  and (
    coalesce(p.prosrc, '')
    || ' '
    || coalesce(p.prosqlbody::text, '')
  ) ~* 'sec_fact_observations|sec_fact_decisions|sec_fact_selections|sec_fact_conflicts|sec_statement_facts'
order by n.nspname, p.proname;

-- Section 11. Row-level security flags.
-- A false value means row-level security is off. It is not a grant.
-- A permission error on this section means UNKNOWN, not that row-level security is enabled.
select
  wanted.name as table_name,
  (c.oid is not null) as table_present,
  c.relrowsecurity as rls_enabled,
  c.relforcerowsecurity as rls_forced,
  (
    select count(*)
    from pg_policy pol
    where pol.polrelid = c.oid
  ) as policy_count
from (
  values
    ('sec_statement_facts'),
    ('sec_fact_observations'),
    ('sec_fact_decisions'),
    ('sec_fact_selections'),
    ('sec_fact_conflicts')
) as wanted(name)
left join pg_class c
  on c.relname = wanted.name
 and c.relnamespace = 'public'::regnamespace
 and c.relkind in ('r', 'p')
order by wanted.name;

-- Section 12. Policies, including USING and WITH CHECK. An empty grid means no policy was stored.
select
  c.relname as table_name,
  pol.polname as policy_name,
  pol.polcmd as command_code,
  pol.polpermissive as is_permissive,
  case
    when pol.polroles = '{0}' then array['public']::text[]
    else array(select roles.rolname from pg_roles roles where roles.oid = any(pol.polroles))
  end as applies_to_roles,
  pg_get_expr(pol.polqual, pol.polrelid) as using_expression,
  pg_get_expr(pol.polwithcheck, pol.polrelid) as with_check_expression
from pg_policy pol
join pg_class c on c.oid = pol.polrelid
where c.relnamespace = 'public'::regnamespace
  and c.relname in (
    'sec_statement_facts',
    'sec_fact_observations',
    'sec_fact_decisions',
    'sec_fact_selections',
    'sec_fact_conflicts'
  )
order by c.relname, pol.polname;

-- Section 13. Stored ACL entries. This is not the effective privilege.
-- acl_is_null means no ACL was stored. The owner then has the default privileges, which this grid does not list.
-- Section 14 is the effective privilege. Section 26 classifies write access.
select
  wanted.name as table_name,
  (c.oid is not null) as table_present,
  c.relacl is null as acl_is_null,
  case when acl.grantee = 0 then 'public' else pg_get_userbyid(acl.grantee) end as grantee_name,
  acl.privilege_type,
  acl.is_grantable
from (
  values
    ('sec_statement_facts'),
    ('sec_fact_observations'),
    ('sec_fact_decisions'),
    ('sec_fact_selections'),
    ('sec_fact_conflicts')
) as wanted(name)
left join pg_class c
  on c.relname = wanted.name
 and c.relnamespace = 'public'::regnamespace
 and c.relkind in ('r', 'p')
left join lateral aclexplode(c.relacl) as acl on true
order by wanted.name, grantee_name, acl.privilege_type;

-- Section 14. Effective privileges for the known roles.
-- has_table_privilege includes ownership, superuser rights, and inherited grants.
-- A missing role or table stays null. A null result is not a denial.
select
  roles.rolname as role_name,
  (role_row.oid is not null) as role_exists,
  role_row.rolsuper as is_superuser,
  role_row.rolbypassrls as bypasses_rls,
  wanted.name as table_name,
  (c.oid is not null) as table_present,
  privs.privilege_name,
  case
    when role_row.oid is null or c.oid is null then null
    else has_table_privilege(role_row.oid, c.oid, privs.privilege_name)
  end as is_allowed
from (values ('anon'), ('authenticated'), ('service_role'), ('postgres')) as roles(rolname)
left join pg_roles role_row on role_row.rolname = roles.rolname
cross join (
  values
    ('sec_statement_facts'),
    ('sec_fact_observations'),
    ('sec_fact_decisions'),
    ('sec_fact_selections'),
    ('sec_fact_conflicts')
) as wanted(name)
left join pg_class c
  on c.relname = wanted.name
 and c.relnamespace = 'public'::regnamespace
 and c.relkind in ('r', 'p')
cross join (
  values
    ('SELECT'),
    ('INSERT'),
    ('UPDATE'),
    ('DELETE'),
    ('TRUNCATE'),
    ('REFERENCES'),
    ('TRIGGER')
) as privs(privilege_name)
order by wanted.name, roles.rolname, privs.privilege_name;

-- Section 15. Schema USAGE and CREATE on public.
select
  roles.rolname as role_name,
  (role_row.oid is not null) as role_exists,
  privs.privilege_name as schema_privilege,
  case
    when role_row.oid is null then null
    else has_schema_privilege(role_row.oid, 'public'::name, privs.privilege_name)
  end as is_allowed
from (values ('anon'), ('authenticated'), ('service_role'), ('postgres')) as roles(rolname)
left join pg_roles role_row on role_row.rolname = roles.rolname
cross join (values ('USAGE'), ('CREATE')) as privs(privilege_name)
order by roles.rolname, privs.privilege_name;

-- Section 16. Role membership.
-- inherit_option and set_option are the PostgreSQL 16 and 17 membership columns.
-- admin_option is the right to grant the membership. It is not table access by itself.
select
  member_role.rolname as member_name,
  granted_role.rolname as inherits_role,
  membership.admin_option,
  membership.inherit_option,
  membership.set_option,
  grantor_role.rolname as grantor_name
from pg_auth_members membership
join pg_roles member_role on member_role.oid = membership.member
join pg_roles granted_role on granted_role.oid = membership.roleid
left join pg_roles grantor_role on grantor_role.oid = membership.grantor
where member_role.rolname in ('anon', 'authenticated', 'service_role', 'postgres')
   or granted_role.rolname in ('anon', 'authenticated', 'service_role', 'postgres')
order by member_role.rolname, granted_role.rolname;

-- Section 17. Dependencies that the catalogs can show without executing anything.
-- A function body that builds a name only at runtime does not appear.
-- Application code, workflows, and PostgREST exposure are outside these catalogs.
select
  dependency_kind,
  object_schema,
  object_name,
  object_detail,
  referenced_table
from (
  select
    'view or materialized view' as dependency_kind,
    source_ns.nspname::text as object_schema,
    source_class.relname::text as object_name,
    source_class.relkind::text as object_detail,
    target_class.relname::text as referenced_table
  from pg_depend dependency
  join pg_class target_class on target_class.oid = dependency.refobjid
  join pg_rewrite rewrite on rewrite.oid = dependency.objid
  join pg_class source_class on source_class.oid = rewrite.ev_class
  join pg_namespace source_ns on source_ns.oid = source_class.relnamespace
  where target_class.relnamespace = 'public'::regnamespace
    and target_class.relname in (
      'sec_statement_facts',
      'sec_fact_observations',
      'sec_fact_decisions',
      'sec_fact_selections',
      'sec_fact_conflicts'
    )
    and source_class.oid <> target_class.oid
  union all
  select
    'rule',
    rule_ns.nspname::text,
    rule_class.relname::text,
    rewrite.rulename::text,
    rule_class.relname::text
  from pg_rewrite rewrite
  join pg_class rule_class on rule_class.oid = rewrite.ev_class
  join pg_namespace rule_ns on rule_ns.oid = rule_class.relnamespace
  where rule_class.relnamespace = 'public'::regnamespace
    and rule_class.relname in (
      'sec_statement_facts',
      'sec_fact_observations',
      'sec_fact_decisions',
      'sec_fact_selections',
      'sec_fact_conflicts'
    )
    and rewrite.rulename <> '_RETURN'
  union all
  select
    'trigger',
    'public'::text,
    trigger_class.relname::text,
    tg.tgname::text,
    trigger_class.relname::text
  from pg_trigger tg
  join pg_class trigger_class on trigger_class.oid = tg.tgrelid
  where trigger_class.relnamespace = 'public'::regnamespace
    and trigger_class.relname in (
      'sec_statement_facts',
      'sec_fact_observations',
      'sec_fact_decisions',
      'sec_fact_selections',
      'sec_fact_conflicts'
    )
    and not tg.tgisinternal
  union all
  select
    'trigger function',
    function_ns.nspname::text,
    p.proname::text,
    pg_get_function_identity_arguments(p.oid)::text,
    trigger_class.relname::text
  from pg_trigger tg
  join pg_class trigger_class on trigger_class.oid = tg.tgrelid
  join pg_proc p on p.oid = tg.tgfoid
  join pg_namespace function_ns on function_ns.oid = p.pronamespace
  where trigger_class.relnamespace = 'public'::regnamespace
    and trigger_class.relname in (
      'sec_statement_facts',
      'sec_fact_observations',
      'sec_fact_decisions',
      'sec_fact_selections',
      'sec_fact_conflicts'
    )
    and not tg.tgisinternal
  union all
  select
    'foreign key',
    'public'::text,
    source_class.relname::text,
    con.conname::text,
    target_class.relname::text
  from pg_constraint con
  join pg_class source_class on source_class.oid = con.conrelid
  join pg_class target_class on target_class.oid = con.confrelid
  where con.contype = 'f'
    and (
      source_class.relname in (
        'sec_statement_facts',
        'sec_fact_observations',
        'sec_fact_decisions',
        'sec_fact_selections',
        'sec_fact_conflicts'
      )
      or target_class.relname in (
        'sec_statement_facts',
        'sec_fact_observations',
        'sec_fact_decisions',
        'sec_fact_selections',
        'sec_fact_conflicts'
      )
    )
  union all
  select
    'function source reference',
    n.nspname::text,
    p.proname::text,
    l.lanname::text,
    matched.name::text
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  join pg_language l on l.oid = p.prolang
  join (
    values
      ('sec_statement_facts'),
      ('sec_fact_observations'),
      ('sec_fact_decisions'),
      ('sec_fact_selections'),
      ('sec_fact_conflicts')
  ) as matched(name)
    on (
      coalesce(p.prosrc, '')
      || ' '
      || coalesce(p.prosqlbody::text, '')
    ) ~* ('\m' || matched.name || '\M')
  where n.nspname not in ('pg_catalog', 'information_schema')
) as dependencies
order by referenced_table, dependency_kind, object_schema, object_name;

-- Section 18. Foreign keys pointing at or from the five tables.
select
  source_class.relname as from_table,
  con.conname as constraint_name,
  target_class.relname as to_table,
  pg_get_constraintdef(con.oid, true) as definition,
  con.confupdtype as update_action,
  con.confdeltype as delete_action
from pg_constraint con
join pg_class source_class on source_class.oid = con.conrelid
join pg_class target_class on target_class.oid = con.confrelid
where con.contype = 'f'
  and (
    source_class.relname in (
      'sec_statement_facts',
      'sec_fact_observations',
      'sec_fact_decisions',
      'sec_fact_selections',
      'sec_fact_conflicts'
    )
    or target_class.relname in (
      'sec_statement_facts',
      'sec_fact_observations',
      'sec_fact_decisions',
      'sec_fact_selections',
      'sec_fact_conflicts'
    )
  )
order by source_class.relname, con.conname;

-- Section 19. Scheduler visibility. This does not read cron.job.
select
  exists(select 1 from pg_extension where extname = 'pg_cron') as pg_cron_extension_installed,
  to_regclass('cron.job') is not null as cron_job_visible;

-- Section 20. Scheduler rows, only when cron.job is visible.
-- If query_to_xml is rejected, skip this section, copy the exact error, and do not treat that as an empty job list.
-- The embedded statement is a fixed select from cron.job. It does not run the jobs.
select
  case
    when to_regclass('cron.job') is null then 'cron.job is not visible'
    else query_to_xml(
      'select jobid, schedule, command, active from cron.job order by jobid',
      false,
      true,
      ''
    )::text
  end as cron_jobs;

-- Section 21. Expected columns compared with the live columns.
-- Identity generation is classified in section 25. A matching bigint here is not an identity column.
-- The migration does not define sec_statement_facts, so this section does not invent columns for it.
with expected(table_name, column_name, udt_name, is_nullable) as (
  values
    ('sec_fact_observations', 'source_id', 'text', 'NO'),
    ('sec_fact_observations', 'fingerprint', 'text', 'NO'),
    ('sec_fact_observations', 'cik', 'text', 'NO'),
    ('sec_fact_observations', 'ticker', 'text', 'YES'),
    ('sec_fact_observations', 'taxonomy', 'text', 'NO'),
    ('sec_fact_observations', 'concept', 'text', 'NO'),
    ('sec_fact_observations', 'value', 'numeric', 'YES'),
    ('sec_fact_observations', 'unit', 'text', 'YES'),
    ('sec_fact_observations', 'period_start', 'date', 'YES'),
    ('sec_fact_observations', 'period_end', 'date', 'NO'),
    ('sec_fact_observations', 'filed', 'date', 'YES'),
    ('sec_fact_observations', 'accession', 'text', 'YES'),
    ('sec_fact_observations', 'form', 'text', 'YES'),
    ('sec_fact_observations', 'fiscal_year', 'int4', 'YES'),
    ('sec_fact_observations', 'fiscal_period', 'text', 'YES'),
    ('sec_fact_observations', 'frame', 'text', 'YES'),
    ('sec_fact_observations', 'dimensions', 'text', 'YES'),
    ('sec_fact_observations', 'ingested_at', 'timestamptz', 'NO'),
    ('sec_fact_decisions', 'id', 'int8', 'NO'),
    ('sec_fact_decisions', 'source_id', 'text', 'NO'),
    ('sec_fact_decisions', 'decided_at', 'timestamptz', 'NO'),
    ('sec_fact_decisions', 'rule_version', 'text', 'NO'),
    ('sec_fact_decisions', 'status', 'text', 'NO'),
    ('sec_fact_decisions', 'reason', 'text', 'NO'),
    ('sec_fact_decisions', 'previous_decision_id', 'int8', 'YES'),
    ('sec_fact_decisions', 'previous_status', 'text', 'YES'),
    ('sec_fact_selections', 'id', 'int8', 'NO'),
    ('sec_fact_selections', 'selection_scope', 'text', 'NO'),
    ('sec_fact_selections', 'cik', 'text', 'NO'),
    ('sec_fact_selections', 'taxonomy', 'text', 'NO'),
    ('sec_fact_selections', 'concept', 'text', 'NO'),
    ('sec_fact_selections', 'unit', 'text', 'NO'),
    ('sec_fact_selections', 'period_start', 'date', 'YES'),
    ('sec_fact_selections', 'period_end', 'date', 'NO'),
    ('sec_fact_selections', 'cutoff', 'date', 'YES'),
    ('sec_fact_selections', 'rule_version', 'text', 'NO'),
    ('sec_fact_selections', 'source_id', 'text', 'NO'),
    ('sec_fact_selections', 'selected_at', 'timestamptz', 'NO'),
    ('sec_fact_conflicts', 'id', 'int8', 'NO'),
    ('sec_fact_conflicts', 'source_id', 'text', 'NO'),
    ('sec_fact_conflicts', 'stored_fingerprint', 'text', 'NO'),
    ('sec_fact_conflicts', 'incoming_fingerprint', 'text', 'NO'),
    ('sec_fact_conflicts', 'detected_at', 'timestamptz', 'NO')
),
actual as (
  select table_name, column_name, udt_name, is_nullable
  from information_schema.columns
  where table_schema = 'public'
    and table_name in (
      'sec_fact_observations',
      'sec_fact_decisions',
      'sec_fact_selections',
      'sec_fact_conflicts'
    )
)
select
  coalesce(expected.table_name, actual.table_name) as table_name,
  coalesce(expected.column_name, actual.column_name) as column_name,
  case
    when expected.column_name is null then 'unexpected column'
    when actual.column_name is null then 'missing column'
    when expected.udt_name is distinct from actual.udt_name
      or expected.is_nullable is distinct from actual.is_nullable then 'type or nullability mismatch'
    else 'matches'
  end as comparison,
  expected.udt_name as expected_type,
  actual.udt_name as actual_type,
  expected.is_nullable as expected_nullable,
  actual.is_nullable as actual_nullable
from expected
full join actual
  on actual.table_name = expected.table_name
 and actual.column_name = expected.column_name
order by 1, 3, 2;

-- Section 22. Index definitions, not index names alone.
-- Column order and DESC come from the index keys. Uniqueness, the primary-key flag, and a predicate are compared too.
-- The expected text is the form pg_get_indexdef stores for the migration's create index statements.
-- The observations lookup text was measured from that statement on disposable PostgreSQL 17.12.
-- The other expected texts use that same stored form. A text difference is reported even when the column list matches.
-- sec_fact_selections_key is the old unique selection index. Any other unique non-primary selection index is also marked.
-- An invalid or not-ready index is reported even when its name matches.
with expected(table_name, index_name, is_unique, is_primary, column_definition, expected_definition) as (
  values
    (
      'sec_fact_observations',
      'sec_fact_observations_pkey',
      true,
      true,
      'source_id',
      'CREATE UNIQUE INDEX sec_fact_observations_pkey ON public.sec_fact_observations USING btree (source_id)'
    ),
    (
      'sec_fact_observations',
      'sec_fact_observations_lookup',
      false,
      false,
      'cik, taxonomy, concept, period_end, filed',
      'CREATE INDEX sec_fact_observations_lookup ON public.sec_fact_observations USING btree (cik, taxonomy, concept, period_end, filed)'
    ),
    (
      'sec_fact_decisions',
      'sec_fact_decisions_pkey',
      true,
      true,
      'id',
      'CREATE UNIQUE INDEX sec_fact_decisions_pkey ON public.sec_fact_decisions USING btree (id)'
    ),
    (
      'sec_fact_decisions',
      'sec_fact_decisions_source',
      false,
      false,
      'source_id, decided_at DESC, id DESC',
      'CREATE INDEX sec_fact_decisions_source ON public.sec_fact_decisions USING btree (source_id, decided_at DESC, id DESC)'
    ),
    (
      'sec_fact_selections',
      'sec_fact_selections_pkey',
      true,
      true,
      'id',
      'CREATE UNIQUE INDEX sec_fact_selections_pkey ON public.sec_fact_selections USING btree (id)'
    ),
    (
      'sec_fact_selections',
      'sec_fact_selections_lookup',
      false,
      false,
      'selection_scope, cik, taxonomy, concept, period_end, selected_at DESC',
      'CREATE INDEX sec_fact_selections_lookup ON public.sec_fact_selections USING btree (selection_scope, cik, taxonomy, concept, period_end, selected_at DESC)'
    ),
    (
      'sec_fact_conflicts',
      'sec_fact_conflicts_pkey',
      true,
      true,
      'id',
      'CREATE UNIQUE INDEX sec_fact_conflicts_pkey ON public.sec_fact_conflicts USING btree (id)'
    ),
    (
      'sec_fact_conflicts',
      'sec_fact_conflicts_source',
      false,
      false,
      'source_id, detected_at',
      'CREATE INDEX sec_fact_conflicts_source ON public.sec_fact_conflicts USING btree (source_id, detected_at)'
    )
),
actual as (
  select
    tbl.relname as table_name,
    idx_class.relname as index_name,
    pg_get_indexdef(idx.indexrelid) as index_definition,
    idx.indisunique as is_unique,
    idx.indisprimary as is_primary,
    idx.indisvalid as is_valid,
    idx.indisready as is_ready,
    idx.indpred is not null as is_partial,
    idx.indexprs is not null as is_expression,
    (
      select string_agg(
        att.attname || case when (keys.opt::integer & 1) = 1 then ' DESC' else '' end,
        ', ' order by keys.ord
      )
      from unnest(idx.indkey::smallint[], idx.indoption::smallint[]) with ordinality as keys(attnum, opt, ord)
      join pg_attribute att
        on att.attrelid = idx.indrelid
       and att.attnum = keys.attnum
    ) as column_definition
  from pg_class tbl
  join pg_index idx on idx.indrelid = tbl.oid
  join pg_class idx_class on idx_class.oid = idx.indexrelid
  where tbl.relnamespace = 'public'::regnamespace
    and tbl.relname in (
      'sec_fact_observations',
      'sec_fact_decisions',
      'sec_fact_selections',
      'sec_fact_conflicts'
    )
)
select
  coalesce(expected.table_name, actual.table_name) as table_name,
  coalesce(expected.index_name, actual.index_name) as index_name,
  case
    when expected.index_name is null and actual.index_name = 'sec_fact_selections_key' then 'legacy unique selection index'
    when expected.index_name is null then 'unexpected index'
    when actual.index_name is null then 'missing index'
    when actual.is_partial
      or actual.is_expression
      or actual.is_unique is distinct from expected.is_unique
      or actual.is_primary is distinct from expected.is_primary
      or actual.column_definition is distinct from expected.column_definition then 'definition mismatch'
    when actual.is_valid is distinct from true or actual.is_ready is distinct from true then 'invalid or not ready'
    when actual.index_definition is distinct from expected.expected_definition then 'stored definition text differs'
    else 'matches'
  end as comparison,
  case
    when actual.table_name = 'sec_fact_selections'
     and actual.is_unique
     and actual.is_primary is distinct from true then 'unique selection index'
    else null
  end as selection_uniqueness_note,
  expected.column_definition as expected_columns,
  actual.column_definition as actual_columns,
  expected.is_unique as expected_unique,
  actual.is_unique as actual_unique,
  actual.is_valid,
  actual.is_ready,
  actual.is_partial,
  expected.expected_definition,
  actual.index_definition as actual_definition
from expected
full join actual
  on actual.table_name = expected.table_name
 and actual.index_name = expected.index_name
order by 1, 3, 2;

-- Section 23. Constraint definitions from the migration, compared by type, columns, and check literals.
-- Names that the migration leaves unnamed use PostgreSQL's default names. Those names are part of the comparison.
-- Check literals are the quoted values in the stored definition. The six decision statuses and the two selection scopes must match as a set.
-- The metric check must contain the literal metric:%. Foreign keys must reference sec_fact_observations (source_id) with no action on update and delete.
-- A matching constraint name with a different column list, literal set, or foreign-key target is a mismatch.
with expected(
  table_name,
  constraint_name,
  constraint_type,
  column_list,
  referenced_table,
  referenced_columns,
  check_literals
) as (
  values
    ('sec_fact_observations', 'sec_fact_observations_pkey', 'p', 'source_id', null, null, null),
    ('sec_fact_observations', 'sec_fact_observations_not_calculated', 'c', 'concept', null, null, 'metric:%'),
    ('sec_fact_decisions', 'sec_fact_decisions_pkey', 'p', 'id', null, null, null),
    ('sec_fact_decisions', 'sec_fact_decisions_source_id_fkey', 'f', 'source_id', 'sec_fact_observations', 'source_id', null),
    (
      'sec_fact_decisions',
      'sec_fact_decisions_status_check',
      'c',
      'status',
      null,
      null,
      'accepted,invalid,missing-provenance,pending,rejected,superseded'
    ),
    ('sec_fact_selections', 'sec_fact_selections_pkey', 'p', 'id', null, null, null),
    ('sec_fact_selections', 'sec_fact_selections_selection_scope_check', 'c', 'selection_scope', null, null, 'current,historical'),
    ('sec_fact_selections', 'sec_fact_selections_source_id_fkey', 'f', 'source_id', 'sec_fact_observations', 'source_id', null),
    ('sec_fact_conflicts', 'sec_fact_conflicts_pkey', 'p', 'id', null, null, null),
    ('sec_fact_conflicts', 'sec_fact_conflicts_source_id_fkey', 'f', 'source_id', 'sec_fact_observations', 'source_id', null)
),
actual as (
  select
    tbl.relname as table_name,
    con.conname as constraint_name,
    con.contype as constraint_type,
    (
      select string_agg(att.attname, ',' order by key.ord)
      from unnest(con.conkey) with ordinality as key(attnum, ord)
      join pg_attribute att
        on att.attrelid = con.conrelid
       and att.attnum = key.attnum
    ) as column_list,
    referenced.relname as referenced_table,
    (
      select string_agg(att.attname, ',' order by key.ord)
      from unnest(con.confkey) with ordinality as key(attnum, ord)
      join pg_attribute att
        on att.attrelid = con.confrelid
       and att.attnum = key.attnum
    ) as referenced_columns,
    (
      select coalesce(string_agg(distinct literals.literal, ',' order by literals.literal), '')
      from (
        select matched[1] as literal
        from regexp_matches(pg_get_constraintdef(con.oid, true), '''([^'']+)''', 'g') as matched
      ) as literals
    ) as check_literals,
    con.confupdtype as update_action,
    con.confdeltype as delete_action,
    con.convalidated as is_validated,
    pg_get_constraintdef(con.oid, true) as definition
  from pg_constraint con
  join pg_class tbl on tbl.oid = con.conrelid
  left join pg_class referenced on referenced.oid = con.confrelid
  where tbl.relnamespace = 'public'::regnamespace
    and tbl.relname in (
      'sec_fact_observations',
      'sec_fact_decisions',
      'sec_fact_selections',
      'sec_fact_conflicts'
    )
    and con.contype in ('p', 'u', 'c', 'f')
)
select
  coalesce(expected.table_name, actual.table_name) as table_name,
  coalesce(expected.constraint_name, actual.constraint_name) as constraint_name,
  case
    when expected.constraint_name is null then 'unexpected constraint'
    when actual.constraint_name is null then 'missing constraint'
    when actual.constraint_type is distinct from expected.constraint_type
      or actual.column_list is distinct from expected.column_list
      or actual.referenced_table is distinct from expected.referenced_table
      or actual.referenced_columns is distinct from expected.referenced_columns
      or (
        expected.constraint_type = 'c'
        and actual.check_literals is distinct from expected.check_literals
      )
      or (
        expected.constraint_type = 'f'
        and (actual.update_action is distinct from 'a' or actual.delete_action is distinct from 'a')
      ) then 'definition mismatch'
    when actual.is_validated is distinct from true then 'constraint not validated'
    else 'matches'
  end as comparison,
  expected.constraint_type as expected_type,
  actual.constraint_type as actual_type,
  expected.column_list as expected_columns,
  actual.column_list as actual_columns,
  expected.referenced_table as expected_referenced_table,
  actual.referenced_table as actual_referenced_table,
  expected.check_literals as expected_check_literals,
  actual.check_literals as actual_check_literals,
  actual.update_action,
  actual.delete_action,
  actual.is_validated,
  actual.definition as actual_definition
from expected
full join actual
  on actual.table_name = expected.table_name
 and actual.constraint_name = expected.constraint_name
order by 1, 3, 2;

-- Section 24. Trigger timing, enabled state, and function identity.
-- keep_accepted must be BEFORE INSERT for each row. BEFORE INSERT OR UPDATE is a mismatch.
-- The body marker is one required phrase from the migration. It is not a full-text equality of the function.
-- Section 9 has the full function body. Neither section executes a function.
-- The event text is ordered before or after, then insert, update, delete, and truncate.
with expected(table_name, trigger_name, expected_events, expected_function, body_marker) as (
  values
    (
      'sec_fact_observations',
      'sec_fact_observations_immutable',
      'BEFORE,UPDATE,DELETE',
      'public.reject_sec_observation_change',
      'sec_fact_observations are immutable'
    ),
    (
      'sec_fact_conflicts',
      'sec_fact_conflicts_append_only',
      'BEFORE,UPDATE,DELETE',
      'public.reject_sec_conflict_change',
      'sec_fact_conflicts are append-only'
    ),
    (
      'sec_fact_decisions',
      'sec_fact_decisions_append_only',
      'BEFORE,UPDATE,DELETE',
      'public.reject_sec_decision_change',
      'sec_fact_decisions are append-only'
    ),
    (
      'sec_fact_selections',
      'sec_fact_selections_append_only',
      'BEFORE,UPDATE,DELETE',
      'public.reject_sec_selection_change',
      'sec_fact_selections are append-only'
    ),
    (
      'sec_fact_selections',
      'sec_fact_selections_keep_accepted',
      'BEFORE,INSERT',
      'public.keep_accepted_sec_selection',
      'pg_advisory_xact_lock'
    )
),
actual as (
  select
    tbl.relname as table_name,
    tg.tgname as trigger_name,
    concat_ws(
      ',',
      case
        when (tg.tgtype & 2) <> 0 then 'BEFORE'
        when (tg.tgtype & 64) <> 0 then 'INSTEAD OF'
        else 'AFTER'
      end,
      case when (tg.tgtype & 4) <> 0 then 'INSERT' end,
      case when (tg.tgtype & 16) <> 0 then 'UPDATE' end,
      case when (tg.tgtype & 8) <> 0 then 'DELETE' end,
      case when (tg.tgtype & 32) <> 0 then 'TRUNCATE' end
    ) as actual_events,
    (tg.tgtype & 1) <> 0 as is_row_level,
    tg.tgenabled as enabled_code,
    function_ns.nspname || '.' || p.proname as function_name,
    coalesce(p.prosrc, '') || ' ' || coalesce(p.prosqlbody::text, '') as function_source,
    pg_get_triggerdef(tg.oid, true) as trigger_definition
  from pg_trigger tg
  join pg_class tbl on tbl.oid = tg.tgrelid
  left join pg_proc p on p.oid = tg.tgfoid
  left join pg_namespace function_ns on function_ns.oid = p.pronamespace
  where tbl.relnamespace = 'public'::regnamespace
    and tbl.relname in (
      'sec_fact_observations',
      'sec_fact_decisions',
      'sec_fact_selections',
      'sec_fact_conflicts'
    )
    and not tg.tgisinternal
)
select
  coalesce(expected.table_name, actual.table_name) as table_name,
  coalesce(expected.trigger_name, actual.trigger_name) as trigger_name,
  case
    when expected.trigger_name is null then 'unexpected trigger'
    when actual.trigger_name is null then 'missing trigger'
    when actual.actual_events is distinct from expected.expected_events
      or actual.is_row_level is distinct from true then 'timing or event mismatch'
    when actual.function_name is distinct from expected.expected_function then 'function mismatch'
    when actual.enabled_code not in ('O', 'A') then 'disabled or not enabled for origin'
    when strpos(actual.function_source, expected.body_marker) = 0 then 'function body marker missing'
    else 'matches'
  end as comparison,
  expected.expected_events,
  actual.actual_events,
  expected.expected_function,
  actual.function_name as actual_function,
  actual.is_row_level,
  actual.enabled_code,
  case
    when actual.trigger_name is null or expected.body_marker is null then null
    else strpos(actual.function_source, expected.body_marker) > 0
  end as body_marker_present,
  actual.trigger_definition
from expected
full join actual
  on actual.table_name = expected.table_name
 and actual.trigger_name = expected.trigger_name
order by 1, 3, 2;

-- Section 25. Identity columns. A plain bigint is not an identity column.
-- The migration uses generated always as identity for the three id columns and for no other column.
with expected(table_name, column_name, udt_name, is_nullable, identity_generation) as (
  values
    ('sec_fact_decisions', 'id', 'int8', 'NO', 'ALWAYS'),
    ('sec_fact_selections', 'id', 'int8', 'NO', 'ALWAYS'),
    ('sec_fact_conflicts', 'id', 'int8', 'NO', 'ALWAYS')
),
actual as (
  select table_name, column_name, udt_name, is_nullable, is_identity, identity_generation
  from information_schema.columns
  where table_schema = 'public'
    and table_name in (
      'sec_fact_observations',
      'sec_fact_decisions',
      'sec_fact_selections',
      'sec_fact_conflicts'
    )
)
select
  coalesce(expected.table_name, actual.table_name) as table_name,
  coalesce(expected.column_name, actual.column_name) as column_name,
  case
    when expected.column_name is null and actual.is_identity = 'YES' then 'unexpected identity column'
    when expected.column_name is null then 'not an expected identity column'
    when actual.column_name is null then 'missing column'
    when actual.is_identity is distinct from 'YES' then 'not an identity column'
    when actual.identity_generation is distinct from expected.identity_generation then 'generation mode mismatch'
    when actual.udt_name is distinct from expected.udt_name
      or actual.is_nullable is distinct from expected.is_nullable then 'type or nullability mismatch'
    else 'matches'
  end as comparison,
  expected.udt_name as expected_type,
  actual.udt_name as actual_type,
  expected.is_nullable as expected_nullable,
  actual.is_nullable as actual_nullable,
  actual.is_identity,
  expected.identity_generation as expected_generation,
  actual.identity_generation as actual_generation
from expected
full join actual
  on actual.table_name = expected.table_name
 and actual.column_name = expected.column_name
where expected.column_name is not null
   or actual.is_identity = 'YES'
order by 1, 3, 2;

-- Section 26. Stored grants compared with effective privileges.
-- The versioning migration grants select and insert on the four sec_fact tables to service_role.
-- It grants nothing to anon or authenticated. It does not grant update, delete, or truncate.
-- A superuser has every effective privilege without a stored grant. That is labeled separately from a grant.
-- A null ACL leaves the owner with default privileges. Those owner privileges are not listed as stored grants.
-- sec_statement_facts is outside that grant specification. Its rows are reported and not judged against the versioning grants.
-- This section does not recommend or create a delete grant.
with checked as (
  select
    roles.rolname as role_name,
    (role_row.oid is not null) as role_exists,
    role_row.rolsuper as is_superuser,
    role_row.rolbypassrls as bypasses_rls,
    wanted.name as table_name,
    (c.oid is not null) as table_present,
    pg_get_userbyid(c.relowner) as owner_name,
    (role_row.oid is not null and c.relowner = role_row.oid) as is_owner,
    c.relacl is null as acl_is_null,
    privs.privilege_name,
    case
      when role_row.oid is null or c.oid is null then null
      else exists (
        select 1
        from aclexplode(c.relacl) as acl
        where acl.privilege_type = privs.privilege_name
          and acl.grantee = role_row.oid
      )
    end as stored_grant,
    case
      when c.oid is null then null
      else exists (
        select 1
        from aclexplode(c.relacl) as acl
        where acl.privilege_type = privs.privilege_name
          and acl.grantee = 0
      )
    end as stored_public_grant,
    case
      when role_row.oid is null or c.oid is null then null
      else has_table_privilege(role_row.oid, c.oid, privs.privilege_name)
    end as effective_privilege
  from (values ('anon'), ('authenticated'), ('service_role'), ('postgres')) as roles(rolname)
  left join pg_roles role_row on role_row.rolname = roles.rolname
  cross join (
    values
      ('sec_statement_facts'),
      ('sec_fact_observations'),
      ('sec_fact_decisions'),
      ('sec_fact_selections'),
      ('sec_fact_conflicts')
  ) as wanted(name)
  left join pg_class c
    on c.relname = wanted.name
   and c.relnamespace = 'public'::regnamespace
   and c.relkind in ('r', 'p')
  cross join (
    values
      ('SELECT'),
      ('INSERT'),
      ('UPDATE'),
      ('DELETE'),
      ('TRUNCATE')
  ) as privs(privilege_name)
)
select
  role_name,
  role_exists,
  is_superuser,
  bypasses_rls,
  table_name,
  table_present,
  owner_name,
  is_owner,
  acl_is_null,
  privilege_name,
  stored_grant,
  stored_public_grant,
  effective_privilege,
  case
    when not table_present then 'table absent'
    when not role_exists then 'role absent'
    when table_name = 'sec_statement_facts' then 'not specified by the versioning migration'
    when privilege_name in ('UPDATE', 'DELETE', 'TRUNCATE') and stored_grant then 'unexpected write grant'
    when privilege_name in ('UPDATE', 'DELETE', 'TRUNCATE') and stored_public_grant then 'unexpected public write grant'
    when privilege_name in ('UPDATE', 'DELETE', 'TRUNCATE') and is_superuser then 'superuser, not a stored grant'
    when privilege_name in ('UPDATE', 'DELETE', 'TRUNCATE') and is_owner then 'owner default'
    when privilege_name in ('UPDATE', 'DELETE', 'TRUNCATE') and effective_privilege then 'unexpected write'
    when privilege_name in ('UPDATE', 'DELETE', 'TRUNCATE') then 'no write privilege'
    when role_name = 'service_role' and privilege_name in ('SELECT', 'INSERT') and effective_privilege then 'expected'
    when role_name = 'service_role' and privilege_name in ('SELECT', 'INSERT') then 'missing expected privilege'
    when role_name in ('anon', 'authenticated') and (effective_privilege or stored_grant or stored_public_grant) then 'unexpected privilege'
    when role_name in ('anon', 'authenticated') then 'no privilege'
    when is_superuser then 'superuser, not a stored grant'
    when is_owner then 'owner default'
    when effective_privilege then 'effective privilege'
    else 'no privilege'
  end as classification
from checked
order by table_name, role_name, privilege_name;
