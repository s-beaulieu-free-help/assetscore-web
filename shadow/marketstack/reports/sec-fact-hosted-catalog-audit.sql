-- Read-only hosted catalog audit for Architecture C.
-- Run one statement at a time in the Supabase SQL Editor.
-- Every statement is a SELECT. None of them change data, grants, or schema.
-- A missing table produces a row that says it is absent. It does not make the statement fail.
-- Copy each result grid back with its section number.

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
-- reltuples is an estimate. Section 4 is the exact count.
select
  wanted.name as table_name,
  (c.oid is not null) as present,
  case when c.oid is null then null else pg_get_userbyid(c.relowner) end as owner_name,
  case when c.oid is null then null else c.relrowsecurity end as rls_enabled,
  case when c.oid is null then null else c.relforcerowsecurity end as rls_forced,
  case when c.oid is null then null else c.reltuples::bigint end as estimated_rows,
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

-- Section 4. Exact row counts. Read-only. If query_to_xml is denied, skip this section and say so.
select
  wanted.name as table_name,
  (c.oid is not null) as present,
  case
    when c.oid is null then null
    else (
      xpath(
        '/row/exact_rows/text()',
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

-- Section 7. Constraints.
select
  wanted.name as table_name,
  (c.oid is not null) as table_present,
  con.conname as constraint_name,
  con.contype as constraint_type,
  pg_get_constraintdef(con.oid, true) as definition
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

-- Section 9. Triggers. Internal constraint triggers are omitted.
select
  wanted.name as table_name,
  (c.oid is not null) as table_present,
  tg.tgname as trigger_name,
  pg_get_triggerdef(tg.oid, true) as trigger_definition,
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
order by wanted.name, tg.tgname;

-- Section 10. Functions whose source text names one of the five tables.
-- This does not execute those functions.
select
  n.nspname as schema_name,
  p.proname as function_name,
  pg_get_function_identity_arguments(p.oid) as identity_arguments,
  l.lanname as language_name
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
join pg_language l on l.oid = p.prolang
where n.nspname not in ('pg_catalog', 'information_schema')
  and p.prosrc ~* 'sec_fact_observations|sec_fact_decisions|sec_fact_selections|sec_fact_conflicts|sec_statement_facts'
order by n.nspname, p.proname;

-- Section 11. Row-level security flags. A false value means RLS is off. It is not a grant.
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

-- Section 12. Policies, including USING and WITH CHECK. Zero rows means no policy was stored.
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

-- Section 13. Explicit table ACL entries. acl_is_null means no ACL was stored.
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

-- Section 14. Effective privileges for the known roles. A missing role or table stays null.
select
  roles.rolname as role_name,
  (role_row.oid is not null) as role_exists,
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

-- Section 15. Schema privileges and role membership.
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

-- Section 16. Roles these accounts inherit.
select
  member_role.rolname as member_name,
  granted_role.rolname as inherits_role,
  membership.admin_option
from pg_auth_members membership
join pg_roles member_role on member_role.oid = membership.member
join pg_roles granted_role on granted_role.oid = membership.roleid
where member_role.rolname in ('anon', 'authenticated', 'service_role', 'postgres')
   or granted_role.rolname in ('anon', 'authenticated', 'service_role', 'postgres')
order by member_role.rolname, granted_role.rolname;

-- Section 17. Objects that depend on the five tables.
select
  source_ns.nspname as dependent_schema,
  source_class.relname as dependent_relation,
  source_class.relkind as dependent_kind,
  target_class.relname as referenced_table,
  dependency.deptype as dependency_type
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
order by target_class.relname, source_class.relname;

-- Section 18. Foreign keys pointing at or from the five tables.
select
  source_class.relname as from_table,
  con.conname as constraint_name,
  target_class.relname as to_table,
  pg_get_constraintdef(con.oid, true) as definition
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

-- Section 19. Scheduler visibility. This does not read cron.job unless that relation exists.
select
  exists(select 1 from pg_extension where extname = 'pg_cron') as pg_cron_extension_installed,
  to_regclass('cron.job') is not null as cron_job_visible;

-- Section 20. Scheduler rows, only when cron.job is visible. Otherwise one empty-status row.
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

-- Section 21. Expected Architecture C columns compared with the live columns.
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

-- Section 22. Expected index names compared with the live index names.
with expected(table_name, index_name) as (
  values
    ('sec_fact_observations', 'sec_fact_observations_pkey'),
    ('sec_fact_observations', 'sec_fact_observations_lookup'),
    ('sec_fact_decisions', 'sec_fact_decisions_pkey'),
    ('sec_fact_decisions', 'sec_fact_decisions_source'),
    ('sec_fact_selections', 'sec_fact_selections_pkey'),
    ('sec_fact_selections', 'sec_fact_selections_lookup'),
    ('sec_fact_conflicts', 'sec_fact_conflicts_pkey'),
    ('sec_fact_conflicts', 'sec_fact_conflicts_source')
),
actual as (
  select tablename as table_name, indexname as index_name, indexdef
  from pg_indexes
  where schemaname = 'public'
    and tablename in (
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
    else 'name present'
  end as comparison,
  actual.indexdef as actual_definition
from expected
full join actual
  on actual.table_name = expected.table_name
 and actual.index_name = expected.index_name
order by 1, 3, 2;
