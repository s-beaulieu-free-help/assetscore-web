-- Read-only state for the AVGO raw-fact authorization cleanup. One SELECT, run before and after.
-- fingerprint = count and sum of hashtextextended(row::text, 0) over the rows in scope,
-- so any changed, added or removed row changes it.
with authz as (
  select a.*, a::text as row_text from public.sec_ticker_ingest_authz as a
),
facts as (
  select f.ticker, f::text as row_text from public.sec_statement_facts as f
)
select 'raw authz ' || ticker as item,
  'enabled=' || enabled::text || ' cik=' || cik || ' filing_cutoff=' || filing_cutoff::text
  || ' periods=' || period_min::text || '..' || period_max::text || ' manifest=' || manifest_hash as detail
  from authz
union all select 'raw authz enabled count', pg_catalog.count(*)::text from authz where enabled
union all select 'raw authz fingerprint excluding AVGO',
  pg_catalog.count(*)::text || ' / ' || coalesce(pg_catalog.sum(pg_catalog.hashtextextended(row_text, 0)::numeric), 0)::text
  from authz where ticker <> 'AVGO'
union all select 'raw approved ticker', coalesce(public.sec_ticker_ingest_approved_ticker(), '(none)')
union all select 'raw keys ' || ticker, pg_catalog.count(*)::text from public.sec_ticker_ingest_keys group by ticker
union all select 'raw keys fingerprint',
  pg_catalog.count(*)::text || ' / ' || coalesce(pg_catalog.sum(pg_catalog.hashtextextended(k::text, 0)::numeric), 0)::text
  from public.sec_ticker_ingest_keys as k
union all select 'metric authz ' || ticker, 'enabled=' || enabled::text || ' manifest=' || manifest_hash
  from public.sec_ticker_metric_authz
union all select 'metric keys fingerprint',
  pg_catalog.count(*)::text || ' / ' || coalesce(pg_catalog.sum(pg_catalog.hashtextextended(k::text, 0)::numeric), 0)::text
  from public.sec_ticker_metric_keys as k
union all select 'facts fingerprint',
  pg_catalog.count(*)::text || ' / ' || coalesce(pg_catalog.sum(pg_catalog.hashtextextended(row_text, 0)::numeric), 0)::text
  from facts
union all select 'facts fingerprint AVGO',
  pg_catalog.count(*)::text || ' / ' || coalesce(pg_catalog.sum(pg_catalog.hashtextextended(row_text, 0)::numeric), 0)::text
  from facts where ticker = 'AVGO'
union all select 'acl ' || c.relname, coalesce(c.relacl::text, '(default)') || ' rls=' || c.relrowsecurity::text
  from pg_catalog.pg_class as c
  join pg_catalog.pg_namespace as n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and c.relname in ('sec_statement_facts', 'sec_ticker_ingest_authz', 'sec_ticker_ingest_keys',
                      'sec_ticker_metric_authz', 'sec_ticker_metric_keys')
union all select 'acl function ' || p.oid::regprocedure::text, coalesce(p.proacl::text, '(default)')
  from pg_catalog.pg_proc as p
  where p.oid in ('public.upsert_sec_ticker_facts(text, jsonb)'::regprocedure,
                  'public.upsert_sec_ticker_metrics(text, jsonb)'::regprocedure,
                  'public.sec_ticker_ingest_approved_ticker()'::regprocedure)
union all select 'policy ' || pol.polname, pg_catalog.pg_get_expr(pol.polqual, pol.polrelid)
  from pg_catalog.pg_policy as pol
  where pol.polrelid = 'public.sec_statement_facts'::regclass
union all select 'role sec_ticker_ingest',
  'login=' || rolcanlogin::text || ' super=' || rolsuper::text || ' bypassrls=' || rolbypassrls::text
  || ' inherit=' || rolinherit::text || ' connlimit=' || rolconnlimit::text
  from pg_catalog.pg_roles where rolname = 'sec_ticker_ingest'
union all select 'sessions sec_ticker_ingest', pg_catalog.count(*)::text
  from pg_catalog.pg_stat_activity where usename = 'sec_ticker_ingest'
order by 1;
