-- X5.35: least-privilege write boundary for public.sec_statement_facts.
--
-- After this migration, rows in sec_statement_facts change only through
--   public.upsert_sec_ticker_facts(text, jsonb)    raw SEC facts
--   public.upsert_sec_ticker_metrics(text, jsonb)  approved metric repair, insert-only
-- called by sec_ticker_ingest. Both run as the table owner with search_path ''.
-- public.sec_ticker_ingest_approved_ticker() is restricted to sec_ticker_ingest too.
-- SELECT grants on sec_statement_facts are kept, except SELECT that a non-owner
-- passed on through a grant option.
--
-- Administrative boundary. This migration does not protect against, and does not
-- claim to protect against:
--   superusers; the table owner; roles that can act as either (the migration
--   aborts if an ordinary role is a member of one); on PostgreSQL 15 and earlier,
--   roles with CREATEROLE (the migration aborts if one exists); and objects only
--   those roles can install: event triggers, subscriptions, extensions, and
--   SECURITY DEFINER functions outside schema public.
-- Every other role and PUBLIC is an ordinary role. Roles are read from the
-- catalog. No role list is assumed.
--
-- Platform read exception. supabase_read_only_user and supabase_etl_admin are
-- Supabase-managed roles that are members of pg_read_all_data. They keep that
-- membership, so they can read sec_statement_facts and the four authorization
-- tables, including the authorization configuration; this migration does not make
-- that configuration confidential from them. They hold no ACL entry on those
-- tables, cannot write them and cannot execute the restricted functions; any other
-- capability they hold is checked like any ordinary role's. No other role may be a
-- member of pg_read_all_data.
--
-- Reviewed production definers. Five SECURITY DEFINER functions owned by the table
-- owner exist in production outside this release's X5.35 files. Each is pinned to
-- its normalized body md5, owner, language, SECURITY DEFINER, settings and EXECUTE
-- holders; complete_portfolio(uuid) is also pinned to the auth.uid() it calls. Any
-- difference aborts the migration.
--
-- Run as one statement, as the table owner or a superuser. The work is one DO
-- block, so it is atomic under any client. A failed check rolls back every
-- revocation.
--   Phase 1  preconditions. Aborts before any change when a required object is
--            missing, or when an ordinary role holds a capability that REVOKE
--            cannot remove. Memberships are reported. They are never revoked here.
--   Phase 2  revocation, read from pg_class.relacl, pg_attribute.attacl and
--            pg_proc.proacl, for every grantee and every grantor, with CASCADE:
--            sec_statement_facts: every privilege except SELECT, and grant options;
--            the four authorization tables: every privilege;
--            the three restricted functions: EXECUTE from all but sec_ticker_ingest.
--   Phase 3  post-checks on the catalog and on has_*_privilege, for every ordinary
--            role and PUBLIC, plus indirect paths: triggers, rules, inheritance,
--            foreign-key actions, dependent views, dependency owners and
--            SECURITY DEFINER functions in schema public.
-- Applying it again changes nothing. Not applied by this file's presence alone.

do $lockdown$
declare
  saved_search_path constant text := pg_catalog.current_setting('search_path');
  authz_names constant text[] := array[
    'public.sec_ticker_ingest_authz',
    'public.sec_ticker_ingest_keys',
    'public.sec_ticker_metric_authz',
    'public.sec_ticker_metric_keys'
  ];
  restricted_names constant text[] := array[
    'public.upsert_sec_ticker_facts(text, jsonb)',
    'public.upsert_sec_ticker_metrics(text, jsonb)',
    'public.sec_ticker_ingest_approved_ticker()'
  ];
  -- SECURITY DEFINER functions in public that were reviewed for X5.35: none
  -- references the SEC tables or runs dynamic SQL. Any other definer owned by a
  -- role that can write sec_statement_facts and executable by an ordinary role
  -- aborts the migration.
  reviewed_definers constant name[] := array[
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
  ]::name[];
  platform_readers constant name[] := array['supabase_etl_admin', 'supabase_read_only_user']::name[];
  pinned oid[];
  facts oid;
  owner_oid oid;
  ingest_oid oid;
  schema_owner oid;
  authz oid[] := array[]::oid[];
  restricted oid[] := array[]::oid[];
  targets oid[];
  subjects text[];
  object_name text;
  item record;
  changed boolean;
  violation text;
  readers text;
