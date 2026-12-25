-- X5.35: read-only precheck for 20261222190000, 20261222191000 and 20261222192000.
-- 20261222192500 and 20261222193000 are checked by
-- x535_sec_statement_facts_lockdown_verify.sql.
--
-- One SELECT statement. It reads only the system catalogs, the Supabase migration
-- history, public.x528_migration_ledger and two row counts in score_snapshots
-- through query_to_xml. It writes nothing and changes no role, setting or privilege.
-- Run it in the SQL editor as postgres, the role that will apply the migrations.
--
-- status
--   PASS        the condition holds
--   INFO        context, or a state the migrations handle (an object they create)
--   MATCH       an object an earlier migration creates is identical to the repository
--   BASELINE    no migration history exists; every object of that earlier migration
--               matches, so it belongs to the accepted production baseline
--               (supabase/manual/x535_migration_baseline.md)
--   UNVERIFIED  when, how, or whether a file was applied cannot be established;
--               not a blocker under the accepted baseline policy
--   NO-GO       a migration would abort, or an object is missing or differs from
--               the repository
-- The last row counts NO-GO findings. Proceeding requires zero.
-- MATCH and BASELINE compare objects. They do not show that a file was applied,
-- when, or in which order; with no history, every baseline migration is UNVERIFIED
-- in that sense even when all of its objects match.
--
-- What each migration needs before it runs, from the SQL:
--   190000  table public.sec_statement_facts (return type and %rowtype);
--           roles anon, authenticated, service_role, sec_ticker_ingest (unguarded REVOKE).
--           Creates sec_ticker_metric_authz and sec_ticker_metric_keys if absent;
--           if present it keeps them and must own them (ALTER TABLE).
--           Creates or replaces upsert_sec_ticker_metrics(text, jsonb).
--   191000  table public.on_demand_cache_state (%rowtype, checked at creation).
--           Creates or replaces expire_on_demand_fundamentals(text).
--   192000  roles anon and authenticated (unguarded REVOKE, GRANT and policy).
--           Creates score_snapshots if absent; if present it must own it and every
--           non-NULL methodology_version must be 1-4 for the new check constraint.
-- CREATE OR REPLACE aborts when an existing function with the same argument types
-- has another kind, return type, OUT parameters, a different parameter name or
-- parameter defaults, or an owner this session cannot act as.

