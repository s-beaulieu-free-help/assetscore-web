-- PROPOSAL ONLY. NOT APPLIED. NOT AUTHORIZED.
-- This file is not in supabase/migrations. Do not run it.
-- The first statement inside the block aborts. The revokes below it do not run until that line is removed after an explicit authorization.
-- One statement keeps the revokes in the same transaction as the checks. A failed check rolls the revokes back.
-- It changes only direct service_role grants on the three versioning tables.
-- It does not use CASCADE, does not change the owner, and does not alter triggers, policies, or sec_statement_facts.
-- It does not change default privileges. Those defaults still apply to a table created later.

do $proposal$
declare
  service_grants text;
  service_role_oid oid;
  postgres_oid oid;
begin
  raise exception 'sec fact privilege correction is not authorized';

  select oid into service_role_oid from pg_roles where rolname = 'service_role';
  select oid into postgres_oid from pg_roles where rolname = 'postgres';
  if service_role_oid is null or postgres_oid is null then
    raise exception 'service_role or postgres is absent';
  end if;

  if to_regclass('public.sec_fact_observations') is null
     or to_regclass('public.sec_fact_decisions') is null
     or to_regclass('public.sec_fact_selections') is null then
    raise exception 'a versioning table is absent';
  end if;
  if to_regclass('public.sec_fact_conflicts') is not null then
    raise exception 'sec_fact_conflicts is present; this proposal does not describe that state';
  end if;

  if exists (
    select 1
    from pg_class relation
    where relation.relnamespace = 'public'::regnamespace
      and relation.relname in ('sec_fact_observations', 'sec_fact_decisions', 'sec_fact_selections')
      and relation.relowner <> postgres_oid
  ) then
    raise exception 'a versioning table is not owned by postgres';
  end if;

  if exists (
    select 1
    from pg_class relation
    join lateral aclexplode(relation.relacl) as acl on true
    where relation.relnamespace = 'public'::regnamespace
      and relation.relname in ('sec_fact_observations', 'sec_fact_decisions', 'sec_fact_selections')
      and (
        acl.grantee = 0
        or acl.grantee not in (postgres_oid, service_role_oid)
        or acl.is_grantable
        or (acl.grantee = service_role_oid and acl.grantor <> postgres_oid)
      )
  ) then
    raise exception 'a versioning ACL has a public grant, another grantee, a grant option, or a service_role grantor other than postgres';
  end if;

  select string_agg(relation.relname || '=' || grants.privilege_list, ' | ' order by relation.relname)
    into service_grants
  from pg_class relation
  join lateral (
    select coalesce(string_agg(acl.privilege_type, ',' order by acl.privilege_type), '') as privilege_list
    from aclexplode(relation.relacl) as acl
    where acl.grantee = service_role_oid
  ) as grants on true
  where relation.relnamespace = 'public'::regnamespace
    and relation.relname in ('sec_fact_observations', 'sec_fact_decisions', 'sec_fact_selections');

  if service_grants is distinct from
    'sec_fact_decisions=INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE | sec_fact_observations=INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE | sec_fact_selections=INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE'
  then
    raise exception 'service_role grants differ from the audited state: %', service_grants;
  end if;

  revoke maintain, references, trigger, truncate
    on table public.sec_fact_observations, public.sec_fact_decisions, public.sec_fact_selections
    from service_role;
  revoke update on table public.sec_fact_selections from service_role;

  select string_agg(relation.relname || '=' || grants.privilege_list, ' | ' order by relation.relname)
    into service_grants
  from pg_class relation
  join lateral (
    select coalesce(string_agg(acl.privilege_type, ',' order by acl.privilege_type), '') as privilege_list
    from aclexplode(relation.relacl) as acl
    where acl.grantee = service_role_oid
  ) as grants on true
  where relation.relnamespace = 'public'::regnamespace
    and relation.relname in ('sec_fact_observations', 'sec_fact_decisions', 'sec_fact_selections');

  if service_grants is distinct from
    'sec_fact_decisions=INSERT,SELECT | sec_fact_observations=INSERT,SELECT | sec_fact_selections=INSERT,SELECT'
  then
    raise exception 'post-check failed; service_role grants are %', service_grants;
  end if;

  if exists (
    select 1
    from pg_class relation
    where relation.relnamespace = 'public'::regnamespace
      and relation.relname in ('sec_fact_observations', 'sec_fact_decisions', 'sec_fact_selections')
      and relation.relowner <> postgres_oid
  ) then
    raise exception 'post-check failed; ownership changed';
  end if;
end
$proposal$;

-- Read-only checks to run after an authorized execution. Do not run them as a substitute for the block above.
-- select relation.relname, pg_get_userbyid(relation.relowner) as owner_name,
--        acl.privilege_type,
--        case when acl.grantee = 0 then 'public' else pg_get_userbyid(acl.grantee) end as grantee_name,
--        case when acl.grantor = 0 then 'public' else pg_get_userbyid(acl.grantor) end as grantor_name,
--        acl.is_grantable
-- from pg_class relation
-- left join lateral aclexplode(relation.relacl) as acl on true
-- where relation.relnamespace = 'public'::regnamespace
--   and relation.relname in ('sec_fact_observations', 'sec_fact_decisions', 'sec_fact_selections')
-- order by relation.relname, grantee_name, acl.privilege_type;
--
-- select has_table_privilege('service_role', 'public.sec_fact_observations', 'TRUNCATE') as observations_truncate,
--        has_table_privilege('service_role', 'public.sec_fact_selections', 'UPDATE') as selections_update,
--        has_table_privilege('service_role', 'public.sec_fact_observations', 'SELECT') as observations_select,
--        has_table_privilege('service_role', 'public.sec_fact_observations', 'INSERT') as observations_insert;