begin
  -- Catalog lookups below must not resolve to objects an ordinary role created.
  perform pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);

  ---------------------------------------------------------------------------
  -- Phase 1: preconditions. Nothing has changed yet.
  ---------------------------------------------------------------------------
  facts := pg_catalog.to_regclass('public.sec_statement_facts');
  if facts is null then
    raise exception 'precondition failed: public.sec_statement_facts is missing';
  end if;
  select relowner into owner_oid from pg_catalog.pg_class where oid = facts;

  foreach object_name in array restricted_names loop
    if pg_catalog.to_regprocedure(object_name) is null then
      raise exception 'precondition failed: the restricted SEC functions must exist before direct writes are revoked; % is missing', object_name;
    end if;
    restricted := restricted || pg_catalog.to_regprocedure(object_name)::oid;
  end loop;

  foreach object_name in array authz_names loop
    if pg_catalog.to_regclass(object_name) is null then
      raise exception 'precondition failed: authorization table % is missing', object_name;
    end if;
    authz := authz || pg_catalog.to_regclass(object_name)::oid;
  end loop;

  select oid into ingest_oid from pg_catalog.pg_roles where rolname = 'sec_ticker_ingest';
  if ingest_oid is null then
    raise exception 'precondition failed: role sec_ticker_ingest is missing';
  end if;

  if not exists (
    select 1 from pg_catalog.pg_roles
    where rolname = current_user and (oid = owner_oid or rolsuper)
  ) then
    raise exception 'precondition failed: run as the owner of sec_statement_facts (%) or a superuser, not %',
      pg_catalog.pg_get_userbyid(owner_oid), current_user;
  end if;

  select pg_catalog.format('%s is owned by %s, not by %s', c.oid::regclass, pg_catalog.pg_get_userbyid(c.relowner), pg_catalog.pg_get_userbyid(owner_oid))
    into violation
  from pg_catalog.pg_class as c
  where c.oid = any (authz) and c.relowner <> owner_oid
  limit 1;
  if violation is null then
    select pg_catalog.format('%s is owned by %s, not by %s', p.oid::regprocedure, pg_catalog.pg_get_userbyid(p.proowner), pg_catalog.pg_get_userbyid(owner_oid))
      into violation
    from pg_catalog.pg_proc as p
    where p.oid = any (restricted) and p.proowner <> owner_oid
    limit 1;
  end if;
  if violation is not null then
    raise exception 'precondition failed: %', violation;
  end if;

  if exists (
    select 1 from pg_catalog.pg_roles
    where oid = ingest_oid
      and (rolsuper or rolcreatedb or rolcreaterole or rolinherit or rolreplication or rolbypassrls
           or oid = owner_oid)
  ) then
    raise exception 'precondition failed: sec_ticker_ingest no longer has the approved restricted attributes';
  end if;

  if pg_catalog.current_setting('server_version_num')::integer < 160000 then
    select pg_catalog.format('%s has CREATEROLE, which on PostgreSQL 15 and earlier can grant itself any non-superuser role', rolname)
      into violation
    from pg_catalog.pg_roles
    where rolcreaterole and not rolsuper and oid <> owner_oid and oid >= 16384
    order by rolname
    limit 1;
    if violation is not null then
      raise exception 'precondition failed: %', violation;
    end if;
  end if;

  select n.nspowner into schema_owner from pg_catalog.pg_namespace as n where n.nspname = 'public';
  if schema_owner = pg_catalog.to_regrole('pg_database_owner') then
    select d.datdba into schema_owner from pg_catalog.pg_database as d where d.datname = pg_catalog.current_database();
  end if;
  if schema_owner <> owner_oid
     and not exists (select 1 from pg_catalog.pg_roles where oid = schema_owner and rolsuper) then
    raise exception 'precondition failed: schema public is owned by %, which is neither the table owner nor a superuser',
      pg_catalog.pg_get_userbyid(schema_owner);
  end if;

  -- Reviewed production definers, pinned to the definitions read from production.
  -- An absent one has nothing to review; a present one must match exactly.
  select pg_catalog.format('reviewed SECURITY DEFINER function %s differs from its review: %s', p.oid::regprocedure, problem.text)
    into violation
  from (values
      ('public.complete_portfolio(uuid)', 'a8a973bf1130a731852bb09dc0ba0333', 'plpgsql', 'search_path=public', array['authenticated']),
      ('public.handle_new_user()', 'a013b14af11ed2bc7797af999026d0c8', 'plpgsql', 'search_path=public', array['PUBLIC']),
      ('public.portfolio_history_job_holdings()', 'bc6be72c1e4c35dd22c37e0cc91077bd', 'sql', 'search_path=pg_catalog', array['service_role']),
      ('public.portfolio_history_job_portfolios()', '08f38e27e4814418ab6c0a3c8227947a', 'sql', 'search_path=pg_catalog', array['service_role']),
      ('public.publish_portfolio_history_snapshot(jsonb, jsonb)', 'a24fc1ba64c4d63b0192190ee95a7339', 'plpgsql', 'search_path=pg_catalog', array['service_role'])
    ) as pin(signature, body_md5, language, setting, executors)
  join pg_catalog.pg_proc as p on p.oid = pg_catalog.to_regprocedure(pin.signature)
  join pg_catalog.pg_language as l on l.oid = p.prolang
  cross join lateral (
    select
      coalesce(pg_catalog.array_agg(distinct case when a.grantee = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(a.grantee)::text end)
        filter (where a.grantee <> p.proowner), array[]::text[]) as holders,
      coalesce(pg_catalog.bool_or(a.is_grantable) filter (where a.grantee <> p.proowner), false) as grantable
    from pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) as a
    where a.privilege_type = 'EXECUTE'
  ) as exe
  cross join lateral (
    select nullif(pg_catalog.concat_ws('; ',
      case when pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) <> pin.body_md5
        then 'the body changed' end,
      case when p.proowner <> owner_oid
        then pg_catalog.format('it is owned by %s', pg_catalog.pg_get_userbyid(p.proowner)) end,
      case when l.lanname <> pin.language then pg_catalog.format('its language is %s', l.lanname) end,
      case when not p.prosecdef then 'it is no longer SECURITY DEFINER' end,
      case when p.proconfig is distinct from array[pin.setting]
        then pg_catalog.format('its settings are %s', coalesce(p.proconfig::text, 'empty')) end,
      case when not (exe.holders @> pin.executors and exe.holders <@ pin.executors)
        then pg_catalog.format('EXECUTE is held by %s', coalesce(nullif(pg_catalog.array_to_string(exe.holders, ', '), ''), 'the owner only')) end,
      case when exe.grantable then 'EXECUTE is held with grant option' end
    ), '') as text
  ) as problem
  where problem.text is not null
  order by 1
  limit 1;
  if violation is null
     and pg_catalog.to_regprocedure('public.complete_portfolio(uuid)') is not null then
    select pg_catalog.format('auth.uid(), which complete_portfolio(uuid) calls as %s, differs from its review: %s',
        pg_catalog.pg_get_userbyid(owner_oid), coalesce(problem.text, 'it is missing'))
      into violation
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
    where p.oid is null or problem.text is not null;
  end if;
  if violation is not null then
    raise exception 'precondition failed: %', violation;
  end if;
  select pg_catalog.array_agg(p.oid) into pinned
  from pg_catalog.unnest(array[
    'public.complete_portfolio(uuid)', 'public.handle_new_user()', 'public.portfolio_history_job_holdings()',
    'public.portfolio_history_job_portfolios()', 'public.publish_portfolio_history_snapshot(jsonb, jsonb)'
  ]) as s(signature)
  join pg_catalog.pg_proc as p on p.oid = pg_catalog.to_regprocedure(s.signature);
  pinned := coalesce(pinned, array[]::oid[]);

  -- REVOKE on objects cannot remove a capability that comes from membership, and
  -- this migration does not revoke memberships. pg_has_role(..., 'MEMBER') covers
  -- inherited, SET-only and ADMIN-only membership, directly or through other roles.
  select pg_catalog.array_agg(oid) into targets
  from pg_catalog.pg_roles
  where rolsuper
     or oid in (owner_oid, schema_owner, ingest_oid)
     or rolname in ('pg_write_all_data', 'pg_read_all_data', 'pg_execute_server_program', 'pg_write_server_files');

  select pg_catalog.format('%s is a member of %s; that membership must be removed or justified in a separate reviewed change', r.rolname, pg_catalog.pg_get_userbyid(t.target))
    into violation
  from pg_catalog.pg_roles as r
  cross join pg_catalog.unnest(targets) as t(target)
  where not r.rolsuper
    and r.oid <> owner_oid
    and r.oid >= 16384
    and r.oid <> t.target
    and pg_catalog.pg_has_role(r.oid, t.target, 'MEMBER')
    and not (r.rolname = any (platform_readers) and t.target = pg_catalog.to_regrole('pg_read_all_data'))
  order by r.rolname, pg_catalog.pg_get_userbyid(t.target)
  limit 1;
  if violation is not null then
    raise exception 'precondition failed: %', violation;
  end if;

  ---------------------------------------------------------------------------
  -- Phase 2: revocation. Every grantee except the owner, at table and column
  -- level. CASCADE removes grants that a grantee passed on with a grant option.
  ---------------------------------------------------------------------------
  for pass in 1..4 loop
    changed := false;

    for item in
      select
        case when acl.grantee = 0 then 'public' else pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(acl.grantee)) end as target,
        pg_catalog.string_agg(distinct acl.privilege_type, ', ') filter (where acl.privilege_type <> 'SELECT') as privileges,
        pg_catalog.bool_or(acl.privilege_type = 'SELECT' and acl.is_grantable) as select_grantable
      from pg_catalog.pg_class as c
      cross join lateral pg_catalog.aclexplode(c.relacl) as acl
      where c.oid = facts and acl.grantee <> owner_oid
      group by acl.grantee
    loop
      if item.privileges is not null then
        execute pg_catalog.format('revoke %s on table public.sec_statement_facts from %s cascade', item.privileges, item.target);
        changed := true;
      end if;
      if item.select_grantable then
        execute pg_catalog.format('revoke grant option for select on table public.sec_statement_facts from %s cascade', item.target);
        changed := true;
      end if;
    end loop;

    for item in
      select
        a.attname,
        acl.privilege_type,
        case when acl.grantee = 0 then 'public' else pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(acl.grantee)) end as target
      from pg_catalog.pg_attribute as a
      cross join lateral pg_catalog.aclexplode(a.attacl) as acl
      where a.attrelid = facts and a.attnum > 0 and not a.attisdropped
        and acl.grantee <> owner_oid
        and (acl.privilege_type <> 'SELECT' or acl.is_grantable)
    loop
      if item.privilege_type = 'SELECT' then
        execute pg_catalog.format('revoke grant option for select (%I) on table public.sec_statement_facts from %s cascade', item.attname, item.target);
      else
        execute pg_catalog.format('revoke %s (%I) on table public.sec_statement_facts from %s cascade', item.privilege_type, item.attname, item.target);
      end if;
      changed := true;
    end loop;

    for item in
      select distinct
        c.oid::regclass::text as relation,
        case when acl.grantee = 0 then 'public' else pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(acl.grantee)) end as target
      from pg_catalog.pg_class as c
      cross join lateral pg_catalog.aclexplode(c.relacl) as acl
      where c.oid = any (authz) and acl.grantee <> owner_oid
    loop
      execute pg_catalog.format('revoke all privileges on table %s from %s cascade', item.relation, item.target);
      changed := true;
    end loop;

    for item in
      select distinct
        a.attrelid::regclass::text as relation,
        a.attname,
        case when acl.grantee = 0 then 'public' else pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(acl.grantee)) end as target
      from pg_catalog.pg_attribute as a
      cross join lateral pg_catalog.aclexplode(a.attacl) as acl
      where a.attrelid = any (authz) and a.attnum > 0 and not a.attisdropped and acl.grantee <> owner_oid
    loop
      execute pg_catalog.format('revoke all privileges (%I) on table %s from %s cascade', item.attname, item.relation, item.target);
      changed := true;
    end loop;

    for item in
      select p.oid::regprocedure::text as routine, p.proacl is null as default_acl
      from pg_catalog.pg_proc as p
      where p.oid = any (restricted)
    loop
      -- A NULL proacl means the default, which includes EXECUTE for PUBLIC.
      if item.default_acl then
        execute pg_catalog.format('revoke all on function %s from public', item.routine);
        changed := true;
      end if;
    end loop;

    for item in
      select
        p.oid::regprocedure::text as routine,
        acl.grantee,
        acl.is_grantable,
        acl.grantor,
        case when acl.grantee = 0 then 'public' else pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(acl.grantee)) end as target
      from pg_catalog.pg_proc as p
      cross join lateral pg_catalog.aclexplode(p.proacl) as acl
      where p.oid = any (restricted)
        and acl.grantee <> owner_oid
        and (acl.grantee <> ingest_oid or acl.is_grantable)
    loop
      if item.grantee = ingest_oid then
        execute pg_catalog.format('revoke grant option for execute on function %s from %s cascade', item.routine, item.target);
      else
        execute pg_catalog.format('revoke all on function %s from %s cascade', item.routine, item.target);
      end if;
      changed := true;
    end loop;

    exit when not changed;
  end loop;

  ---------------------------------------------------------------------------
  -- Phase 3: post-checks. Any failure rolls back phase 2.
  ---------------------------------------------------------------------------
  select pg_catalog.array_agg(rolname::text order by rolname) || array['public']
    into subjects
  from pg_catalog.pg_roles
  where not rolsuper and oid <> owner_oid and oid >= 16384;

  -- Catalog ACLs, every grantor.
  select pg_catalog.format('ACL entry on sec_statement_facts remains: %s %s granted by %s%s',
      case when acl.grantee = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(acl.grantee) end,
      acl.privilege_type, pg_catalog.pg_get_userbyid(acl.grantor),
      case when acl.is_grantable then ' with grant option' else '' end)
    into violation
  from pg_catalog.pg_class as c
  cross join lateral pg_catalog.aclexplode(c.relacl) as acl
  where c.oid = facts and acl.grantee <> owner_oid
    and (acl.privilege_type <> 'SELECT' or acl.is_grantable or acl.grantor <> owner_oid)
  limit 1;
  if violation is null then
    select pg_catalog.format('column ACL entry on sec_statement_facts.%s remains: %s %s granted by %s',
        a.attname, case when acl.grantee = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(acl.grantee) end,
        acl.privilege_type, pg_catalog.pg_get_userbyid(acl.grantor))
      into violation
    from pg_catalog.pg_attribute as a
    cross join lateral pg_catalog.aclexplode(a.attacl) as acl
    where a.attrelid = facts and a.attnum > 0 and not a.attisdropped and acl.grantee <> owner_oid
      and (acl.privilege_type <> 'SELECT' or acl.is_grantable or acl.grantor <> owner_oid)
    limit 1;
  end if;
  if violation is null then
    select pg_catalog.format('ACL entry on %s remains: %s %s',
        c.oid::regclass, case when acl.grantee = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(acl.grantee) end, acl.privilege_type)
      into violation
    from pg_catalog.pg_class as c
    cross join lateral pg_catalog.aclexplode(c.relacl) as acl
    where c.oid = any (authz) and acl.grantee <> owner_oid
    limit 1;
  end if;
  if violation is null then
    select pg_catalog.format('column ACL entry on %s.%s remains: %s %s',
        a.attrelid::regclass, a.attname, case when acl.grantee = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(acl.grantee) end, acl.privilege_type)
      into violation
    from pg_catalog.pg_attribute as a
    cross join lateral pg_catalog.aclexplode(a.attacl) as acl
    where a.attrelid = any (authz) and a.attnum > 0 and not a.attisdropped and acl.grantee <> owner_oid
    limit 1;
  end if;
  if violation is null then
    select pg_catalog.format('%s has the default ACL, which lets PUBLIC execute it', p.oid::regprocedure)
      into violation
    from pg_catalog.pg_proc as p
    where p.oid = any (restricted) and p.proacl is null
    limit 1;
  end if;
  if violation is null then
    select pg_catalog.format('ACL entry on %s remains: %s EXECUTE granted by %s%s',
        p.oid::regprocedure, case when acl.grantee = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(acl.grantee) end,
        pg_catalog.pg_get_userbyid(acl.grantor), case when acl.is_grantable then ' with grant option' else '' end)
      into violation
    from pg_catalog.pg_proc as p
    cross join lateral pg_catalog.aclexplode(p.proacl) as acl
    where p.oid = any (restricted) and acl.grantee <> owner_oid
      and (acl.grantee <> ingest_oid or acl.is_grantable or acl.grantor <> owner_oid)
    limit 1;
  end if;
  if violation is not null then
    raise exception 'post-check failed: %', violation;
  end if;

  -- Effective privileges of every ordinary role and PUBLIC. has_*_privilege
  -- includes privileges inherited through role membership.
  select pg_catalog.format('%s can still write sec_statement_facts', s.subject)
    into violation
  from pg_catalog.unnest(subjects) as s(subject)
  where pg_catalog.has_table_privilege(s.subject, facts, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
     or pg_catalog.has_any_column_privilege(s.subject, facts, 'INSERT, UPDATE, REFERENCES')
  limit 1;
  if violation is null then
    -- No ACL entry on these tables remains (checked above), so a platform reader's
    -- SELECT can come only from pg_read_all_data.
    select pg_catalog.format('%s can access %s', s.subject, t.relid::regclass)
      into violation
    from pg_catalog.unnest(subjects) as s(subject)
    cross join pg_catalog.unnest(authz) as t(relid)
    where pg_catalog.has_table_privilege(s.subject, t.relid, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       or pg_catalog.has_any_column_privilege(s.subject, t.relid, 'INSERT, UPDATE, REFERENCES')
       or (not case when s.subject = any (platform_readers::text[])
                    then pg_catalog.pg_has_role(s.subject, 'pg_read_all_data', 'USAGE') else false end
           and (pg_catalog.has_table_privilege(s.subject, t.relid, 'SELECT')
                or pg_catalog.has_any_column_privilege(s.subject, t.relid, 'SELECT')))
    limit 1;
  end if;
  if violation is null then
    select pg_catalog.format('%s can execute %s', s.subject, f.procid::regprocedure)
      into violation
    from pg_catalog.unnest(subjects) as s(subject)
    cross join pg_catalog.unnest(restricted) as f(procid)
    where s.subject <> 'sec_ticker_ingest'
      and pg_catalog.has_function_privilege(s.subject, f.procid, 'EXECUTE')
    limit 1;
  end if;
  if violation is not null then
    raise exception 'post-check failed: %', violation;
  end if;

  -- The restricted path still works.
  select pg_catalog.format('sec_ticker_ingest cannot execute %s', f.procid::regprocedure)
    into violation
  from pg_catalog.unnest(restricted) as f(procid)
  where not pg_catalog.has_function_privilege(ingest_oid, f.procid, 'EXECUTE')
  limit 1;
  if violation is null and not pg_catalog.has_table_privilege(ingest_oid, facts, 'SELECT') then
    violation := 'sec_ticker_ingest lost SELECT on sec_statement_facts';
  end if;
  if violation is null
     and exists (select 1 from pg_catalog.pg_roles where rolname = 'service_role')
     and not pg_catalog.has_table_privilege('service_role', facts, 'SELECT') then
    violation := 'service_role lost SELECT on sec_statement_facts';
  end if;
  if violation is null
     and not (pg_catalog.has_table_privilege(owner_oid, facts, 'SELECT')
              and pg_catalog.has_table_privilege(owner_oid, facts, 'INSERT')
              and pg_catalog.has_table_privilege(owner_oid, facts, 'UPDATE')) then
    violation := 'the table owner cannot SELECT, INSERT and UPDATE sec_statement_facts, so the restricted writers would fail';
  end if;
  if violation is null then
    select pg_catalog.format('the table owner cannot read %s', t.relid::regclass)
      into violation
    from pg_catalog.unnest(authz) as t(relid)
    where not pg_catalog.has_table_privilege(owner_oid, t.relid, 'SELECT')
    limit 1;
  end if;
  if violation is null then
    select pg_catalog.format('%s forces row level security, so the restricted writers would be filtered', c.oid::regclass)
      into violation
    from pg_catalog.pg_class as c
    where (c.oid = facts or c.oid = any (authz)) and c.relforcerowsecurity
    limit 1;
  end if;
  if violation is null then
    select pg_catalog.format('%s is not SECURITY DEFINER with search_path '''' owned by %s', p.oid::regprocedure, pg_catalog.pg_get_userbyid(owner_oid))
      into violation
    from pg_catalog.pg_proc as p
    where p.oid = any (restricted)
      and not (p.prosecdef and p.proowner = owner_oid and coalesce(p.proconfig @> array['search_path=""'], false))
    limit 1;
  end if;
  if violation is not null then
    raise exception 'post-check failed: %', violation;
  end if;

  -- Indirect write paths.
  select pg_catalog.format('sec_statement_facts is %s', case
      when c.relkind <> 'r' then 'not an ordinary table'
      when c.relispartition then 'a partition'
      else 'part of an inheritance tree' end)
    into violation
  from pg_catalog.pg_class as c
  where c.oid = facts
    and (c.relkind <> 'r' or c.relispartition
         or exists (select 1 from pg_catalog.pg_inherits where inhrelid = facts or inhparent = facts));
  if violation is null then
    select pg_catalog.format('rule %s exists on sec_statement_facts', r.rulename)
      into violation
    from pg_catalog.pg_rewrite as r
    where r.ev_class = facts
    limit 1;
  end if;
  if violation is null then
    select pg_catalog.format('unexpected trigger %s on sec_statement_facts calls %s owned by %s', t.tgname, t.tgfoid::regprocedure, pg_catalog.pg_get_userbyid(p.proowner))
      into violation
    from pg_catalog.pg_trigger as t
    join pg_catalog.pg_proc as p on p.oid = t.tgfoid
    where t.tgrelid = facts and not t.tgisinternal
      and not (t.tgname = 'sec_statement_facts_keep_newer'
               and t.tgfoid = pg_catalog.to_regprocedure('public.keep_newer_sec_fact()')
               and (p.proowner = owner_oid or exists (select 1 from pg_catalog.pg_roles where oid = p.proowner and rolsuper)))
    limit 1;
  end if;
  if violation is null then
    select pg_catalog.format('foreign key %s changes sec_statement_facts when %s changes', con.conname, con.confrelid::regclass)
      into violation
    from pg_catalog.pg_constraint as con
    where con.conrelid = facts and con.contype = 'f'
      and (con.confupdtype not in ('a', 'r') or con.confdeltype not in ('a', 'r'))
    limit 1;
  end if;
  if violation is null then
    -- Defaults, constraints, indexes and triggers run as the writer, which is the
    -- owner inside the restricted functions. Their functions, operators and types
    -- must belong to the owner or a superuser.
    select pg_catalog.format('%s depends on %s owned by %s',
        pg_catalog.pg_describe_object(d.classid, d.objid, d.objsubid),
        pg_catalog.pg_describe_object(d.refclassid, d.refobjid, 0),
        pg_catalog.pg_get_userbyid(dep.owner))
      into violation
    from pg_catalog.pg_depend as d
    cross join lateral (
      select p.proowner as owner from pg_catalog.pg_proc as p
      where d.refclassid = 'pg_catalog.pg_proc'::regclass and p.oid = d.refobjid
      union all
      select ty.typowner from pg_catalog.pg_type as ty
      where d.refclassid = 'pg_catalog.pg_type'::regclass and ty.oid = d.refobjid
      union all
      select op.oprowner from pg_catalog.pg_operator as op
      where d.refclassid = 'pg_catalog.pg_operator'::regclass and op.oid = d.refobjid
    ) as dep
    where (
        (d.classid = 'pg_catalog.pg_class'::regclass
         and (d.objid = facts or d.objid in (select indexrelid from pg_catalog.pg_index where indrelid = facts)))
        or (d.classid = 'pg_catalog.pg_attrdef'::regclass
            and d.objid in (select oid from pg_catalog.pg_attrdef where adrelid = facts))
        or (d.classid = 'pg_catalog.pg_constraint'::regclass
            and d.objid in (select oid from pg_catalog.pg_constraint where conrelid = facts))
        or (d.classid = 'pg_catalog.pg_trigger'::regclass
            and d.objid in (select oid from pg_catalog.pg_trigger where tgrelid = facts))
      )
      and dep.owner <> owner_oid
      and not exists (select 1 from pg_catalog.pg_roles where oid = dep.owner and rolsuper)
    limit 1;
  end if;
  if violation is null then
    -- Views and rules that read sec_statement_facts, directly or through other views.
    with recursive dependents(relid) as (
      select facts
      union
      select r.ev_class
      from dependents as parent
      join pg_catalog.pg_depend as d
        on d.refclassid = 'pg_catalog.pg_class'::regclass
       and d.refobjid = parent.relid
       and d.classid = 'pg_catalog.pg_rewrite'::regclass
      join pg_catalog.pg_rewrite as r on r.oid = d.objid
      where r.ev_class <> parent.relid
    )
    select pg_catalog.format('%s can write %s, which reads sec_statement_facts', s.subject, dep.relid::regclass)
      into violation
    from dependents as dep
    cross join pg_catalog.unnest(subjects) as s(subject)
    where dep.relid <> facts
      and (pg_catalog.has_table_privilege(s.subject, dep.relid, 'INSERT, UPDATE, DELETE, TRUNCATE')
           or pg_catalog.has_any_column_privilege(s.subject, dep.relid, 'INSERT, UPDATE'))
    limit 1;
  end if;
  if violation is null then
    -- A definer runs as its owner. If the owner can write sec_statement_facts and an
    -- ordinary role can call it, it must be reviewed, avoid the SEC tables and
    -- dynamic SQL, and resolve names only through schemas no ordinary role can
    -- create objects in.
    select pg_catalog.format('SECURITY DEFINER function %s is owned by %s, is executable by an ordinary role, and %s',
        p.oid::regprocedure, pg_catalog.pg_get_userbyid(p.proowner), reason.text)
      into violation
    from pg_catalog.pg_proc as p
    cross join lateral (
      select case
        when not (p.proname = any (reviewed_definers) or p.oid = any (pinned)) then
          'is not in the reviewed list'
        when p.prosrc ~* 'sec_statement_facts|sec_ticker_(ingest|metric)_(authz|keys)|\mexecute\M' then
          'references the SEC tables or runs dynamic SQL'
        when not exists (
          select 1 from pg_catalog.unnest(p.proconfig) as setting(value) where setting.value like 'search_path=%'
        ) then
          'does not set search_path'
        else (
          select pg_catalog.format('resolves names through schema %s, where %s',
              path.entry,
              case when pg_catalog.to_regnamespace(path.entry) is null then 'the schema does not exist'
                   else 'an ordinary role can create objects' end)
          from pg_catalog.unnest(p.proconfig) as setting(value)
          cross join lateral pg_catalog.regexp_split_to_table(pg_catalog.substr(setting.value, 13), '\s*,\s*') as raw(entry)
          cross join lateral (select pg_catalog.btrim(raw.entry, '"') as entry) as path
          where setting.value like 'search_path=%'
            and path.entry not in ('', 'pg_catalog', 'pg_temp')
            and (
              pg_catalog.to_regnamespace(path.entry) is null
              or exists (
                select 1 from pg_catalog.unnest(subjects) as s(subject)
                where pg_catalog.has_schema_privilege(s.subject, pg_catalog.to_regnamespace(path.entry), 'CREATE')
              )
            )
          limit 1
        )
      end as text
    ) as reason
    where p.pronamespace = 'public'::regnamespace
      and p.prosecdef
      and not (p.oid = any (restricted))
      and (pg_catalog.has_table_privilege(p.proowner, facts, 'INSERT, UPDATE, DELETE, TRUNCATE')
           or pg_catalog.has_any_column_privilege(p.proowner, facts, 'INSERT, UPDATE'))
      and exists (
        select 1 from pg_catalog.unnest(subjects) as s(subject)
        where pg_catalog.has_function_privilege(s.subject, p.oid, 'EXECUTE')
      )
      and reason.text is not null
    order by p.oid::regprocedure::text
    limit 1;
  end if;
  if violation is not null then
    raise exception 'post-check failed: %', violation;
  end if;

  select pg_catalog.string_agg(s.subject, ', ' order by s.subject)
    into readers
  from pg_catalog.unnest(subjects) as s(subject)
  where case when s.subject = any (platform_readers::text[])
          then pg_catalog.pg_has_role(s.subject, 'pg_read_all_data', 'USAGE') else false end;
  if readers is not null then
    raise notice 'platform read exception: % read sec_statement_facts and the authorization tables through pg_read_all_data; they cannot write them or execute the restricted functions', readers;
  end if;

  perform pg_catalog.set_config('search_path', saved_search_path, true);
end
$lockdown$;
