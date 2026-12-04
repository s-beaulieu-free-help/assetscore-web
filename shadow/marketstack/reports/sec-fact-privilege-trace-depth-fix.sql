-- PROPOSED REPLACEMENT. NOT A MIGRATION. NOT AUTHORIZED TO CHANGE GRANTS.
-- Do not use this file instead of sec-fact-privilege-trace.sql.
-- It replaces only sections 4 and 8 of that file.
-- The original file remains the review source.
-- Run section 4 here, then sections 1, 2, 3, 5, 6, and 7 from the original file, then section 8 here.
-- Every statement is a SELECT. Copy every grid. A permission error is UNKNOWN.

-- Section 4. Membership paths, with an explicit stop flag.
-- stopped_at_depth_limit true means at least one path reached depth 8 and was not followed further.
-- inherited_from in section 8 is then incomplete. It is not proof that no inherited privilege exists.
-- An empty grid means service_role is absent or this statement failed. It does not prove the memberships were inspected.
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
  walk.role_name,
  walk.depth,
  walk.inherit_along_path,
  walk.set_option,
  walk.admin_option,
  walk.membership_path,
  exists (
    select 1
    from walk limit_edge
    join pg_auth_members further on further.member = limit_edge.role_oid
    where limit_edge.depth = 8
      and not further.roleid = any (limit_edge.seen)
  ) as stopped_at_depth_limit
from walk
order by walk.depth, walk.membership_path;

-- Section 8. Privilege source, with the same stop flag on every row.
-- direct grant remains the label when a direct ACL entry exists.
-- inherited_from still lists inheriting roles found inside the eight-step walk.
-- If stopped_at_depth_limit is true, a null inherited_from does not prove there is no inherited privilege.
-- If the privilege is effective and no catalog source inside the walk explains it, the label is
-- effective beyond the membership walk. It is not no privilege.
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
  inherited.inherited_from,
  inherited.stopped_at_depth_limit,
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
    when inherited.inherited_from is not null then 'inherited'
    when role_row.rolsuper then 'superuser'
    when c.relowner = role_row.oid then 'owner'
    when inherited.stopped_at_depth_limit
     and has_table_privilege(role_row.oid, c.oid, privs.privilege_name) then 'effective beyond the membership walk'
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
    ('TRUNCATE'),
    ('MAINTAIN')
) as privs(privilege_name)
left join lateral (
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
  select
    (
      select string_agg(distinct holder.role_name, ', ' order by holder.role_name)
      from walk holder
      join lateral aclexplode(c.relacl) as acl
        on acl.grantee = holder.role_oid
       and acl.privilege_type = privs.privilege_name
      where holder.depth > 0
        and holder.inherit_along_path
    ) as inherited_from,
    exists (
      select 1
      from walk limit_edge
      join pg_auth_members further on further.member = limit_edge.role_oid
      where limit_edge.depth = 8
        and not further.roleid = any (limit_edge.seen)
    ) as stopped_at_depth_limit
) as inherited on true
order by wanted.name, privs.privilege_name;
