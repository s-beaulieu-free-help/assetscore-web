-- Read-only privilege trace for the hosted SEC tables.
-- Run one statement at a time. Copy every grid, including an empty grid.
-- A permission error means UNKNOWN. It does not identify the grant.
-- These statements do not change grants, roles, rows, or schema.
-- Default-privilege rows describe grants copied onto a future table at creation.
-- They are not themselves a privilege on a table that already exists.

-- Section 1. Every stored table ACL entry, including the grantor.
-- grantee public is an entry for PUBLIC. A null ACL means no entries were stored.
-- A privilege missing from a table that has other ACL rows is not a stored table grant.
-- That does not prove the role lacks an inherited privilege. Section 8 makes that distinction.
select
  wanted.name as table_name,
  (c.oid is not null) as table_present,
  pg_get_userbyid(c.relowner) as owner_name,
  c.relowner as owner_oid,
  c.relacl is null as acl_is_null,
  acl.grantor as grantor_oid,
  case when acl.grantor is null then null when acl.grantor = 0 then 'public' else pg_get_userbyid(acl.grantor) end as grantor_name,
  acl.grantee as grantee_oid,
  case when acl.grantee is null then null when acl.grantee = 0 then 'public' else pg_get_userbyid(acl.grantee) end as grantee_name,
  acl.privilege_type,
  acl.is_grantable
from (
  values
    ('sec_fact_observations'),
    ('sec_fact_decisions'),
    ('sec_fact_selections'),
    ('sec_statement_facts')
) as wanted(name)
left join pg_class c
  on c.relname = wanted.name
 and c.relnamespace = 'public'::regnamespace
 and c.relkind in ('r', 'p')
left join lateral aclexplode(c.relacl) as acl on true
order by wanted.name, grantee_name, acl.privilege_type, grantor_name;

-- Section 2. Column ACL entries. TRUNCATE cannot appear here. UPDATE can.
select
  wanted.name as table_name,
  (c.oid is not null) as table_present,
  att.attname as column_name,
  acl.grantor as grantor_oid,
  case when acl.grantor is null then null when acl.grantor = 0 then 'public' else pg_get_userbyid(acl.grantor) end as grantor_name,
  acl.grantee as grantee_oid,
  case when acl.grantee is null then null when acl.grantee = 0 then 'public' else pg_get_userbyid(acl.grantee) end as grantee_name,
  acl.privilege_type,
  acl.is_grantable
from (
  values
    ('sec_fact_observations'),
    ('sec_fact_decisions'),
    ('sec_fact_selections'),
    ('sec_statement_facts')
) as wanted(name)
left join pg_class c
  on c.relname = wanted.name
 and c.relnamespace = 'public'::regnamespace
 and c.relkind in ('r', 'p')
left join pg_attribute att
  on att.attrelid = c.oid
 and att.attnum > 0
 and not att.attisdropped
 and att.attacl is not null
left join lateral aclexplode(att.attacl) as acl on true
order by wanted.name, att.attname, grantee_name, acl.privilege_type;

-- Section 3. Attributes of service_role. BYPASSRLS is not a table privilege.
select
  wanted.rolname as role_name,
  (role_row.oid is not null) as role_exists,
  role_row.rolsuper as is_superuser,
  role_row.rolinherit as inherits_by_default,
  role_row.rolcreaterole as can_create_roles,
  role_row.rolbypassrls as bypasses_rls
from (values ('service_role'), ('postgres')) as wanted(rolname)
left join pg_roles role_row on role_row.rolname = wanted.rolname
order by wanted.rolname;

-- Section 4. Direct and indirect memberships starting at service_role.
-- inherit_along_path is true only when every step allows inheritance.
-- set_option without inherit_along_path allows SET ROLE. It does not make the privilege effective.
-- If service_role exists, the depth 0 row is always present. An empty grid means the role is absent or the statement failed.
-- Copy an empty grid. Do not read it as proof that memberships were checked.
with recursive walk as (
  select
    role_row.oid as role_oid,
    role_row.rolname::text as role_name,
    0 as depth,
    true as inherit_along_path,
    null::boolean as set_option,
    null::boolean as admin_option,
    array[role_row.oid] as seen,
    role_row.rolname::text as membership_path
  from pg_roles role_row
  where role_row.rolname = 'service_role'
  union all
  select
    granted.oid,
    granted.rolname::text,
    walk.depth + 1,
    walk.inherit_along_path and membership.inherit_option,
    membership.set_option,
    membership.admin_option,
    walk.seen || granted.oid,
    walk.membership_path || ' -> ' || granted.rolname
  from walk
  join pg_auth_members membership on membership.member = walk.role_oid
  join pg_roles granted on granted.oid = membership.roleid
  where walk.depth < 8
    and not granted.oid = any (walk.seen)
)
select
  role_name,
  depth,
  inherit_along_path,
  set_option,
  admin_option,
  membership_path
