-- X5.35: read-only review of roles that 20261222193000 would reject or that the
-- repository does not create.
--
-- Subjects: every non-superuser role that is a member of pg_read_all_data or
-- pg_write_all_data by any path, plus every role this repository does not create.
-- For each subject:
--   attributes     login, inherit, bypassrls, replication, createrole, createdb, limit
--   membership     every pg_auth_members row it holds, with the ADMIN, INHERIT and SET
--                  options, and each predefined role it reaches and how
--   privilege      effective privileges (has_*_privilege, which counts inherited
--                  membership) on the SEC fact table, the four authorization tables
--                  and the three restricted functions, and whether row level
--                  security would hide rows from it
--   ownership      how many relations, functions and schemas it owns
-- inventory lists every non-superuser role with its origin.
--
-- One SELECT statement. It reads only the system catalogs and writes nothing.
-- Run it in the SQL editor as postgres. It needs PostgreSQL 16 or later, which
-- records the INHERIT and SET options of each membership.
--
-- status
--   READ       can read rows of the object
--   NO ROWS    holds SELECT, but row level security returns no rows to it
--   WRITE      can change the object, or execute a restricted function
--   none       no access
--   INFO       context
--   UNEXPECTED a role neither this repository, Supabase, nor a recorded project
--              change creates
--   ACCEPTED   membership of pg_read_all_data held by supabase_read_only_user or
--              supabase_etl_admin, the platform read exception in 20261222193000.
--              It still requires no WRITE row for that role.
--   REJECTED   any other membership of pg_read_all_data or pg_write_all_data; the
--              lockdown aborts on it

