-- X5.35 sec_statement_facts write lockdown: read-only verification.
--
-- One SELECT statement. It reads only the system catalogs, has_*_privilege and
-- pg_has_role, and one row count through query_to_xml. It writes nothing and
-- changes no privilege, role, setting or row.
-- Run it as the table owner (postgres on Supabase) in the SQL editor, once before
-- the lockdown migration and once after it.
--
-- Each row is one finding:
--   check            what was examined
--   subject          the role, object or setting it concerns
--   detail           what was found
--   before_lockdown  how to read it before the migration:
--                      NO-GO     the migration would abort, or the finding needs a separate decision first
--                      expected  the gap the migration closes
--                      review    a person must judge it; the migration does not check it
--                      info      context
--   after_lockdown   how to read it after the migration: NO-GO, review or info.
-- The last two rows count NO-GO findings for each column. GO requires zero.
--
-- Order: run it first. 'definer fix' rows must read info in before_lockdown, or
-- 20261222192500 would abort. Until that migration is applied, its seven functions
-- also appear as 'definer in public' NO-GO rows. After applying it, run this again:
-- before_lockdown must then count zero before 20261222193000 is applied. After that,
-- run it a third time: after_lockdown must count zero.
--
-- Platform read exception: supabase_read_only_user and supabase_etl_admin may stay
-- members of pg_read_all_data. 'platform read' rows report what they can read,
-- including the authorization configuration. Every write, EXECUTE and ACL check
-- still applies to them. Any other member of pg_read_all_data is NO-GO.
-- 'reviewed definer' rows compare the five production definers outside this
-- release, and the auth.uid() that complete_portfolio calls, with their pinned
-- review. A difference is NO-GO; the migration aborts on it.

