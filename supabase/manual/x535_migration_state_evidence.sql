-- X5.35: read-only evidence of which earlier migrations production contains.
--
-- Production has no supabase_migrations.schema_migrations, so no migration tool
-- recorded what was applied. This query collects what evidence exists:
--   history candidate  any relation whose schema or name mentions "migration"
--   x528 ledger        rows 20261219210000 writes about itself and X5.27
--   role / table / function / policy / grant
--                      objects 20261219010000, 20261219200000, 20261219210000 and
--                      20261220100000 (X5.32) create, compared with the repository:
--                      function bodies by normalized md5, plus owner, SECURITY
--                      DEFINER, configuration and ACL
--   summary            per migration, how many objects match
-- Matching objects show the repository definition is present. They do not show
-- when, how, or whether the whole file was applied; no status here says "applied".
--
-- One SELECT statement. It reads the system catalogs and public.x528_migration_ledger
-- through query_to_xml. It writes nothing. Run it in the SQL editor as postgres.
--
-- status
--   MATCH    present and identical to the repository
--   DIFFERS  present, but the body or an attribute differs from the repository
--   MISSING  absent
--   INFO     context

with
  -- Normalized body md5 of each function as the repository leaves it, computed by
  -- applying supabase/migrations in order (X5.32 from cursor/x5-32-release).
  expected_functions(version, signature, body_md5, secdef, search_path) as (
    values
      ('20261219010000', 'public.sec_ticker_ingest_approved_ticker()', '2bc96347e645bb942b1987608b755e09', true, '""'),
      ('20261219010000', 'public.upsert_sec_ticker_facts(text,jsonb)', '349a71353c0e3f991c622ce6650e4e82', true, '""'),
      ('20261219200000', 'public.acquire_on_demand_lease(text,text,text,text,integer,timestamp with time zone)', 'd0cbed5d1f520b44e275db7f6b5da25b', null, null),
      ('20261219200000', 'public.commit_on_demand_cache(text,text,text,bigint,jsonb,text,integer,integer,jsonb,timestamp with time zone)', 'e46471e1b0f88eecfdb15234d06dee7e', null, null),
      ('20261219200000', 'public.finalize_marketstack_quota(uuid,text)', '7ddfafb30ad685233759596807445909', null, null),
      ('20261219200000', 'public.mark_on_demand_refresh_failed(text,text,text,bigint,timestamp with time zone)', 'e4ee971d084e1a1478fff9e588fe98e3', null, null),
      ('20261219200000', 'public.read_on_demand_cache(text)', '7c1d4ef5d2a251a1cdaa62bd779bd939', null, null),
      ('20261219200000', 'public.reconcile_marketstack_quota(uuid,integer)', 'd2658c256e6eaf1d86e8d47eaae36a65', null, null),
      ('20261219200000', 'public.release_on_demand_lease(text,text,text,bigint)', 'b87a557259c8b70260e70734be39f63d', null, null),
      ('20261219200000', 'public.renew_on_demand_lease(text,text,text,bigint,integer,timestamp with time zone)', 'a63f95481718de320045772352e04777', null, null),
      ('20261219200000', 'public.x527_lane_limit(text)', 'db10ba061e381a5111e05edae19d734c', null, null),
      ('20261219200000', 'public.x527_lane_used(integer,integer,integer,integer)', '8faf2e89caf2493af565440c00db5f90', null, null),
      ('20261219210000', 'public.configure_marketstack_quota_period(text,integer,timestamp with time zone,timestamp with time zone)', '77accd223b984ed36092ecc92367437d', null, null),
      ('20261219210000', 'public.read_marketstack_quota_period(timestamp with time zone)', '1bf1309e95a877e6a0575f99be804c18', null, null),
      ('20261219210000', 'public.read_marketstack_quota_usage_for_period(text)', '787a9ddf6da9cc95e38a59cbc4a6c92f', null, null),
      ('20261219210000', 'public.read_marketstack_quota_usage(timestamp with time zone)', '0b5d6d5143c22dfd076958f2a0af881d', null, null),
      ('20261219210000', 'public.reconcile_marketstack_provider_usage(text,integer)', 'c741445d1f9524471fca4d321fca9a53', null, null),
      ('20261219210000', 'public.reserve_marketstack_quota(text,text,text,integer,text,timestamp with time zone)', '8f76188fb9fda2ff24e20ba52bc48e35', null, null),
      ('20261219210000', 'public.x528_ensure_period(timestamp with time zone)', '18ed904960ff1885b4c6bf9d7c0753ff', null, null),
      ('20261219210000', 'public.x528_period_bounds(timestamp with time zone)', 'f44983d121a813fc2de86eceafbb198a', null, null),
      ('20261219210000', 'public.x528_period_key(timestamp with time zone)', 'ed9345f0d21e998e9312029d5a912956', null, null),
      ('20261220100000', 'public.portfolio_history_job_holdings()', 'bc6be72c1e4c35dd22c37e0cc91077bd', true, 'pg_catalog'),
      ('20261220100000', 'public.portfolio_history_job_portfolios()', '08f38e27e4814418ab6c0a3c8227947a', true, 'pg_catalog'),
      ('20261220100000', 'public.publish_portfolio_history_snapshot(jsonb,jsonb)', 'a24fc1ba64c4d63b0192190ee95a7339', true, 'pg_catalog')
  ),
  expected_tables(version, name) as (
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
  functions as (
    select e.version, e.signature, e.body_md5, p.oid,
      pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) as actual_md5,
      p.prosecdef,
      (select pg_catalog.substr(c.v, 13) from pg_catalog.unnest(p.proconfig) as c(v) where c.v like 'search_path=%') as search_path,
      e.secdef, e.search_path as expected_path,
      pg_catalog.format('owner %s; %s; search_path %s; acl %s',
        pg_catalog.pg_get_userbyid(p.proowner),
        case when p.prosecdef then 'SECURITY DEFINER' else 'SECURITY INVOKER' end,
        coalesce((select pg_catalog.substr(c.v, 13) from pg_catalog.unnest(p.proconfig) as c(v) where c.v like 'search_path=%'), 'not set'),
        coalesce(p.proacl::text, 'default')) as attributes
    from expected_functions as e
    left join pg_catalog.pg_proc as p on p.oid = pg_catalog.to_regprocedure(e.signature)
  ),
  tables as (
    select e.version, e.name, c.oid,
      pg_catalog.format('owner %s; row level security %s%s; acl %s',
        pg_catalog.pg_get_userbyid(c.relowner),
        case when c.relrowsecurity then 'on' else 'off' end,
        case when c.relforcerowsecurity then ', forced' else '' end,
        coalesce(c.relacl::text, 'default')) as attributes
    from expected_tables as e
    left join pg_catalog.pg_class as c on c.oid = pg_catalog.to_regclass(e.name)
  ),
  ingest as (
    select r.* from pg_catalog.pg_roles as r where r.rolname = 'sec_ticker_ingest'
  ),
  ledger(migration_id, applied_at, notes) as (
    select (pg_catalog.xpath('/row/id/text()', x))[1]::text,
      (pg_catalog.xpath('/row/at/text()', x))[1]::text,
      (pg_catalog.xpath('/row/notes/text()', x))[1]::text
    from pg_catalog.unnest(
      case when pg_catalog.has_table_privilege(pg_catalog.to_regclass('public.x528_migration_ledger'), 'SELECT')
        then pg_catalog.xpath('/table/row', pg_catalog.query_to_xml(
          'select migration_id as id, applied_at::text as at, notes from public.x528_migration_ledger order by applied_at, migration_id',
          false, false, ''))
        else array[]::xml[] end) as x
  ),
  findings(section, version, subject, status, detail) as (
    select 'history candidate', '', n.nspname || '.' || c.relname, 'INFO',
      pg_catalog.format('%s owned by %s; about %s rows (planner estimate)',
        case c.relkind when 'r' then 'table' when 'v' then 'view' when 'p' then 'partitioned table' else 'relation ' || c.relkind::text end,
        pg_catalog.pg_get_userbyid(c.relowner), greatest(c.reltuples, 0)::bigint)
    from pg_catalog.pg_class as c
    join pg_catalog.pg_namespace as n on n.oid = c.relnamespace
    where c.relkind in ('r', 'v', 'p', 'm', 'f')
      and n.nspname not in ('pg_catalog', 'information_schema')
      and (n.nspname ilike '%migration%' or c.relname ilike '%migration%')
    union all
    select 'history candidate', '', 'supabase_migrations.schema_migrations',
      case when pg_catalog.to_regclass('supabase_migrations.schema_migrations') is null then 'MISSING' else 'INFO' end,
      case when pg_catalog.to_regclass('supabase_migrations.schema_migrations') is null
        then 'absent: the Supabase CLI has never recorded a migration in this database' else 'present' end
    union all
    select 'x528 ledger', pg_catalog.left(l.migration_id, 14), l.migration_id, 'INFO',
      pg_catalog.format('applied_at %s; %s', l.applied_at, l.notes)
    from ledger as l
    union all
    select 'x528 ledger', '20261219210000', 'public.x528_migration_ledger', 'MISSING', 'table absent or not readable'
    where not exists (select 1 from ledger)
    union all
    select 'role', '20261219010000', 'sec_ticker_ingest',
      case
        when not exists (select 1 from ingest) then 'MISSING'
        when (select rolcanlogin and not rolsuper and not rolcreatedb and not rolcreaterole and not rolinherit
                     and not rolreplication and not rolbypassrls and rolconnlimit = 2 from ingest) then 'MATCH'
        else 'DIFFERS' end,
      coalesce((select pg_catalog.format('login %s, superuser %s, createdb %s, createrole %s, inherit %s, replication %s, bypassrls %s, connection limit %s; expected login, no other attribute, limit 2',
          rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolreplication, rolbypassrls, rolconnlimit) from ingest), 'absent')
    union all
    select 'function', f.version, f.signature,
      case
        when f.oid is null then 'MISSING'
        when f.actual_md5 = f.body_md5
             and (f.secdef is null or f.prosecdef = f.secdef)
             and (f.expected_path is null or f.search_path is not distinct from f.expected_path) then 'MATCH'
        else 'DIFFERS' end,
      case when f.oid is null then 'absent'
           else pg_catalog.format('%s; body md5 %s%s', f.attributes, f.actual_md5,
                  case when f.actual_md5 = f.body_md5 then ' (repository)' else ', repository ' || f.body_md5 end) end
    from functions as f
    union all
    select 'table', t.version, t.name,
      case when t.oid is null then 'MISSING' else 'INFO' end,
      coalesce(t.attributes, 'absent')
    from tables as t
    union all
    select 'policy', '20261219010000', 'sec_statement_facts_ticker_ingest_select',
      case when pol.oid is null then 'MISSING'
           when pol.polcmd = 'r' and pol.polroles = array[(select oid from ingest)] then 'INFO'
           else 'DIFFERS' end,
      coalesce(pg_catalog.format('%s for %s using %s', pol.polcmd,
        (select pg_catalog.string_agg(pg_catalog.pg_get_userbyid(r), ', ') from pg_catalog.unnest(pol.polroles) as r),
        pg_catalog.pg_get_expr(pol.polqual, pol.polrelid)), 'absent')
    from (select 1) as one
    left join pg_catalog.pg_policy as pol
      on pol.polrelid = pg_catalog.to_regclass('public.sec_statement_facts')
     and pol.polname = 'sec_statement_facts_ticker_ingest_select'
    union all
    select 'grant', '20261219010000', g.what,
      case when not exists (select 1 from ingest) or g.target is null then 'MISSING'
           when g.held then 'MATCH' else 'DIFFERS' end,
      case when g.held then 'held' else 'not held' end
    from (
      select 'sec_ticker_ingest SELECT on public.sec_statement_facts' as what,
        pg_catalog.to_regclass('public.sec_statement_facts')::oid as target,
        pg_catalog.has_table_privilege('sec_ticker_ingest', pg_catalog.to_regclass('public.sec_statement_facts'), 'SELECT') as held
      where exists (select 1 from ingest)
      union all
      select 'sec_ticker_ingest EXECUTE on ' || s, pg_catalog.to_regprocedure(s)::oid,
        pg_catalog.has_function_privilege('sec_ticker_ingest', pg_catalog.to_regprocedure(s), 'EXECUTE')
      from pg_catalog.unnest(array['public.upsert_sec_ticker_facts(text,jsonb)', 'public.sec_ticker_ingest_approved_ticker()']) as s
      where exists (select 1 from ingest)
    ) as g
  )
select section, version, subject, status, detail
from (
  select 0 as part, * from findings
  union all
  select 1, 'summary', v.version, 'objects',
    case when pg_catalog.count(*) filter (where f.status in ('MISSING', 'DIFFERS')) = 0 then 'MATCH' else 'DIFFERS' end,
    pg_catalog.format('%s match, %s differ, %s missing, %s other; objects only, not proof of how the file was applied',
      pg_catalog.count(*) filter (where f.status = 'MATCH'), pg_catalog.count(*) filter (where f.status = 'DIFFERS'),
      pg_catalog.count(*) filter (where f.status = 'MISSING'), pg_catalog.count(*) filter (where f.status = 'INFO'))
  from (values ('20261219010000'), ('20261219200000'), ('20261219210000'), ('20261220100000')) as v(version)
  join findings as f on f.version = v.version and f.section in ('role', 'function', 'table', 'policy', 'grant')
  group by v.version
) as report
order by part, section, version, subject;