with recursive
  application(name, origin) as (
    values
      ('anon', 'Supabase API role used by this application'),
      ('authenticated', 'Supabase API role used by this application'),
      ('service_role', 'Supabase API role used by this application'),
      ('sec_ticker_ingest', '20261219010000_sec_ticker_ingest_identity.sql'),
      ('sec_facts_readonly', 'Stage X4.1 read-only role (scripts/sec-fact-x41-provision-readonly.py in the main checkout); not a migration')
  ),
  -- On Supabase, postgres is the project owner role and is not a superuser.
  platform(name) as (
    values ('postgres'), ('authenticator'), ('dashboard_user'), ('pgbouncer'), ('supabase_admin'),
      ('supabase_auth_admin'), ('supabase_storage_admin'), ('supabase_functions_admin'),
      ('supabase_realtime_admin'), ('supabase_replication_admin'), ('supabase_read_only_user'),
      ('supabase_etl_admin'), ('supabase_privileged_role'), ('pgsodium_keyholder'),
      ('pgsodium_keyiduser'), ('pgsodium_keymaker')
  ),
  predefined as (
    select oid, rolname from pg_catalog.pg_roles
    where rolname in ('pg_read_all_data', 'pg_write_all_data', 'pg_execute_server_program',
                      'pg_write_server_files', 'pg_read_server_files', 'pg_monitor', 'pg_signal_backend')
  ),
  ordinary as (
    select r.* from pg_catalog.pg_roles as r where not r.rolsuper and r.oid >= 16384
  ),
  subjects as (
    select o.oid, o.rolname from ordinary as o
    where exists (
        select 1 from predefined as p
        where p.rolname in ('pg_read_all_data', 'pg_write_all_data') and pg_catalog.pg_has_role(o.oid, p.oid, 'MEMBER'))
       or (o.rolname not in (select name from application) and o.rolname not in (select name from platform))
       or o.rolname = 'sec_facts_readonly'
  ),
  -- Membership paths from each subject, with whether every step inherits.
  paths(subject, role, route, inherits, sets) as (
    select m.member, m.roleid, pg_catalog.pg_get_userbyid(m.member) || ' -> ' || pg_catalog.pg_get_userbyid(m.roleid),
      m.inherit_option and (select rolinherit from pg_catalog.pg_roles where oid = m.member), m.set_option
    from pg_catalog.pg_auth_members as m
    where m.member in (select oid from subjects)
    union all
    select p.subject, m.roleid, p.route || ' -> ' || pg_catalog.pg_get_userbyid(m.roleid),
      p.inherits and m.inherit_option, p.sets and m.set_option
    from paths as p
    join pg_catalog.pg_auth_members as m on m.member = p.role
    where pg_catalog.length(p.route) < 400
  ),
  objects(kind, name) as (
    values
      ('table', 'public.sec_statement_facts'),
      ('table', 'public.sec_ticker_ingest_authz'),
      ('table', 'public.sec_ticker_ingest_keys'),
      ('table', 'public.sec_ticker_metric_authz'),
      ('table', 'public.sec_ticker_metric_keys'),
      ('function', 'public.upsert_sec_ticker_facts(text, jsonb)'),
      ('function', 'public.upsert_sec_ticker_metrics(text, jsonb)'),
      ('function', 'public.sec_ticker_ingest_approved_ticker()')
  ),
  access as (
    select s.rolname as subject, o.kind, o.name,
      case when o.kind = 'table' then pg_catalog.to_regclass(o.name)::oid else pg_catalog.to_regprocedure(o.name)::oid end as target,
      r.rolbypassrls
    from subjects as s
    join pg_catalog.pg_roles as r on r.oid = s.oid
    cross join objects as o
  ),
  findings(section, subject, object, status, detail) as (
    select 'attributes', s.rolname, '', 'INFO',
      pg_catalog.format('login %s, inherit %s, bypassrls %s, replication %s, createrole %s, createdb %s, connection limit %s, valid until %s, settings %s',
        r.rolcanlogin, r.rolinherit, r.rolbypassrls, r.rolreplication, r.rolcreaterole, r.rolcreatedb,
        r.rolconnlimit, coalesce(r.rolvaliduntil::text, 'none'), coalesce(r.rolconfig::text, 'none'))
    from subjects as s join pg_catalog.pg_roles as r on r.oid = s.oid
    union all
    select 'membership', pg_catalog.pg_get_userbyid(m.member), pg_catalog.pg_get_userbyid(m.roleid), 'INFO',
      pg_catalog.format('granted by %s; admin %s, inherit %s, set %s',
        pg_catalog.pg_get_userbyid(m.grantor), m.admin_option, m.inherit_option, m.set_option)
    from pg_catalog.pg_auth_members as m
    where m.member in (select oid from subjects)
    union all
    select 'membership path', pg_catalog.pg_get_userbyid(p.subject), d.rolname, 'INFO',
      pg_catalog.format('%s; privileges %s; SET ROLE %s', p.route,
        case when p.inherits then 'inherited' else 'not inherited' end,
        case when p.sets then 'allowed' else 'not allowed' end)
    from paths as p join predefined as d on d.oid = p.role
    union all
    select 'privilege', a.subject, a.name,
      case
        when a.target is null then 'INFO'
        when a.kind = 'function' then case when pg_catalog.has_function_privilege(a.subject, a.target, 'EXECUTE') then 'WRITE' else 'none' end
        when pg_catalog.has_table_privilege(a.subject, a.target, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          or pg_catalog.has_any_column_privilege(a.subject, a.target, 'INSERT, UPDATE, REFERENCES') then 'WRITE'
        when not pg_catalog.has_table_privilege(a.subject, a.target, 'SELECT') then 'none'
        when a.rolbypassrls or not c.relrowsecurity then 'READ'
        when exists (
          select 1 from pg_catalog.pg_policy as pol
          where pol.polrelid = a.target and pol.polcmd in ('r', '*')
            and (pol.polroles = array[0::oid] or exists (
              select 1 from pg_catalog.unnest(pol.polroles) as pr(role) where pg_catalog.pg_has_role(a.subject, pr.role, 'USAGE')))) then 'READ'
        else 'NO ROWS' end,
      case
        when a.target is null then 'object absent'
        when a.kind = 'function' then 'EXECUTE ' || pg_catalog.has_function_privilege(a.subject, a.target, 'EXECUTE')::text
        else pg_catalog.format('SELECT %s, write %s; row level security %s%s; bypassrls %s; policies for it: %s',
          pg_catalog.has_table_privilege(a.subject, a.target, 'SELECT'),
          pg_catalog.has_table_privilege(a.subject, a.target, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'),
          case when c.relrowsecurity then 'on' else 'off' end,
          case when c.relforcerowsecurity then ' (forced)' else '' end,
          a.rolbypassrls,
          coalesce((
            select pg_catalog.string_agg(pol.polname, ', ' order by pol.polname)
            from pg_catalog.pg_policy as pol
            where pol.polrelid = a.target
              and (pol.polroles = array[0::oid] or exists (
                select 1 from pg_catalog.unnest(pol.polroles) as pr(role) where pg_catalog.pg_has_role(a.subject, pr.role, 'USAGE')))), 'none'))
      end
    from access as a
    left join pg_catalog.pg_class as c on c.oid = a.target and a.kind = 'table'
    union all
    select 'privilege', s.rolname, 'SET ROLE ' || d.rolname, 'INFO',
      'can SET ROLE to it, which grants its privileges for the session'
    from subjects as s cross join predefined as d
    where d.rolname in ('pg_read_all_data', 'pg_write_all_data')
      and pg_catalog.pg_has_role(s.oid, d.oid, 'SET')
      and not pg_catalog.pg_has_role(s.oid, d.oid, 'USAGE')
    union all
    select 'read exception', s.rolname, d.rolname,
      case when d.rolname = 'pg_read_all_data' and s.rolname in ('supabase_etl_admin', 'supabase_read_only_user')
        then 'ACCEPTED' else 'REJECTED' end,
      case when d.rolname = 'pg_read_all_data' and s.rolname in ('supabase_etl_admin', 'supabase_read_only_user')
        then 'platform read exception: it may keep this membership and read the SEC tables, including the authorization configuration; it must not write them or execute the restricted functions'
        else 'not covered by the platform read exception; 20261222193000 aborts on this membership' end
    from subjects as s cross join predefined as d
    where d.rolname in ('pg_read_all_data', 'pg_write_all_data')
      and pg_catalog.pg_has_role(s.oid, d.oid, 'MEMBER')
    union all
    select 'ownership', s.rolname, '', 'INFO',
      pg_catalog.format('owns %s relations, %s functions, %s schemas',
        (select pg_catalog.count(*) from pg_catalog.pg_class where relowner = s.oid),
        (select pg_catalog.count(*) from pg_catalog.pg_proc where proowner = s.oid),
        (select pg_catalog.count(*) from pg_catalog.pg_namespace where nspowner = s.oid))
    from subjects as s
    union all
    select 'inventory', o.rolname, '',
      case when o.rolname in (select name from application) or o.rolname in (select name from platform) then 'INFO' else 'UNEXPECTED' end,
      coalesce((select a.origin from application as a where a.name = o.rolname),
               case when o.rolname in (select name from platform) then 'Supabase platform role' end,
               'not created by this repository, Supabase, or a recorded project change')
    from ordinary as o
  )
select section, subject, object, status, detail
from (
  select 0 as part, * from findings
  union all
  select 1, 'summary', 'roles reviewed', '', '', pg_catalog.count(distinct subject)::text from findings where section = 'attributes'
  union all
  select 1, 'summary', 'UNEXPECTED roles', '', '', pg_catalog.count(*)::text from findings where status = 'UNEXPECTED'
  union all
  select 1, 'summary', 'WRITE findings', '', '', pg_catalog.count(*)::text from findings where status = 'WRITE'
  union all
  select 1, 'summary', 'REJECTED memberships', '', '', pg_catalog.count(*)::text from findings where status = 'REJECTED'
  union all
  select 1, 'summary', 'READ findings on authorization tables', '', '',
    pg_catalog.count(*)::text from findings where status = 'READ' and object like 'public.sec_ticker_%'
) as report
order by part, section, subject, object;