with recursive
  facts as (
    select pg_catalog.to_regclass('public.sec_statement_facts')::oid as oid
  ),
  owner_role as (
    select c.relowner as oid from pg_catalog.pg_class as c join facts on c.oid = facts.oid
  ),
  ingest as (
    select r.oid from pg_catalog.pg_roles as r where r.rolname = 'sec_ticker_ingest'
  ),
  privileged as (
    select r.oid from pg_catalog.pg_roles as r
    where r.rolsuper or r.oid = (select oid from owner_role)
  ),
  ordinary as (
    select r.oid, r.rolname::text as name
    from pg_catalog.pg_roles as r
    where not r.rolsuper and r.oid <> coalesce((select oid from owner_role), 0) and r.oid >= 16384
  ),
  subjects as (
    select name from ordinary
    union all
    select 'public'
  ),
  authz as (
    select n as name, pg_catalog.to_regclass(n)::oid as oid
    from pg_catalog.unnest(array[
      'public.sec_ticker_ingest_authz', 'public.sec_ticker_ingest_keys',
      'public.sec_ticker_metric_authz', 'public.sec_ticker_metric_keys'
    ]) as n
  ),
  restricted as (
    select n as name, pg_catalog.to_regprocedure(n)::oid as oid
    from pg_catalog.unnest(array[
      'public.upsert_sec_ticker_facts(text, jsonb)',
      'public.upsert_sec_ticker_metrics(text, jsonb)',
      'public.sec_ticker_ingest_approved_ticker()'
    ]) as n
  ),
  reviewed as (
    select pg_catalog.unnest(array[
      'acquire_on_demand_lease', 'commit_on_demand_cache',
      'configure_marketstack_quota_period', 'delete_own_account',
      'expire_on_demand_fundamentals', 'finalize_marketstack_quota',
      'has_pro_access', 'increment_daily_count', 'mark_on_demand_refresh_failed',
      'read_marketstack_quota_period', 'read_marketstack_quota_usage',
      'read_marketstack_quota_usage_for_period', 'read_on_demand_cache',
      'reconcile_marketstack_provider_usage', 'reconcile_marketstack_quota',
      'record_stock_evaluation', 'reject_without_pro', 'release_on_demand_lease',
      'renew_on_demand_lease', 'reserve_marketstack_quota',
      'start_trial_on_email_confirm', 'stock_reviews_apply_moderation',
      'x527_lane_limit', 'x527_lane_used', 'x528_ensure_period',
      'x528_period_bounds', 'x528_period_key'
    ]::name[]) as proname
  ),
  platform_readers(name) as (
    values ('supabase_etl_admin'), ('supabase_read_only_user')
  ),
  -- Signature, normalized body md5, language, setting and EXECUTE holders besides
  -- the owner, as pinned in 20261222193000.
  pinned_definers(name, body_md5, language, setting, executors) as (
    values
      ('public.complete_portfolio(uuid)', 'a8a973bf1130a731852bb09dc0ba0333', 'plpgsql', 'search_path=public', array['authenticated']),
      ('public.handle_new_user()', 'a013b14af11ed2bc7797af999026d0c8', 'plpgsql', 'search_path=public', array['PUBLIC']),
      ('public.portfolio_history_job_holdings()', 'bc6be72c1e4c35dd22c37e0cc91077bd', 'sql', 'search_path=pg_catalog', array['service_role']),
      ('public.portfolio_history_job_portfolios()', '08f38e27e4814418ab6c0a3c8227947a', 'sql', 'search_path=pg_catalog', array['service_role']),
      ('public.publish_portfolio_history_snapshot(jsonb, jsonb)', 'a24fc1ba64c4d63b0192190ee95a7339', 'plpgsql', 'search_path=pg_catalog', array['service_role'])
  ),
  pinned as (
    select d.name, p.oid, exe.holders,
      pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) as body_md5,
      nullif(pg_catalog.concat_ws('; ',
        case when pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) <> d.body_md5
          then 'the body changed' end,
        case when p.proowner is distinct from (select oid from owner_role)
          then pg_catalog.format('it is owned by %s', pg_catalog.pg_get_userbyid(p.proowner)) end,
        case when l.lanname <> d.language then pg_catalog.format('its language is %s', l.lanname) end,
        case when not p.prosecdef then 'it is no longer SECURITY DEFINER' end,
        case when p.proconfig is distinct from array[d.setting]
          then pg_catalog.format('its settings are %s', coalesce(p.proconfig::text, 'empty')) end,
        case when not (exe.holders @> d.executors and exe.holders <@ d.executors)
          then pg_catalog.format('EXECUTE is held by %s', coalesce(nullif(pg_catalog.array_to_string(exe.holders, ', '), ''), 'the owner only')) end,
        case when exe.grantable then 'EXECUTE is held with grant option' end
      ), '') as problem
    from pinned_definers as d
    join pg_catalog.pg_proc as p on p.oid = pg_catalog.to_regprocedure(d.name)
    join pg_catalog.pg_language as l on l.oid = p.prolang
    cross join lateral (
      select
        coalesce(pg_catalog.array_agg(distinct case when a.grantee = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(a.grantee)::text end)
          filter (where a.grantee <> p.proowner), array[]::text[]) as holders,
        coalesce(pg_catalog.bool_or(a.is_grantable) filter (where a.grantee <> p.proowner), false) as grantable
      from pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) as a
      where a.privilege_type = 'EXECUTE'
    ) as exe
  ),
  -- Signature, normalized body md5 and pre-fix setting, as in 20261222192500.
  definer_fix(name, body_md5, setting) as (
    values
      ('public.delete_own_account()', 'c33f96070fff2b95e9b2512153af364d', 'search_path=public, auth'),
      ('public.has_pro_access(uuid)', 'a80f4fb111e8319efd4a0dc8c215a40e', 'search_path=public'),
      ('public.increment_daily_count(date, text)', 'f8b102478f64e452cbe1cf1fe3f154b2', 'search_path=public'),
      ('public.record_stock_evaluation(text)', 'e3a96b0f90b44413d063f4a1e2a2bc81', 'search_path=public'),
      ('public.reject_without_pro()', '007a5ab3b73bbf41d60895557588b42e', 'search_path=public'),
      ('public.start_trial_on_email_confirm()', 'e50a62d61efd6f5d8bc1dfd74bdbe2ac', 'search_path=public'),
      ('public.stock_reviews_apply_moderation()', '075dd3bb7d0cf029f09b7a3f68e7cc87', 'search_path=public')
  ),
  schema_owner as (
    select case
      when n.nspowner = pg_catalog.to_regrole('pg_database_owner')
        then (select d.datdba from pg_catalog.pg_database as d where d.datname = pg_catalog.current_database())
      else n.nspowner end as oid
    from pg_catalog.pg_namespace as n where n.nspname = 'public'
  ),
  membership_targets as (
    select oid from privileged
    union select oid from schema_owner
    union select oid from ingest
    union select r.oid from pg_catalog.pg_roles as r
    where r.rolname in ('pg_write_all_data', 'pg_read_all_data', 'pg_execute_server_program', 'pg_write_server_files')
  ),
  dependents(relid) as (
    select oid from facts
    union
    select r.ev_class
    from dependents as parent
    join pg_catalog.pg_depend as d
      on d.refclassid = 'pg_catalog.pg_class'::regclass
     and d.refobjid = parent.relid
     and d.classid = 'pg_catalog.pg_rewrite'::regclass
    join pg_catalog.pg_rewrite as r on r.oid = d.objid
    where r.ev_class <> parent.relid
  ),
  findings(check_name, subject, detail, before_lockdown, after_lockdown) as (
    -- Context.
    select 'server', 'version', pg_catalog.current_setting('server_version'), 'info', 'info'
    union all
    select 'server', 'session', pg_catalog.format('current_user %s, superuser %s, table owner %s',
        current_user,
        (select r.rolsuper from pg_catalog.pg_roles as r where r.rolname = current_user),
        (select pg_catalog.pg_get_userbyid(oid) from owner_role)),
      'info', 'info'
    union all
    select 'server', 'ordinary roles', pg_catalog.string_agg(name, ', ' order by name), 'info', 'info' from ordinary
    union all
    select 'session', current_user::text,
      'neither the sec_statement_facts owner nor a superuser; run this as the role that will apply the migrations, which must be one of those',
      'NO-GO', 'NO-GO'
    where not exists (
      select 1 from pg_catalog.pg_roles as r
      where r.rolname = current_user and (r.oid = (select oid from owner_role) or r.rolsuper))

    -- Required objects.
    union all
    select 'object', 'public.sec_statement_facts', 'missing', 'NO-GO', 'NO-GO' from facts where oid is null
    union all
    select 'object', name, 'missing', 'NO-GO', 'NO-GO' from authz where oid is null
    union all
    select 'object', name, 'missing', 'NO-GO', 'NO-GO' from restricted where oid is null
    union all
    select 'object', 'role sec_ticker_ingest', 'missing', 'NO-GO', 'NO-GO' where not exists (select 1 from ingest)

    -- Ownership and the restricted identity.
    union all
    select 'ownership', a.name, 'owned by ' || pg_catalog.pg_get_userbyid(c.relowner) || ', not the sec_statement_facts owner', 'NO-GO', 'NO-GO'
    from authz as a join pg_catalog.pg_class as c on c.oid = a.oid
    where c.relowner <> (select oid from owner_role)
    union all
    select 'ownership', f.name, 'owned by ' || pg_catalog.pg_get_userbyid(p.proowner) || ', not the sec_statement_facts owner', 'NO-GO', 'NO-GO'
    from restricted as f join pg_catalog.pg_proc as p on p.oid = f.oid
    where p.proowner <> (select oid from owner_role)
    union all
    select 'ownership', 'schema public', 'resolved owner ' || pg_catalog.pg_get_userbyid(oid) || ' is neither the table owner nor a superuser', 'NO-GO', 'NO-GO'
    from schema_owner where oid not in (select oid from privileged)
    union all
    select 'ingest identity', 'sec_ticker_ingest', 'has an attribute outside the approved restricted configuration', 'NO-GO', 'NO-GO'
    from pg_catalog.pg_roles as r
    where r.rolname = 'sec_ticker_ingest'
      and (r.rolsuper or r.rolcreatedb or r.rolcreaterole or r.rolinherit or r.rolreplication or r.rolbypassrls
           or r.oid = (select oid from owner_role))

    -- Capabilities REVOKE cannot remove. The migration aborts on each of these.
    union all
    select 'membership', o.name, 'member of ' || pg_catalog.pg_get_userbyid(t.oid), 'NO-GO', 'NO-GO'
    from ordinary as o cross join membership_targets as t
    where o.oid <> t.oid and pg_catalog.pg_has_role(o.oid, t.oid, 'MEMBER')
      and not (o.name in (select name from platform_readers) and t.oid = pg_catalog.to_regrole('pg_read_all_data'))
    union all
    select 'platform read', o.name,
      'member of pg_read_all_data under the platform read exception; reads sec_statement_facts'
        || coalesce(' and ' || (select pg_catalog.string_agg(a.name, ', ' order by a.name) from authz as a
                                where a.oid is not null and pg_catalog.has_table_privilege(o.oid, a.oid, 'SELECT')), '')
        || '. The authorization configuration is not confidential from it',
      'info', 'info'
    from ordinary as o
    where o.name in (select name from platform_readers)
      and pg_catalog.pg_has_role(o.oid, 'pg_read_all_data', 'USAGE')
    union all
    select 'createrole', o.name, 'CREATEROLE on PostgreSQL 15 or earlier can grant itself any non-superuser role', 'NO-GO', 'NO-GO'
    from ordinary as o join pg_catalog.pg_roles as r on r.oid = o.oid
    where r.rolcreaterole and pg_catalog.current_setting('server_version_num')::integer < 160000
    union all
    select 'createrole', o.name, 'CREATEROLE; on PostgreSQL 16 and later it administers only roles it has ADMIN on, which the membership check covers', 'info', 'info'
    from ordinary as o join pg_catalog.pg_roles as r on r.oid = o.oid
    where r.rolcreaterole and pg_catalog.current_setting('server_version_num')::integer >= 160000

    -- Effective privileges on sec_statement_facts, including inherited ones.
    union all
    select 'facts write', s.name, pg_catalog.string_agg(p.privilege, ', ' order by p.privilege), 'expected', 'NO-GO'
    from subjects as s
    cross join pg_catalog.unnest(array['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as p(privilege)
    where pg_catalog.has_table_privilege(s.name, (select oid from facts), p.privilege)
    group by s.name
    union all
    select 'facts column write', s.name, 'column-level ' || pg_catalog.string_agg(p.privilege, ', ' order by p.privilege), 'expected', 'NO-GO'
    from subjects as s
    cross join pg_catalog.unnest(array['INSERT', 'UPDATE', 'REFERENCES']) as p(privilege)
    where pg_catalog.has_any_column_privilege(s.name, (select oid from facts), p.privilege)
      and not pg_catalog.has_table_privilege(s.name, (select oid from facts), p.privilege)
    group by s.name
    union all
    select 'facts ACL', pg_catalog.format('%s%s', case when a.grantee = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(a.grantee) end, coalesce(' on column ' || a.attname, '')),
      pg_catalog.format('%s granted by %s%s', a.privilege_type, pg_catalog.pg_get_userbyid(a.grantor), case when a.is_grantable then ' with grant option' else '' end),
      'expected', 'NO-GO'
    from (
      select null::name as attname, x.* from pg_catalog.pg_class as c cross join lateral pg_catalog.aclexplode(c.relacl) as x
      where c.oid = (select oid from facts)
      union all
      select att.attname, x.* from pg_catalog.pg_attribute as att cross join lateral pg_catalog.aclexplode(att.attacl) as x
      where att.attrelid = (select oid from facts) and att.attnum > 0 and not att.attisdropped
    ) as a(attname, grantor, grantee, privilege_type, is_grantable)
    where a.grantee <> (select oid from owner_role)
      and (a.privilege_type <> 'SELECT' or a.is_grantable or a.grantor <> (select oid from owner_role))
    -- The lockdown keeps only SELECT granted by the owner; CASCADE removes the rest.
    union all
    select 'facts read', r.rolname::text,
      'no SELECT on sec_statement_facts granted by the table owner to it, to a role it inherits, or to PUBLIC; it would have no SELECT after the lockdown',
      'NO-GO', 'NO-GO'
    from pg_catalog.pg_roles as r
    where r.rolname in ('service_role', 'sec_ticker_ingest')
      and (select oid from facts) is not null
      and not exists (
        select 1 from pg_catalog.pg_class as c cross join lateral pg_catalog.aclexplode(c.relacl) as a
        where c.oid = (select oid from facts) and a.privilege_type = 'SELECT'
          and a.grantor = (select oid from owner_role)
          and (a.grantee = 0 or pg_catalog.pg_has_role(r.oid, a.grantee, 'USAGE')))

    -- Authorization tables.
    union all
    select 'authz access', s.name, 'can access ' || a.name, 'expected', 'NO-GO'
    from subjects as s cross join authz as a
    where a.oid is not null
      and (pg_catalog.has_table_privilege(s.name, a.oid, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
           or pg_catalog.has_any_column_privilege(s.name, a.oid, 'INSERT, UPDATE, REFERENCES')
           or (not case when s.name in (select name from platform_readers)
                        then pg_catalog.pg_has_role(s.name, 'pg_read_all_data', 'USAGE') else false end
               and (pg_catalog.has_table_privilege(s.name, a.oid, 'SELECT')
                    or pg_catalog.has_any_column_privilege(s.name, a.oid, 'SELECT'))))
    union all
    select 'authz ACL', pg_catalog.format('%s%s', case when x.grantee = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(x.grantee) end, coalesce(' on ' || x.target, '')),
      pg_catalog.format('%s on %s granted by %s', x.privilege_type, x.relation, pg_catalog.pg_get_userbyid(x.grantor)),
      'expected', 'NO-GO'
    from (
      select a.name as relation, null::text as target, e.* from authz as a
      join pg_catalog.pg_class as c on c.oid = a.oid cross join lateral pg_catalog.aclexplode(c.relacl) as e
      union all
      select a.name, 'column ' || att.attname, e.* from authz as a
      join pg_catalog.pg_attribute as att on att.attrelid = a.oid and att.attnum > 0 and not att.attisdropped
      cross join lateral pg_catalog.aclexplode(att.attacl) as e
    ) as x(relation, target, grantor, grantee, privilege_type, is_grantable)
    where x.grantee <> (select oid from owner_role)

    -- Restricted functions.
    union all
    select 'function EXECUTE', s.name, 'can execute ' || f.name, 'expected', 'NO-GO'
    from subjects as s cross join restricted as f
    where f.oid is not null and s.name <> 'sec_ticker_ingest'
      and pg_catalog.has_function_privilege(s.name, f.oid, 'EXECUTE')
    union all
    select 'function EXECUTE', 'sec_ticker_ingest',
      'no EXECUTE on ' || f.name || ' granted directly by the table owner; the lockdown keeps only that grant', 'NO-GO', 'NO-GO'
    from restricted as f join pg_catalog.pg_proc as p on p.oid = f.oid
    where exists (select 1 from ingest)
      and not exists (
        select 1 from pg_catalog.aclexplode(p.proacl) as a
        where a.privilege_type = 'EXECUTE' and a.grantee = (select oid from ingest)
          and a.grantor = (select oid from owner_role))
    union all
    select 'function config', f.name, 'not SECURITY DEFINER with search_path '''' owned by the table owner', 'NO-GO', 'NO-GO'
    from restricted as f join pg_catalog.pg_proc as p on p.oid = f.oid
    where not (p.prosecdef and p.proowner = (select oid from owner_role)
               and coalesce(p.proconfig @> array['search_path=""'], false))

    -- Ingestion keeps working.
    union all
    select 'ingestion', a.name, 'the table owner cannot read it', 'NO-GO', 'NO-GO'
    from authz as a
    where a.oid is not null and not pg_catalog.has_table_privilege((select oid from owner_role), a.oid, 'SELECT')
    union all
    select 'ingestion', 'table owner', 'cannot ' || p.privilege || ' sec_statement_facts', 'NO-GO', 'NO-GO'
    from pg_catalog.unnest(array['SELECT', 'INSERT', 'UPDATE']) as p(privilege)
    where not pg_catalog.has_table_privilege((select oid from owner_role), (select oid from facts), p.privilege)
    union all
    select 'ingestion', c.oid::regclass::text, 'FORCE ROW LEVEL SECURITY would filter the restricted writers', 'NO-GO', 'NO-GO'
    from pg_catalog.pg_class as c
    where (c.oid = (select oid from facts) or c.oid in (select oid from authz)) and c.relforcerowsecurity

    -- Indirect write paths.
    union all
    select 'structure', 'sec_statement_facts', 'not an ordinary unpartitioned table outside any inheritance tree', 'NO-GO', 'NO-GO'
    from pg_catalog.pg_class as c
    where c.oid = (select oid from facts)
      and (c.relkind <> 'r' or c.relispartition
           or exists (select 1 from pg_catalog.pg_inherits as i where i.inhrelid = c.oid or i.inhparent = c.oid))
    union all
    select 'rule', r.rulename::text, 'rule on sec_statement_facts', 'NO-GO', 'NO-GO'
    from pg_catalog.pg_rewrite as r where r.ev_class = (select oid from facts)
    union all
    select 'trigger', t.tgname::text, pg_catalog.format('calls %s owned by %s', t.tgfoid::regprocedure, pg_catalog.pg_get_userbyid(p.proowner)), 'NO-GO', 'NO-GO'
    from pg_catalog.pg_trigger as t join pg_catalog.pg_proc as p on p.oid = t.tgfoid
    where t.tgrelid = (select oid from facts) and not t.tgisinternal
      and not (t.tgname = 'sec_statement_facts_keep_newer'
               and t.tgfoid = pg_catalog.to_regprocedure('public.keep_newer_sec_fact()')
               and p.proowner in (select oid from privileged))
    union all
    select 'foreign key', con.conname::text, 'changes sec_statement_facts when ' || con.confrelid::regclass::text || ' changes', 'NO-GO', 'NO-GO'
    from pg_catalog.pg_constraint as con
    where con.conrelid = (select oid from facts) and con.contype = 'f'
      and (con.confupdtype not in ('a', 'r') or con.confdeltype not in ('a', 'r'))
    union all
    select 'dependency owner', pg_catalog.pg_describe_object(d.classid, d.objid, d.objsubid),
      pg_catalog.format('depends on %s owned by %s', pg_catalog.pg_describe_object(d.refclassid, d.refobjid, 0), pg_catalog.pg_get_userbyid(dep.owner)),
      'NO-GO', 'NO-GO'
    from pg_catalog.pg_depend as d
    cross join lateral (
      select p.proowner as owner from pg_catalog.pg_proc as p where d.refclassid = 'pg_catalog.pg_proc'::regclass and p.oid = d.refobjid
      union all
      select ty.typowner from pg_catalog.pg_type as ty where d.refclassid = 'pg_catalog.pg_type'::regclass and ty.oid = d.refobjid
      union all
      select op.oprowner from pg_catalog.pg_operator as op where d.refclassid = 'pg_catalog.pg_operator'::regclass and op.oid = d.refobjid
    ) as dep
    where (
        (d.classid = 'pg_catalog.pg_class'::regclass
         and (d.objid = (select oid from facts)
              or d.objid in (select indexrelid from pg_catalog.pg_index where indrelid = (select oid from facts))))
        or (d.classid = 'pg_catalog.pg_attrdef'::regclass
            and d.objid in (select oid from pg_catalog.pg_attrdef where adrelid = (select oid from facts)))
        or (d.classid = 'pg_catalog.pg_constraint'::regclass
            and d.objid in (select oid from pg_catalog.pg_constraint where conrelid = (select oid from facts)))
        or (d.classid = 'pg_catalog.pg_trigger'::regclass
            and d.objid in (select oid from pg_catalog.pg_trigger where tgrelid = (select oid from facts)))
      )
      and dep.owner not in (select oid from privileged)
    union all
    select 'dependent relation', dep.relid::regclass::text, s.name || ' can write it, and it reads sec_statement_facts', 'NO-GO', 'NO-GO'
    from dependents as dep cross join subjects as s
    where dep.relid <> (select oid from facts)
      and (pg_catalog.has_table_privilege(s.name, dep.relid, 'INSERT, UPDATE, DELETE, TRUNCATE')
           or pg_catalog.has_any_column_privilege(s.name, dep.relid, 'INSERT, UPDATE'))

    -- SECURITY DEFINER functions owned by a role that can write sec_statement_facts.
    union all
    select 'definer in public', p.oid::regprocedure::text,
      pg_catalog.format('owner %s; %s', pg_catalog.pg_get_userbyid(p.proowner), reason.text), 'NO-GO', 'NO-GO'
    from pg_catalog.pg_proc as p
    cross join lateral (
      select case
        when p.proname not in (select proname from reviewed) and p.oid not in (select oid from pinned) then 'not in the reviewed list'
        when p.prosrc ~* 'sec_statement_facts|sec_ticker_(ingest|metric)_(authz|keys)|\mexecute\M' then 'references the SEC tables or runs dynamic SQL'
        when not exists (select 1 from pg_catalog.unnest(p.proconfig) as c(v) where c.v like 'search_path=%') then 'does not set search_path'
        else (
          select pg_catalog.format('search_path schema %s %s', e.entry,
            case when pg_catalog.to_regnamespace(e.entry) is null then 'does not exist' else 'allows CREATE by an ordinary role' end)
          from pg_catalog.unnest(p.proconfig) as c(v)
          cross join lateral pg_catalog.regexp_split_to_table(pg_catalog.substr(c.v, 13), '\s*,\s*') as raw(entry)
          cross join lateral (select pg_catalog.btrim(raw.entry, '"') as entry) as e
          where c.v like 'search_path=%' and e.entry not in ('', 'pg_catalog', 'pg_temp')
            and (pg_catalog.to_regnamespace(e.entry) is null
                 or exists (select 1 from subjects as s where pg_catalog.has_schema_privilege(s.name, pg_catalog.to_regnamespace(e.entry), 'CREATE')))
          limit 1
        )
      end as text
    ) as reason
    where p.pronamespace = 'public'::regnamespace and p.prosecdef
      and p.oid not in (select oid from restricted where oid is not null)
      and p.proowner in (select oid from privileged)
      and exists (select 1 from subjects as s where pg_catalog.has_function_privilege(s.name, p.oid, 'EXECUTE'))
      and reason.text is not null
    union all
    select 'reviewed definer', d.name,
      case when p.oid is null then 'absent; nothing to review'
           when p.problem is null then pg_catalog.format('matches its review: body md5 %s, %s, EXECUTE held by %s besides the owner',
             p.body_md5, d.setting, pg_catalog.array_to_string(p.holders, ', '))
           else p.problem end,
      case when p.problem is null then 'info' else 'NO-GO' end,
      case when p.problem is null then 'info' else 'NO-GO' end
    from pinned_definers as d
    left join pinned as p on p.name = d.name
    union all
    select 'reviewed definer', 'auth.uid()',
      case when p.oid is null then 'missing; complete_portfolio(uuid) calls it'
           when problem.text is null then 'matches its review: SQL, SECURITY INVOKER, no settings; called by complete_portfolio(uuid); owner '
             || pg_catalog.pg_get_userbyid(p.proowner) || ', which can replace it'
           else problem.text end,
      case when p.oid is not null and problem.text is null then 'info' else 'NO-GO' end,
      case when p.oid is not null and problem.text is null then 'info' else 'NO-GO' end
    from (select pg_catalog.to_regprocedure('auth.uid()') as oid) as callee
    left join pg_catalog.pg_proc as p on p.oid = callee.oid
    left join pg_catalog.pg_language as l on l.oid = p.prolang
    left join lateral (
      select nullif(pg_catalog.concat_ws('; ',
        case when pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) <> 'db2b6d31e36d695ba320257775be8b8a'
          then 'the body changed' end,
        case when l.lanname <> 'sql' then pg_catalog.format('its language is %s', l.lanname) end,
        case when p.prosecdef then 'it is SECURITY DEFINER' end,
        case when p.proconfig is not null then pg_catalog.format('its settings are %s', p.proconfig::text) end
      ), '') as text
      where p.oid is not null
    ) as problem on true
    where pg_catalog.to_regprocedure('public.complete_portfolio(uuid)') is not null
    union all
    select 'definer fix', f.name,
      case
        when p.oid is null then 'missing; 20261222192500 would abort'
        when not p.prosecdef then 'not SECURITY DEFINER; 20261222192500 would abort'
        when pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) <> f.body_md5
          then 'body differs from the reviewed version; 20261222192500 would abort'
        when p.proconfig = array['search_path=""'] then 'reviewed body; search_path '''' (20261222192500 applied)'
        when p.proconfig = array[f.setting] then pg_catalog.format('reviewed body; %s, which 20261222192500 replaces with ''''', f.setting)
        else pg_catalog.format('unexpected settings %s; 20261222192500 would abort', p.proconfig)
      end,
      case
        when p.oid is not null and p.prosecdef
         and pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) = f.body_md5
         and (p.proconfig = array['search_path=""'] or p.proconfig = array[f.setting])
          then 'info' else 'NO-GO' end,
      case when p.proconfig = array['search_path=""'] then 'info' else 'NO-GO' end
    from definer_fix as f
    left join pg_catalog.pg_proc as p on p.oid = pg_catalog.to_regprocedure(f.name)
    union all
    select 'definer fix owner', f.name,
      pg_catalog.format('owned by %s; %s cannot alter it, so 20261222192500 would abort', pg_catalog.pg_get_userbyid(p.proowner), current_user),
      'NO-GO', 'NO-GO'
    from definer_fix as f
    join pg_catalog.pg_proc as p on p.oid = pg_catalog.to_regprocedure(f.name)
    where p.proconfig is distinct from array['search_path=""']
      and not exists (select 1 from pg_catalog.pg_roles as r where r.rolname = current_user and r.rolsuper)
      and not pg_catalog.pg_has_role(current_user, p.proowner, 'USAGE')
    union all
    select 'definer outside public', p.oid::regprocedure::text,
      pg_catalog.format('owner %s; executable by an ordinary role; platform-managed functions sit inside the administrative boundary', pg_catalog.pg_get_userbyid(p.proowner)),
      'review', 'review'
    from pg_catalog.pg_proc as p
    join pg_catalog.pg_namespace as n on n.oid = p.pronamespace
    where p.prosecdef
      and n.nspname not in ('public', 'pg_catalog', 'information_schema')
      and p.proowner in (select oid from privileged)
      and exists (select 1 from subjects as s where pg_catalog.has_function_privilege(s.name, p.oid, 'EXECUTE'))
    union all
    select 'schema CREATE', 'public', s.name || ' can create objects in schema public', 'info', 'info'
    from subjects as s
    where pg_catalog.has_schema_privilege(s.name, 'public', 'CREATE')

    -- X5.35 repair boundary, for context. The lockdown does not change these.
    union all
    select 'repair boundary', 'metric rows for MRNA, DD, CPT',
      (pg_catalog.xpath('/row/n/text()', pg_catalog.query_to_xml(
        'select count(*) as n from public.sec_statement_facts where ticker in (''MRNA'', ''DD'', ''CPT'') and concept like ''metric:%''',
        false, true, '')))[1]::text,
      'info', 'info'
    where (select oid from facts) is not null
  )
select * from findings
union all
select 'summary', 'NO-GO findings', pg_catalog.count(*) filter (where before_lockdown = 'NO-GO')::text, 'before_lockdown', ''
from findings
union all
select 'summary', 'NO-GO findings', pg_catalog.count(*) filter (where after_lockdown = 'NO-GO')::text, '', 'after_lockdown'
from findings;