from walk
order by depth, membership_path;

-- Section 5. Direct table grants held by service_role or by any role it can reach.
-- Depth 0 is a direct grant to service_role. Depth greater than 0 is a grant to another role.
-- That other role is inherited only when inherit_along_path is true. set_option alone does not inherit it.
-- This statement does not list PUBLIC or roles outside the membership walk. Section 1 lists every table ACL entry.
-- An empty grid means service_role is absent, none of the four tables has a stored ACL for those roles, or the statement failed.
with recursive walk as (
  select
    role_row.oid as role_oid,
    role_row.rolname::text as role_name,
    0 as depth,
    true as inherit_along_path,
    array[role_row.oid] as seen
  from pg_roles role_row
  where role_row.rolname = 'service_role'
  union all
  select
    granted.oid,
    granted.rolname::text,
    walk.depth + 1,
    walk.inherit_along_path and membership.inherit_option,
    walk.seen || granted.oid
  from walk
  join pg_auth_members membership on membership.member = walk.role_oid
  join pg_roles granted on granted.oid = membership.roleid
  where walk.depth < 8
    and not granted.oid = any (walk.seen)
)
select
  c.relname as table_name,
  walk.role_name as grantee_name,
  walk.depth,
  walk.inherit_along_path,
  acl.privilege_type,
  acl.is_grantable,
  acl.grantor as grantor_oid,
  case when acl.grantor = 0 then 'public' else pg_get_userbyid(acl.grantor) end as grantor_name
from walk
join pg_class c
  on c.relnamespace = 'public'::regnamespace
 and c.relkind in ('r', 'p')
 and c.relname in (
   'sec_fact_observations',
   'sec_fact_decisions',
   'sec_fact_selections',
   'sec_statement_facts'
 )
join lateral aclexplode(c.relacl) as acl
  on acl.grantee = walk.role_oid
order by c.relname, walk.depth, walk.role_name, acl.privilege_type;

-- Section 6. Schema ACL on public. This does not grant TRUNCATE on an existing table.
select
  n.nspname::text as schema_name,
  n.nspacl is null as acl_is_null,
  acl.grantor as grantor_oid,
  case when acl.grantor is null then null when acl.grantor = 0 then 'public' else pg_get_userbyid(acl.grantor) end::text as grantor_name,
  acl.grantee as grantee_oid,
  case when acl.grantee is null then null when acl.grantee = 0 then 'public' else pg_get_userbyid(acl.grantee) end::text as grantee_name,
  acl.privilege_type::text as privilege_type,
  acl.is_grantable
from pg_namespace n
left join lateral aclexplode(n.nspacl) as acl on true
where n.nspname = 'public'
order by grantee_name, privilege_type;

-- Section 7. Default table privileges. These are copied when the named role creates a new table.
-- They do not add a privilege to a table that already exists, and they do not identify the grantor of a current ACL entry.
-- A permission error here is UNKNOWN. It does not erase section 6.
select
  coalesce(schema_ns.nspname::text, 'all schemas') as schema_name,
  defaults.defaclrole as creator_oid,
  pg_get_userbyid(defaults.defaclrole)::text as defaults_for_creator,
  defaults.defaclobjtype::text as object_type,
  acl.grantor as grantor_oid,
  case when acl.grantor = 0 then 'public' else pg_get_userbyid(acl.grantor) end::text as grantor_name,
  acl.grantee as grantee_oid,
  case when acl.grantee = 0 then 'public' else pg_get_userbyid(acl.grantee) end::text as grantee_name,
  acl.privilege_type::text as privilege_type,
  acl.is_grantable
from pg_default_acl defaults
left join pg_namespace schema_ns on schema_ns.oid = defaults.defaclnamespace
left join lateral aclexplode(defaults.defaclacl) as acl on true
where defaults.defaclobjtype = 'r'
  and (defaults.defaclnamespace = 0 or defaults.defaclnamespace = 'public'::regnamespace)
order by schema_name, defaults_for_creator, grantee_name, privilege_type;