with
  session as (
    select r.rolsuper as superuser from pg_catalog.pg_roles as r where r.rolname = current_user
  ),
  owner_role as (
    select c.relowner as oid from pg_catalog.pg_class as c
    where c.oid = pg_catalog.to_regclass('public.sec_statement_facts')
  ),
  ingest as (
    select r.* from pg_catalog.pg_roles as r where r.rolname = 'sec_ticker_ingest'
  ),
  -- Every migration in supabase/migrations, in order.
  local_versions(version, x535) as (
    select v, v >= '20261222190000'
    from pg_catalog.unnest(array[
      '20261125010000', '20261125020000', '20261125030000', '20261125040000', '20261125050000',
      '20261125060000', '20261126070000', '20261126080000', '20261126090000', '20261127010000',
      '20261127020000', '20261127030000', '20261128010000', '20261129170000', '20261201120000',
      '20261201180000', '20261201210000', '20261202210000', '20261202220000', '20261202230000',
      '20261203120000', '20261203175900', '20261203180000', '20261218120000', '20261219010000',
      '20261219200000', '20261219210000', '20261220100000', '20261222190000', '20261222191000',
      '20261222192000', '20261222192500', '20261222193000', '20261222194000',
      '20261224210000'
    ]) as v
  ),
  history as (
    select pg_catalog.to_regclass('supabase_migrations.schema_migrations') is not null as present
  ),
  applied(version) as (
    select x::text
    from history
    cross join lateral pg_catalog.unnest(
      case when history.present
        then pg_catalog.xpath('/table/row/v/text()', pg_catalog.query_to_xml(
          'select version::text as v from supabase_migrations.schema_migrations', false, false, ''))
        else array[]::xml[] end) as x
  ),
  -- Rows X5.28 writes when it runs. Supporting evidence only: not a migration history.
  x528_ledger(migration_id, applied_at) as (
    select (pg_catalog.xpath('/row/id/text()', x))[1]::text, (pg_catalog.xpath('/row/at/text()', x))[1]::text
    from pg_catalog.unnest(
      case when pg_catalog.has_table_privilege(pg_catalog.to_regclass('public.x528_migration_ledger'), 'SELECT')
        then pg_catalog.xpath('/table/row', pg_catalog.query_to_xml(
          'select migration_id as id, applied_at::text as at from public.x528_migration_ledger', false, false, ''))
        else array[]::xml[] end) as x
  ),
  -- Earlier migrations the release relies on. exact: their objects are compared
  -- with the repository below; otherwise the required-table and score_snapshots
  -- checks cover what X5.35 needs from them.
  baseline(version, provides, exact) as (
    values
      ('20261126090000', 'public.score_snapshots', false),
      ('20261202210000', 'public.sec_statement_facts', false),
      ('20261219010000', 'role sec_ticker_ingest and the restricted SEC ingest path', true),
      ('20261219200000', 'X5.27 distributed coordination, including public.on_demand_cache_state', true),
      ('20261219210000', 'X5.28 billing period', true),
      ('20261220100000', 'X5.32 portfolio-history job functions', true)
  ),
  -- Normalized body md5 of each function as the repository leaves it. Every one is
  -- SECURITY DEFINER, owned by the sec_statement_facts owner. executors: the exact
  -- roles besides the owner that hold EXECUTE; NULL means none of PUBLIC, anon and
  -- authenticated may hold it.
  baseline_functions(version, signature, body_md5, search_path, executors) as (
    values
      ('20261219010000', 'public.sec_ticker_ingest_approved_ticker()', '2bc96347e645bb942b1987608b755e09', '""', array['sec_ticker_ingest']),
      ('20261219010000', 'public.upsert_sec_ticker_facts(text,jsonb)', '349a71353c0e3f991c622ce6650e4e82', '""', array['sec_ticker_ingest']),
      ('20261219200000', 'public.acquire_on_demand_lease(text,text,text,text,integer,timestamp with time zone)', 'd0cbed5d1f520b44e275db7f6b5da25b', '""', null),
      ('20261219200000', 'public.commit_on_demand_cache(text,text,text,bigint,jsonb,text,integer,integer,jsonb,timestamp with time zone)', 'e46471e1b0f88eecfdb15234d06dee7e', '""', null),
      ('20261219200000', 'public.finalize_marketstack_quota(uuid,text)', '7ddfafb30ad685233759596807445909', '""', null),
      ('20261219200000', 'public.mark_on_demand_refresh_failed(text,text,text,bigint,timestamp with time zone)', 'e4ee971d084e1a1478fff9e588fe98e3', '""', null),
      ('20261219200000', 'public.read_on_demand_cache(text)', '7c1d4ef5d2a251a1cdaa62bd779bd939', '""', null),
      ('20261219200000', 'public.reconcile_marketstack_quota(uuid,integer)', 'd2658c256e6eaf1d86e8d47eaae36a65', '""', null),
      ('20261219200000', 'public.release_on_demand_lease(text,text,text,bigint)', 'b87a557259c8b70260e70734be39f63d', '""', null),
      ('20261219200000', 'public.renew_on_demand_lease(text,text,text,bigint,integer,timestamp with time zone)', 'a63f95481718de320045772352e04777', '""', null),
      ('20261219200000', 'public.x527_lane_limit(text)', 'db10ba061e381a5111e05edae19d734c', '""', null),
      ('20261219200000', 'public.x527_lane_used(integer,integer,integer,integer)', '8faf2e89caf2493af565440c00db5f90', '""', null),
      ('20261219210000', 'public.configure_marketstack_quota_period(text,integer,timestamp with time zone,timestamp with time zone)', '77accd223b984ed36092ecc92367437d', '""', null),
      ('20261219210000', 'public.read_marketstack_quota_period(timestamp with time zone)', '1bf1309e95a877e6a0575f99be804c18', '""', null),
      ('20261219210000', 'public.read_marketstack_quota_usage_for_period(text)', '787a9ddf6da9cc95e38a59cbc4a6c92f', '""', null),
      ('20261219210000', 'public.read_marketstack_quota_usage(timestamp with time zone)', '0b5d6d5143c22dfd076958f2a0af881d', '""', null),
      ('20261219210000', 'public.reconcile_marketstack_provider_usage(text,integer)', 'c741445d1f9524471fca4d321fca9a53', '""', null),
      ('20261219210000', 'public.reserve_marketstack_quota(text,text,text,integer,text,timestamp with time zone)', '8f76188fb9fda2ff24e20ba52bc48e35', '""', null),
      ('20261219210000', 'public.x528_ensure_period(timestamp with time zone)', '18ed904960ff1885b4c6bf9d7c0753ff', '""', null),
      ('20261219210000', 'public.x528_period_bounds(timestamp with time zone)', 'f44983d121a813fc2de86eceafbb198a', '""', null),
      ('20261219210000', 'public.x528_period_key(timestamp with time zone)', 'ed9345f0d21e998e9312029d5a912956', '""', null),
      ('20261220100000', 'public.portfolio_history_job_holdings()', 'bc6be72c1e4c35dd22c37e0cc91077bd', 'pg_catalog', array['service_role']),
      ('20261220100000', 'public.portfolio_history_job_portfolios()', '08f38e27e4814418ab6c0a3c8227947a', 'pg_catalog', array['service_role']),
      ('20261220100000', 'public.publish_portfolio_history_snapshot(jsonb,jsonb)', 'a24fc1ba64c4d63b0192190ee95a7339', 'pg_catalog', array['service_role'])
  ),
  -- Each is owned by the sec_statement_facts owner with row level security on, and
  -- PUBLIC, anon and authenticated hold no privilege on it.
  baseline_tables(version, name) as (
    values
      ('20261219010000', 'public.sec_ticker_ingest_authz'),
      ('20261219010000', 'public.sec_ticker_ingest_keys'),
      ('20261219200000', 'public.marketstack_quota_policy'),
      ('20261219200000', 'public.marketstack_quota_period_usage'),
      ('20261219200000', 'public.marketstack_quota_reservations'),
      ('20261219200000', 'public.on_demand_cache_state'),
      ('20261219200000', 'public.on_demand_refresh_leases'),
      ('20261219210000', 'public.x528_migration_ledger'),
      ('20261219210000', 'public.marketstack_quota_accounting_config'),
      ('20261219210000', 'public.marketstack_quota_periods'),
      ('20261219210000', 'public.marketstack_quota_period_transitions')
  ),
  baseline_objects(version, kind, subject, problem, attributes) as (
    select f.version, 'function', f.signature,
      case when p.oid is null then 'missing'
        else nullif(pg_catalog.concat_ws('; ',
          case when pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) <> f.body_md5
            then 'body differs from the repository' end,
          case when not p.prosecdef then 'not SECURITY DEFINER' end,
          case when p.proowner is distinct from (select oid from owner_role) then 'not owned by the sec_statement_facts owner' end,
          case when p.proconfig is distinct from array['search_path=' || f.search_path] then 'settings differ' end,
          case when f.executors is not null and exe.list is distinct from f.executors
            then 'EXECUTE is held by ' || coalesce(pg_catalog.array_to_string(exe.list, ', '), 'no role besides the owner')
                 || ', expected ' || pg_catalog.array_to_string(f.executors, ', ') end,
          case when f.executors is null and exe.list && array['PUBLIC', 'anon', 'authenticated']
            then 'EXECUTE is held by ' || pg_catalog.array_to_string(exe.list, ', ') end,
          case when exe.grantable then 'a role holds EXECUTE with grant option' end
        ), '') end,
      case when p.oid is not null then pg_catalog.format('owner %s; search_path %s; acl %s; body md5 %s',
        pg_catalog.pg_get_userbyid(p.proowner),
        coalesce((select pg_catalog.substr(c.v, 13) from pg_catalog.unnest(p.proconfig) as c(v) where c.v like 'search_path=%'), 'not set'),
        coalesce(p.proacl::text, 'default'),
        pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g'))) end
    from baseline_functions as f
    left join pg_catalog.pg_proc as p on p.oid = pg_catalog.to_regprocedure(f.signature)
    left join lateral (
      select
        pg_catalog.array_agg(distinct case when a.grantee = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(a.grantee)::text end
          order by case when a.grantee = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(a.grantee)::text end)
          filter (where a.grantee <> p.proowner) as list,
        pg_catalog.bool_or(a.is_grantable and a.grantee <> p.proowner) as grantable
      from pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) as a
      where p.oid is not null and a.privilege_type = 'EXECUTE'
    ) as exe on true
    union all
    select t.version, 'table', t.name,
      case when c.oid is null then 'missing'
        else nullif(pg_catalog.concat_ws('; ',
          case when c.relowner is distinct from (select oid from owner_role) then 'not owned by the sec_statement_facts owner' end,
          case when not c.relrowsecurity then 'row level security is off' end,
          (select 'privileges held by ' || pg_catalog.string_agg(r.name, ', ' order by r.name)
           from pg_catalog.unnest(array['public', 'anon', 'authenticated']) as r(name)
           where (r.name = 'public' or pg_catalog.to_regrole(r.name) is not null)
             and (pg_catalog.has_table_privilege(r.name, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                  or pg_catalog.has_any_column_privilege(r.name, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')))
        ), '') end,
      case when c.oid is not null then pg_catalog.format('owner %s; row level security %s; acl %s',
        pg_catalog.pg_get_userbyid(c.relowner), case when c.relrowsecurity then 'on' else 'off' end, coalesce(c.relacl::text, 'default')) end
    from baseline_tables as t
    left join pg_catalog.pg_class as c on c.oid = pg_catalog.to_regclass(t.name)
    union all
    select '20261219010000', 'role', 'sec_ticker_ingest',
      case
        when not exists (select 1 from ingest) then 'missing'
        when (select rolcanlogin and not rolsuper and not rolcreatedb and not rolcreaterole and not rolinherit
                     and not rolreplication and not rolbypassrls and rolconnlimit = 2 from ingest) then null
        else 'attributes differ; expected login, no other attribute, connection limit 2' end,
      (select pg_catalog.format('login %s, superuser %s, createdb %s, createrole %s, inherit %s, replication %s, bypassrls %s, connection limit %s',
          rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolreplication, rolbypassrls, rolconnlimit) from ingest)
    union all
    select '20261219010000', 'policy', 'sec_statement_facts_ticker_ingest_select',
      case when pol.oid is null then 'missing'
           when not (pol.polcmd = 'r' and pol.polpermissive and pol.polroles = array[(select oid from ingest)]) then 'command, kind or roles differ' end,
      case when pol.oid is not null then pg_catalog.format('%s for %s using %s', pol.polcmd,
        (select pg_catalog.string_agg(pg_catalog.pg_get_userbyid(r), ', ') from pg_catalog.unnest(pol.polroles) as r),
        pg_catalog.pg_get_expr(pol.polqual, pol.polrelid)) end
    from (select 1) as one
    left join pg_catalog.pg_policy as pol
      on pol.polrelid = pg_catalog.to_regclass('public.sec_statement_facts')
     and pol.polname = 'sec_statement_facts_ticker_ingest_select'
    union all
    select '20261219010000', 'grant', 'sec_ticker_ingest SELECT on public.sec_statement_facts',
      case when not exists (select 1 from ingest) or pg_catalog.to_regclass('public.sec_statement_facts') is null then 'missing'
           when not pg_catalog.has_table_privilege('sec_ticker_ingest', pg_catalog.to_regclass('public.sec_statement_facts'), 'SELECT')
             then 'not held' end,
      null
  ),
  baseline_status as (
    select b.version, b.provides, b.exact,
      exists (select 1 from applied as a where a.version = b.version) as recorded,
      pg_catalog.count(o.subject) as objects,
      pg_catalog.count(o.subject) filter (where o.problem is not null) as problems
    from baseline as b
    left join baseline_objects as o on o.version = b.version
    group by b.version, b.provides, b.exact
  ),
  required_tables(name, needed_by) as (
    values
      ('public.sec_statement_facts', '20261222190000'),
      ('public.on_demand_cache_state', '20261222191000')
  ),
  required_roles(name, needed_by) as (
    values
      ('anon', '20261222190000, 20261222192000'),
      ('authenticated', '20261222190000, 20261222192000'),
      ('service_role', '20261222190000'),
      ('sec_ticker_ingest', '20261222190000')
  ),
  created_tables(name, migration, columns) as (
    values
      ('public.sec_ticker_metric_authz', '20261222190000',
       'ticker text, cik text, filing_cutoff date, period_min date, period_max date, manifest_hash text, enabled boolean'),
      ('public.sec_ticker_metric_keys', '20261222190000',
       'ticker text, concept text, period_end date, method text, value numeric, unit text, form text, accession text, filed date, validation_status text')
  ),
  replaced_functions(signature, migration, arg_names, return_type, returns_set) as (
    values
      ('public.upsert_sec_ticker_metrics(text, jsonb)', '20261222190000',
       array['p_manifest_hash', 'p_rows'], 'public.sec_statement_facts', true),
      ('public.expire_on_demand_fundamentals(text)', '20261222191000',
       array['p_ticker'], 'jsonb', false)
  ),
  snapshots as (
    select c.oid, c.relowner,
      exists (select 1 from pg_catalog.pg_attribute as a
              where a.attrelid = c.oid and a.attname = 'methodology_version' and not a.attisdropped) as has_column
    from pg_catalog.pg_class as c
    where c.oid = pg_catalog.to_regclass('public.score_snapshots')
  ),
  snapshot_counts as (
    select
      (pg_catalog.xpath('/row/n/text()', pg_catalog.query_to_xml(
        'select count(*) as n from public.score_snapshots where methodology_version not in (''1'', ''2'', ''3'', ''4'')',
        false, true, '')))[1]::text::bigint as outside,
      (pg_catalog.xpath('/row/n/text()', pg_catalog.query_to_xml(
        'select count(*) as n from public.score_snapshots where methodology_version is null',
        false, true, '')))[1]::text::bigint as nulls
    from snapshots where has_column
  ),
  findings(migration, check_name, subject, status, detail) as (
    select 'all', 'session', current_user::text, 'INFO',
      pg_catalog.format('PostgreSQL %s; superuser %s', pg_catalog.current_setting('server_version'), (select superuser from session))

    -- Migration history.
    union all
    select 'all', 'history', 'supabase_migrations.schema_migrations',
      case when present then 'PASS' else 'UNVERIFIED' end,
      case when present then pg_catalog.format('%s versions recorded', (select pg_catalog.count(*) from applied))
           else 'not found; when, how and in which order earlier migrations were applied cannot be established. '
                || 'The release baseline is the documented object-level baseline' end
    from history

    -- Earlier migrations the release relies on.
    union all
    select 'all', 'baseline migration', s.version,
      case
        when (select present from history) and s.recorded and s.problems = 0 then 'PASS'
        when (select present from history) then 'NO-GO'
        when s.problems > 0 then 'NO-GO'
        when s.exact then 'BASELINE'
        else 'UNVERIFIED' end,
      case
        when (select present from history) and not s.recorded
          then 'not applied; provides ' || s.provides || '. Applying X5.35 would apply it first, outside the reviewed release'
        when s.problems > 0
          then pg_catalog.format('provides %s; %s of %s objects are missing or differ from the repository', s.provides, s.problems, s.objects)
        when (select present from history) then 'applied; provides ' || s.provides
        when s.exact
          then pg_catalog.format('provides %s; all %s objects match the repository, so it is part of the accepted baseline. '
                 || 'Its application history is unverified', s.provides, s.objects)
        else 'provides ' || s.provides || '; application unverified. The required-table and score_snapshots rows check what X5.35 needs from it'
      end
    from baseline_status as s
    union all
    select o.version, 'baseline object', o.kind || ' ' || o.subject,
      case when o.problem is null then 'MATCH' else 'NO-GO' end,
      case when o.problem is null then coalesce(o.attributes, 'present')
           else o.problem || coalesce('; ' || o.attributes, '') end
    from baseline_objects as o
    union all
    select 'all', 'x528 ledger', l.migration_id, 'INFO',
      'recorded by 20261219210000 at ' || l.applied_at || '; written by the migration itself, not by a migration tool'
    from x528_ledger as l
    union all
    select 'all', 'earlier migration', l.version, 'NO-GO',
      'not applied; it would run before X5.35, outside the reviewed release'
    from local_versions as l
    where (select present from history) and not l.x535
      and l.version not in (select version from baseline)
      and not exists (select 1 from applied as a where a.version = l.version)
    union all
    select 'all', 'earlier migrations', 'before 20261222190000',
      case when pg_catalog.count(*) filter (where a.version is null) = 0 then 'PASS' else 'NO-GO' end,
      pg_catalog.format('%s of %s applied', pg_catalog.count(a.version), pg_catalog.count(*))
    from local_versions as l left join applied as a on a.version = l.version
    where not l.x535
    having (select present from history)
    union all
    select l.version, 'X5.35 migration', l.version,
      case when exists (select 1 from applied as a where a.version = l.version) then 'NO-GO' else 'PASS' end,
      case when exists (select 1 from applied as a where a.version = l.version)
           then 'already recorded as applied; the release assumes every X5.35 migration is pending'
           else 'pending' end
    from local_versions as l
    where (select present from history) and l.x535
    union all
    select 'all', 'unknown migration', a.version, 'NO-GO',
      'recorded in production but not in supabase/migrations; the history and the repository disagree'
    from applied as a
    where not exists (select 1 from local_versions as l where l.version = a.version)

    -- Pre-existing tables and roles.
    union all
    select t.needed_by, 'required table', t.name,
      case when pg_catalog.to_regclass(t.name) is null then 'NO-GO' else 'PASS' end,
      case when pg_catalog.to_regclass(t.name) is null then 'missing; the migration aborts' else 'present' end
    from required_tables as t
    union all
    select r.needed_by, 'required role', r.name,
      case when pg_catalog.to_regrole(r.name) is null then 'NO-GO' else 'PASS' end,
      case when pg_catalog.to_regrole(r.name) is null then 'missing; an unguarded REVOKE or GRANT aborts' else 'present' end
    from required_roles as r

    -- Tables 190000 creates if absent.
    union all
    select t.migration, 'created table', t.name,
      case
        when c.oid is null then 'PASS'
        when cols.list is distinct from t.columns then 'NO-GO'
        when not ((select superuser from session) or pg_catalog.pg_has_role(current_user, c.relowner, 'USAGE')) then 'NO-GO'
        else 'PASS' end,
      case
        when c.oid is null then 'not yet created; the migration creates it'
        when cols.list is distinct from t.columns
          then pg_catalog.format('already present with columns (%s); the migration keeps it, and its functions expect (%s)', cols.list, t.columns)
        when not ((select superuser from session) or pg_catalog.pg_has_role(current_user, c.relowner, 'USAGE'))
          then pg_catalog.format('already present, owned by %s; ALTER TABLE in the migration would abort', pg_catalog.pg_get_userbyid(c.relowner))
        else 'already present with the reviewed columns; the migration keeps it' end
    from created_tables as t
    left join pg_catalog.pg_class as c on c.oid = pg_catalog.to_regclass(t.name)
    left join lateral (
      select pg_catalog.string_agg(a.attname || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod), ', ' order by a.attnum) as list
      from pg_catalog.pg_attribute as a
      where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    ) as cols on true

    -- score_snapshots, which 192000 creates if absent.
    union all
    select '20261222192000', 'score_snapshots', 'public.score_snapshots',
      case when exists (select 1 from applied where version = '20261126090000') then 'NO-GO' else 'INFO' end,
      case when exists (select 1 from applied where version = '20261126090000')
           then 'missing although 20261126090000, which creates it, is recorded as applied'
           else 'not yet created; the migration creates it' end
    where not exists (select 1 from snapshots)
    union all
    select '20261222192000', 'score_snapshots owner', 'public.score_snapshots',
      case when (select superuser from session) or pg_catalog.pg_has_role(current_user, s.relowner, 'USAGE') then 'PASS' else 'NO-GO' end,
      pg_catalog.format('owned by %s%s', pg_catalog.pg_get_userbyid(s.relowner),
        case when (select superuser from session) or pg_catalog.pg_has_role(current_user, s.relowner, 'USAGE') then ''
             else '; ALTER TABLE in the migration would abort' end)
    from snapshots as s
    union all
    select '20261222192000', 'score_snapshots methodology', 'outside 1-4',
      case when not s.has_column or c.outside > 0 then 'NO-GO' else 'PASS' end,
      case when not s.has_column then 'column methodology_version is missing; the new check constraint cannot be added'
           when c.outside = 0 then '0 rows outside 1-4'
           else pg_catalog.format('%s rows; the new check constraint rejects them, so the migration aborts', c.outside) end
    from snapshots as s left join snapshot_counts as c on true
    union all
    select '20261222192000', 'score_snapshots methodology', 'NULL', 'INFO',
      pg_catalog.format('%s rows; the check constraint accepts NULL, so the migration applies, but 20261126090000 makes the column part of the primary key, so NULL means the table differs from the repository', c.nulls)
    from snapshot_counts as c
    where c.nulls > 0
    union all
    select '20261222192000', 'constraint name', 'score_snapshots_methodology_version_check', 'NO-GO',
      'already used by ' || coalesce(
        (select pg_catalog.format('constraint on %s that the migration does not drop', con.conrelid::regclass)
         from pg_catalog.pg_constraint as con
         where con.conrelid = (select oid from snapshots) and con.conname = 'score_snapshots_methodology_version_check'
           and not (con.contype = 'c' and pg_catalog.pg_get_constraintdef(con.oid) ilike '%methodology_version%')
         limit 1),
        'a relation in schema public')
    where exists (
        select 1 from pg_catalog.pg_constraint as con
        where con.conrelid = (select oid from snapshots) and con.conname = 'score_snapshots_methodology_version_check'
          and not (con.contype = 'c' and pg_catalog.pg_get_constraintdef(con.oid) ilike '%methodology_version%'))
       or pg_catalog.to_regclass('public.score_snapshots_methodology_version_check') is not null

    -- Functions the migrations create or replace.
    union all
    select f.migration, 'replaced function', f.signature,
      case when p.oid is null or problem.text is null then 'PASS' else 'NO-GO' end,
      case when p.oid is null then 'absent; the migration creates it'
           when problem.text is null then 'present with the expected signature; the migration replaces its body'
           else 'present; CREATE OR REPLACE would abort: ' || problem.text end
    from replaced_functions as f
    left join pg_catalog.pg_proc as p on p.oid = pg_catalog.to_regprocedure(f.signature)
    left join lateral (
      select nullif(pg_catalog.concat_ws('; ',
        case when p.prokind <> 'f' then 'it is not a function' end,
        case when p.prorettype is distinct from pg_catalog.to_regtype(f.return_type) or p.proretset <> f.returns_set
          then pg_catalog.format('it returns %s, expected %s%s', pg_catalog.pg_get_function_result(p.oid),
                 case when f.returns_set then 'SETOF ' else '' end, f.return_type) end,
        case when p.proargmodes is not null then 'it has OUT or VARIADIC parameters' end,
        case when exists (
            select 1 from pg_catalog.unnest(coalesce(p.proargnames, array[]::text[])) with ordinality as n(name, i)
            where n.name <> '' and n.name is distinct from f.arg_names[n.i])
          then pg_catalog.format('its parameters are named (%s), expected (%s)', pg_catalog.pg_get_function_arguments(p.oid),
                 pg_catalog.array_to_string(f.arg_names, ', ')) end,
        case when p.pronargdefaults > 0 then 'it has parameter defaults, which CREATE OR REPLACE cannot remove' end,
        case when not ((select superuser from session) or pg_catalog.pg_has_role(current_user, p.proowner, 'USAGE'))
          then pg_catalog.format('it is owned by %s, which %s cannot act as', pg_catalog.pg_get_userbyid(p.proowner), current_user) end
      ), '') as text
      where p.oid is not null
    ) as problem on true
    union all
    select f.migration, 'other overload', p.oid::regprocedure::text, 'INFO',
      pg_catalog.format('(%s) returns %s; a different argument list, which the migration does not replace',
        pg_catalog.pg_get_function_arguments(p.oid), pg_catalog.pg_get_function_result(p.oid))
    from replaced_functions as f
    join pg_catalog.pg_proc as p
      on p.pronamespace = 'public'::regnamespace
     and p.proname = pg_catalog.split_part(pg_catalog.split_part(f.signature, '(', 1), '.', 2)
     and p.oid is distinct from pg_catalog.to_regprocedure(f.signature)
  )
select migration, check_name, subject, status, detail
from (
  select 0 as section, * from findings
  union all
  select 1, 'all', 'summary', 'NO-GO findings', '', pg_catalog.count(*) filter (where status = 'NO-GO')::text
  from findings
) as report
order by section, migration, check_name, subject;
