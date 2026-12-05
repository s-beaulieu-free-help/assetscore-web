-- PROPOSAL ONLY. NOT APPLIED. NOT AUTHORIZED.
-- This file is not in supabase/migrations. It does not replace V2 or V3.
--
-- AUTHORIZATION VARIABLE
-- correction_authorized is false. That is the default, and it must stay false.
-- This file does not authorize itself. Saving it, reviewing it, or opening it in the
-- SQL Editor does not authorize it. There is no automatic switch.
-- Changing correction_authorized to true is allowed only after explicit approval of
-- this exact file, shadow/marketstack/reports/sec-fact-privilege-correction-v3.1.sql,
-- as the final text to run. Until that approval, leave the variable false.
-- While it is false, this block raises before any REVOKE.
--
-- SESSION IDENTITY
-- session_user is the role that authenticated this session. SET ROLE does not change it.
-- current_user is the role used for privilege checks and for the REVOKE. SET ROLE does
-- change it. Both must be postgres. A session opened as another role and then switched
-- to postgres would pass current_user alone and is rejected here.
-- The Supabase SQL Editor normally connects as postgres, so both names are postgres.
-- A service-role, anon, or supabase_admin connection fails one or both checks.
-- On this host postgres owns the tables and is not a superuser. Ownership is what
-- allows postgres to revoke grants it made. BYPASSRLS is not that authority.
--
-- The editor runs this DO as one statement. An exception aborts that transaction, so
-- a failed check rolls the revokes back. There is no CASCADE and no dynamic SQL.
--
-- Default privileges are not changed. A table created later by postgres or
-- supabase_admin can still receive the broad grants recorded in the privilege trace.
-- That is a separate investigation. supabase_admin defaults are left untouched.

do $proposal$
declare
  -- Remains false until this exact file is explicitly approved for execution.
  correction_authorized boolean := false;
  service_role_oid oid;
  postgres_oid oid;
  service_grants text;
  effective_mismatch text;
  facts_acl text;
  facts_acl_after text;
  schema_acl text;
  schema_acl_after text;
  default_acl text;
  default_acl_after text;
  trigger_state text;
  trigger_state_after text;
  policy_state text;
  policy_state_after text;
  rls_state text;
  rls_state_after text;
  owner_state text;
  owner_state_after text;
  postgres_grants text;
  postgres_grants_after text;