-- Section 8. Source of each effective privilege for service_role.
-- direct grant means the table ACL names service_role.
-- public grant means the table ACL names PUBLIC.
-- inherited means a role reached with inheritance holds that table privilege.
-- column grant applies to UPDATE, INSERT, or SELECT, never to TRUNCATE.
select
  wanted.name as table_name,
  (c.oid is not null) as table_present,
  (role_row.oid is not null) as role_exists,
  privs.privilege_name,
  case
    when role_row.oid is null or c.oid is null then null
    else has_table_privilege(role_row.oid, c.oid, privs.privilege_name)
  end as effective_privilege,
  exists (
    select 1
    from aclexplode(c.relacl) as acl
    where role_row.oid is not null
      and acl.grantee = role_row.oid
      and acl.privilege_type = privs.privilege_name
  ) as direct_grant,
  exists (
    select 1
    from aclexplode(c.relacl) as acl
    where acl.grantee = 0
      and acl.privilege_type = privs.privilege_name
  ) as public_grant,
  (
    select string_agg(inherited.role_name, ', ' order by inherited.role_name)
    from (
      with recursive walk as (
        select
          member_role.oid as role_oid,
          member_role.rolname::text as role_name,
          0 as depth,
          true as inherit_along_path,
          array[member_role.oid] as seen
        from pg_roles member_role
        where role_row.oid is not null
          and member_role.oid = role_row.oid
        union all
        select
          granted.oid,
          granted.rolname::text,
          walk.depth + 1,
          walk.inherit_along_path and membership.inherit_option,
          walk.seen || granted.oid
        from walk
        join pg_auth_members membership on membership.member = walk.role_oid
        join pg_roles granted on granted.oid = membership.roleid
        where walk.depth < 8
          and not granted.oid = any (walk.seen)
      )
      select walk.role_name
      from walk
      join lateral aclexplode(c.relacl) as acl
        on acl.grantee = walk.role_oid
       and acl.privilege_type = privs.privilege_name
      where walk.depth > 0
        and walk.inherit_along_path
    ) as inherited
  ) as inherited_from,
  exists (
    select 1
    from pg_attribute att
    join lateral aclexplode(att.attacl) as acl on true
    where c.oid is not null
      and role_row.oid is not null
      and att.attrelid = c.oid
      and att.attnum > 0
      and not att.attisdropped
      and acl.grantee in (role_row.oid, 0)
      and acl.privilege_type = privs.privilege_name
  ) as column_or_public_column_grant,
  role_row.rolsuper as is_superuser,
  (c.relowner = role_row.oid) as is_owner,
  case
    when c.oid is null then 'table absent'
    when role_row.oid is null then 'role absent'
    when exists (
      select 1 from aclexplode(c.relacl) as acl
      where acl.grantee = role_row.oid
        and acl.privilege_type = privs.privilege_name
    ) then 'direct grant'
    when exists (
      select 1 from aclexplode(c.relacl) as acl
      where acl.grantee = 0
        and acl.privilege_type = privs.privilege_name
    ) then 'public grant'
    when exists (
      select 1
      from pg_attribute att
      join lateral aclexplode(att.attacl) as acl on true
      where att.attrelid = c.oid
        and att.attnum > 0
        and not att.attisdropped
        and acl.grantee in (role_row.oid, 0)
        and acl.privilege_type = privs.privilege_name
    ) then 'column grant'
    when exists (
      with recursive walk as (
        select
          member_role.oid as role_oid,
          0 as depth,
          true as inherit_along_path,
          array[member_role.oid] as seen
        from pg_roles member_role
        where member_role.oid = role_row.oid
        union all
        select
          granted.oid,
          walk.depth + 1,
          walk.inherit_along_path and membership.inherit_option,
          walk.seen || granted.oid
        from walk
        join pg_auth_members membership on membership.member = walk.role_oid
        join pg_roles granted on granted.oid = membership.roleid
        where walk.depth < 8
          and not granted.oid = any (walk.seen)
      )
      select 1
      from walk
      join lateral aclexplode(c.relacl) as acl
        on acl.grantee = walk.role_oid
       and acl.privilege_type = privs.privilege_name
      where walk.depth > 0
        and walk.inherit_along_path
    ) then 'inherited'
    when role_row.rolsuper then 'superuser'
    when c.relowner = role_row.oid then 'owner'
    when has_table_privilege(role_row.oid, c.oid, privs.privilege_name) then 'effective from an unlisted source'
    else 'no privilege'
  end as privilege_source
from (
  values
    ('sec_fact_observations'),
    ('sec_fact_decisions'),
    ('sec_fact_selections'),
    ('sec_statement_facts')
) as wanted(name)
left join pg_class c
  on c.relname = wanted.name
 and c.relnamespace = 'public'::regnamespace
 and c.relkind in ('r', 'p')
left join pg_roles role_row on role_row.rolname = 'service_role'
cross join (
  values
    ('SELECT'),
    ('INSERT'),
    ('UPDATE'),
    ('DELETE'),
    ('TRUNCATE')
) as privs(privilege_name)
order by wanted.name, privs.privilege_name;