begin
  if correction_authorized is distinct from true then
    raise exception 'precondition failed: correction_authorized is false; no privileges were changed';
  end if;

  if session_user::text is distinct from 'postgres' then
    raise exception 'precondition failed: session_user is %, expected postgres', session_user;
  end if;

  if current_user::text is distinct from 'postgres' then
    raise exception 'precondition failed: current_user is %, expected postgres', current_user;
  end if;

  select oid into service_role_oid from pg_roles where rolname = 'service_role';
  select oid into postgres_oid from pg_roles where rolname = 'postgres';
  if service_role_oid is null then
    raise exception 'precondition failed: service_role does not exist';
  end if;
  if postgres_oid is null then
    raise exception 'precondition failed: postgres does not exist';
  end if;
  if exists (select 1 from pg_roles where oid = service_role_oid and rolsuper) then
    raise exception 'precondition failed: service_role is a superuser';
  end if;
  if exists (
    select 1
    from pg_auth_members membership
    where membership.member = service_role_oid
  ) then
    raise exception 'precondition failed: service_role is a member of another role';
  end if;

  if to_regclass('public.sec_fact_observations') is null
     or to_regclass('public.sec_fact_decisions') is null
     or to_regclass('public.sec_fact_selections') is null then
    raise exception 'precondition failed: one of the three versioning tables is absent';
  end if;
  if to_regclass('public.sec_fact_conflicts') is not null then
    raise exception 'precondition failed: sec_fact_conflicts is present';
  end if;
  if to_regclass('public.sec_statement_facts') is null then
    raise exception 'precondition failed: sec_statement_facts is absent';
  end if;

  if exists (
    select 1
    from pg_class relation
    where relation.oid in (
      'public.sec_fact_observations'::regclass,
      'public.sec_fact_decisions'::regclass,
      'public.sec_fact_selections'::regclass
    )
      and relation.relkind <> 'r'
  ) then
    raise exception 'precondition failed: a versioning relation is not an ordinary table';
  end if;

  if exists (
    select 1
    from pg_class relation
    where relation.oid in (
      'public.sec_fact_observations'::regclass,
      'public.sec_fact_decisions'::regclass,
      'public.sec_fact_selections'::regclass
    )
      and relation.relowner <> postgres_oid
  ) then
    raise exception 'precondition failed: a versioning table is not owned by postgres';
  end if;

  if exists (
    select 1
    from pg_class relation
    join pg_attribute attribute
      on attribute.attrelid = relation.oid
     and attribute.attnum > 0
     and not attribute.attisdropped
     and attribute.attacl is not null
    where relation.oid in (
      'public.sec_fact_observations'::regclass,
      'public.sec_fact_decisions'::regclass,
      'public.sec_fact_selections'::regclass
    )
  ) then
    raise exception 'precondition failed: a versioning table has a column ACL';
  end if;

  if exists (
    select 1
    from pg_class relation
    join lateral aclexplode(relation.relacl) as acl on true
    where relation.oid in (
      'public.sec_fact_observations'::regclass,
      'public.sec_fact_decisions'::regclass,
      'public.sec_fact_selections'::regclass
    )
      and (
        acl.grantee = 0
        or acl.grantee not in (postgres_oid, service_role_oid)
        or acl.is_grantable
        or (acl.grantee = service_role_oid and acl.grantor <> postgres_oid)
      )
  ) then
    raise exception 'precondition failed: public grant, other grantee, grant option, or unexpected service_role grantor';
  end if;

  select coalesce(string_agg(relation.relname || '=' || grants.privilege_list, ' | ' order by relation.relname), '')
    into service_grants
  from pg_class relation
  join lateral (
    select coalesce(string_agg(acl.privilege_type, ',' order by acl.privilege_type), '') as privilege_list
    from aclexplode(relation.relacl) as acl
    where acl.grantee = service_role_oid
  ) as grants on true
  where relation.oid in (
    'public.sec_fact_observations'::regclass,
    'public.sec_fact_decisions'::regclass,
    'public.sec_fact_selections'::regclass
  );
  if service_grants is distinct from
    'sec_fact_decisions=INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE | sec_fact_observations=INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE | sec_fact_selections=INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE'
  then
    raise exception 'precondition failed: service_role grants are %', service_grants;
  end if;

  select facts.relacl::text
    into facts_acl
  from pg_class facts
  where facts.oid = 'public.sec_statement_facts'::regclass;
  select namespace.nspacl::text
    into schema_acl
  from pg_namespace namespace
  where namespace.nspname = 'public';
  select coalesce(string_agg(
    defaults.oid::text || ':' || defaults.defaclrole::text || ':' || defaults.defaclnamespace::text
      || ':' || defaults.defaclobjtype || ':' || defaults.defaclacl::text,
    ',' order by defaults.oid
  ), '')
    into default_acl
  from pg_default_acl defaults;
  select coalesce(string_agg(
    trigger_row.oid::text
      || ':' || trigger_row.tgenabled::text
      || ':' || trigger_row.tgisinternal::text
      || ':' || trigger_row.tgfoid::text
      || ':' || pg_get_triggerdef(trigger_row.oid),
    ',' order by trigger_row.oid
  ), '')
    into trigger_state
  from pg_trigger trigger_row
  where trigger_row.tgrelid in (
    'public.sec_fact_observations'::regclass,
    'public.sec_fact_decisions'::regclass,
    'public.sec_fact_selections'::regclass
  );
  select coalesce(string_agg(
    policy.oid::text
      || ':' || policy.polname
      || ':' || policy.polcmd
      || ':' || policy.polpermissive::text
      || ':' || policy.polroles::text
      || ':' || coalesce(pg_get_expr(policy.polqual, policy.polrelid), '')
      || ':' || coalesce(pg_get_expr(policy.polwithcheck, policy.polrelid), ''),
    ',' order by policy.oid
  ), '')
    into policy_state
  from pg_policy policy
  where policy.polrelid in (
    'public.sec_fact_observations'::regclass,
    'public.sec_fact_decisions'::regclass,
    'public.sec_fact_selections'::regclass
  );
  select string_agg(relation.relname || ':' || relation.relrowsecurity::text || ':' || relation.relforcerowsecurity::text, ',' order by relation.relname)
    into rls_state
  from pg_class relation
  where relation.oid in (
    'public.sec_fact_observations'::regclass,
    'public.sec_fact_decisions'::regclass,
    'public.sec_fact_selections'::regclass
  );
  select string_agg(relation.relname || ':' || relation.relowner::text, ',' order by relation.relname)
    into owner_state
  from pg_class relation
  where relation.oid in (
    'public.sec_fact_observations'::regclass,
    'public.sec_fact_decisions'::regclass,
    'public.sec_fact_selections'::regclass,
    'public.sec_statement_facts'::regclass
  );
  select coalesce(string_agg(relation.relname || '=' || grants.privilege_list, ' | ' order by relation.relname), '')
    into postgres_grants
  from pg_class relation
  join lateral (
    select coalesce(string_agg(acl.privilege_type, ',' order by acl.privilege_type), '') as privilege_list
    from aclexplode(relation.relacl) as acl
    where acl.grantee = postgres_oid
  ) as grants on true
  where relation.oid in (
    'public.sec_fact_observations'::regclass,
    'public.sec_fact_decisions'::regclass,
    'public.sec_fact_selections'::regclass
  );

  revoke maintain, references, trigger, truncate
    on table public.sec_fact_observations, public.sec_fact_decisions, public.sec_fact_selections
    from service_role;
  revoke update
    on table public.sec_fact_selections
    from service_role;

  select coalesce(string_agg(relation.relname || '=' || grants.privilege_list, ' | ' order by relation.relname), '')
    into service_grants
  from pg_class relation
  join lateral (
    select coalesce(string_agg(acl.privilege_type, ',' order by acl.privilege_type), '') as privilege_list
    from aclexplode(relation.relacl) as acl
    where acl.grantee = service_role_oid
  ) as grants on true
  where relation.oid in (
    'public.sec_fact_observations'::regclass,
    'public.sec_fact_decisions'::regclass,
    'public.sec_fact_selections'::regclass
  );
  if service_grants is distinct from
    'sec_fact_decisions=INSERT,SELECT | sec_fact_observations=INSERT,SELECT | sec_fact_selections=INSERT,SELECT'
  then
    raise exception 'postcondition failed: service_role grants are %', service_grants;
  end if;

  select coalesce(string_agg(
    relation.relname || ' ' || privileges.privilege_name || '=' || has_table_privilege(service_role_oid, relation.oid, privileges.privilege_name)::text,
    ', ' order by relation.relname, privileges.privilege_name
  ), '')
    into effective_mismatch
  from pg_class relation
  cross join (
    values
      ('SELECT', true),
      ('INSERT', true),
      ('UPDATE', false),
      ('DELETE', false),
      ('TRUNCATE', false),
      ('MAINTAIN', false),
      ('REFERENCES', false),
      ('TRIGGER', false)
  ) as privileges(privilege_name, expected_effective)
  where relation.oid in (
    'public.sec_fact_observations'::regclass,
    'public.sec_fact_decisions'::regclass,
    'public.sec_fact_selections'::regclass
  )
    and has_table_privilege(service_role_oid, relation.oid, privileges.privilege_name)
      is distinct from privileges.expected_effective;
  if effective_mismatch <> '' then
    raise exception 'postcondition failed: effective privileges differ: %', effective_mismatch;
  end if;

  select string_agg(relation.relname || ':' || relation.relowner::text, ',' order by relation.relname)
    into owner_state_after
  from pg_class relation
  where relation.oid in (
    'public.sec_fact_observations'::regclass,
    'public.sec_fact_decisions'::regclass,
    'public.sec_fact_selections'::regclass,
    'public.sec_statement_facts'::regclass
  );
  if owner_state_after is distinct from owner_state then
    raise exception 'postcondition failed: ownership changed';
  end if;

  select coalesce(string_agg(relation.relname || '=' || grants.privilege_list, ' | ' order by relation.relname), '')
    into postgres_grants_after
  from pg_class relation
  join lateral (
    select coalesce(string_agg(acl.privilege_type, ',' order by acl.privilege_type), '') as privilege_list
    from aclexplode(relation.relacl) as acl
    where acl.grantee = postgres_oid
  ) as grants on true
  where relation.oid in (
    'public.sec_fact_observations'::regclass,
    'public.sec_fact_decisions'::regclass,
    'public.sec_fact_selections'::regclass
  );
  if postgres_grants_after is distinct from postgres_grants then
    raise exception 'postcondition failed: postgres grants changed';
  end if;

  select facts.relacl::text
    into facts_acl_after
  from pg_class facts
  where facts.oid = 'public.sec_statement_facts'::regclass;
  if facts_acl_after is distinct from facts_acl then
    raise exception 'postcondition failed: sec_statement_facts ACL changed';
  end if;

  select coalesce(string_agg(
    trigger_row.oid::text
      || ':' || trigger_row.tgenabled::text
      || ':' || trigger_row.tgisinternal::text
      || ':' || trigger_row.tgfoid::text
      || ':' || pg_get_triggerdef(trigger_row.oid),
    ',' order by trigger_row.oid
  ), '')
    into trigger_state_after
  from pg_trigger trigger_row
  where trigger_row.tgrelid in (
    'public.sec_fact_observations'::regclass,
    'public.sec_fact_decisions'::regclass,
    'public.sec_fact_selections'::regclass
  );
  if trigger_state_after is distinct from trigger_state then
    raise exception 'postcondition failed: a trigger changed';
  end if;

  select coalesce(string_agg(
    policy.oid::text
      || ':' || policy.polname
      || ':' || policy.polcmd
      || ':' || policy.polpermissive::text
      || ':' || policy.polroles::text
      || ':' || coalesce(pg_get_expr(policy.polqual, policy.polrelid), '')
      || ':' || coalesce(pg_get_expr(policy.polwithcheck, policy.polrelid), ''),
    ',' order by policy.oid
  ), '')
    into policy_state_after
  from pg_policy policy
  where policy.polrelid in (
    'public.sec_fact_observations'::regclass,
    'public.sec_fact_decisions'::regclass,
    'public.sec_fact_selections'::regclass
  );
  if policy_state_after is distinct from policy_state then
    raise exception 'postcondition failed: a policy changed';
  end if;

  select string_agg(relation.relname || ':' || relation.relrowsecurity::text || ':' || relation.relforcerowsecurity::text, ',' order by relation.relname)
    into rls_state_after
  from pg_class relation
  where relation.oid in (
    'public.sec_fact_observations'::regclass,
    'public.sec_fact_decisions'::regclass,
    'public.sec_fact_selections'::regclass
  );
  if rls_state_after is distinct from rls_state then
    raise exception 'postcondition failed: row-level security flags changed';
  end if;

  select namespace.nspacl::text
    into schema_acl_after
  from pg_namespace namespace
  where namespace.nspname = 'public';
  if schema_acl_after is distinct from schema_acl then
    raise exception 'postcondition failed: public schema ACL changed';
  end if;

  select coalesce(string_agg(
    defaults.oid::text || ':' || defaults.defaclrole::text || ':' || defaults.defaclnamespace::text
      || ':' || defaults.defaclobjtype || ':' || defaults.defaclacl::text,
    ',' order by defaults.oid
  ), '')
    into default_acl_after
  from pg_default_acl defaults;
  if default_acl_after is distinct from default_acl then
    raise exception 'postcondition failed: a default privilege changed';
  end if;
end
$proposal$;
