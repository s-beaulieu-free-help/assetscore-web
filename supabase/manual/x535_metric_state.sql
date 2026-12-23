-- X5.35 read-only metric state, run before and after the approved inserts. One SELECT.
-- fingerprint = count and sum of hashtextextended(row::text, 0) over the rows in scope,
-- so any changed, added or removed row changes it.
with approved(ticker, concept, period_end, method) as (
  select ticker, concept, period_end, method from public.sec_ticker_metric_keys
  union
  select * from (values
    ('MRNA', 'metric:annual_revenue', date '2025-12-31', 'annual_duration'),
    ('MRNA', 'metric:annual_revenue_prior', date '2024-12-31', 'annual_duration'),
    ('MRNA', 'metric:revenue_growth', date '2025-12-31', 'latest_annual_over_prior_annual_same_concept'),
    ('MRNA', 'metric:quarterly_revenue', date '2026-09-30', 'reported_quarter'),
    ('MRNA', 'metric:quarterly_revenue_growth', date '2026-09-30', 'discrete_quarter_versus_year_ago_quarter'),
    ('MRNA', 'metric:net_income', date '2025-12-31', 'same_period_as_revenue'),
    ('MRNA', 'metric:net_margin', date '2025-12-31', 'net_income_over_revenue'),
    ('MRNA', 'metric:operating_income', date '2025-12-31', 'same_period_as_revenue'),
    ('MRNA', 'metric:operating_margin', date '2025-12-31', 'operating_income_over_revenue'),
    ('DD', 'metric:annual_revenue', date '2025-12-31', 'annual_duration'),
    ('DD', 'metric:annual_revenue_prior', date '2024-12-31', 'annual_duration'),
    ('DD', 'metric:revenue_growth', date '2025-12-31', 'latest_annual_over_prior_annual_same_concept'),
    ('DD', 'metric:quarterly_revenue', date '2026-09-30', 'reported_quarter'),
    ('DD', 'metric:quarterly_revenue_growth', date '2026-09-30', 'discrete_quarter_versus_year_ago_quarter'),
    ('DD', 'metric:net_income', date '2025-12-31', 'same_period_as_revenue'),
    ('DD', 'metric:net_margin', date '2025-12-31', 'net_income_over_revenue'),
    ('CPT', 'metric:annual_revenue', date '2025-12-31', 'annual_duration'),
    ('CPT', 'metric:annual_revenue_prior', date '2024-12-31', 'annual_duration'),
    ('CPT', 'metric:revenue_growth', date '2025-12-31', 'latest_annual_over_prior_annual_same_concept'),
    ('CPT', 'metric:quarterly_revenue', date '2026-09-30', 'reported_quarter'),
    ('CPT', 'metric:quarterly_revenue_growth', date '2026-09-30', 'discrete_quarter_versus_year_ago_quarter'),
    ('CPT', 'metric:net_income', date '2025-12-31', 'same_period_as_revenue'),
    ('CPT', 'metric:net_margin', date '2025-12-31', 'net_income_over_revenue')
  ) as m(ticker, concept, period_end, method)
),
facts as (
  select f.*, f::text as row_text,
    exists (select 1 from approved as a
            where a.ticker = f.ticker and a.concept = f.concept and a.period_end = f.period_end and a.method = f.method) as approved_key
  from public.sec_statement_facts as f
)
select 'facts total' as item, pg_catalog.count(*)::text as detail from facts
union all select 'metric rows total', pg_catalog.count(*)::text from facts where concept like 'metric:%'
union all select 'metric rows ' || t.ticker, (select pg_catalog.count(*)::text from facts where ticker = t.ticker and concept like 'metric:%')
  from (values ('MRNA'), ('DD'), ('CPT')) as t(ticker)
union all select 'approved keys distinct', pg_catalog.count(*)::text from approved
union all select 'approved keys stored', pg_catalog.count(*)::text from facts where approved_key
union all select 'approved keys stored ' || t.ticker, (select pg_catalog.count(*)::text from facts where approved_key and ticker = t.ticker)
  from (values ('MRNA'), ('DD'), ('CPT')) as t(ticker)
union all select 'fingerprint outside approved keys',
  pg_catalog.count(*)::text || ' / ' || coalesce(pg_catalog.sum(pg_catalog.hashtextextended(row_text, 0)::numeric), 0)::text
  from facts where not approved_key
union all select 'fingerprint MRNA/DD/CPT metric rows outside approved keys',
  pg_catalog.count(*)::text || ' / ' || coalesce(pg_catalog.sum(pg_catalog.hashtextextended(row_text, 0)::numeric), 0)::text
  from facts where not approved_key and ticker in ('MRNA', 'DD', 'CPT') and concept like 'metric:%'
union all select 'duplicate keys', pg_catalog.count(*)::text from (
  select 1 from facts group by ticker, concept, period_end, method having pg_catalog.count(*) > 1) as d
union all select 'reference ' || ticker || ' ' || concept, value::text || ' ' || accession || ' ' || filed::text || ' ' || validation_status
  from facts where concept = 'metric:operating_cash_flow' and period_end = date '2025-12-31'
   and method = 'same_period_as_revenue' and ticker in ('MRNA', 'CPT')
union all select 'stored approved ' || ticker || ' ' || concept || ' ' || period_end::text,
  value::text || ' ' || coalesce(unit, '') || ' ' || coalesce(form, '') || ' ' || accession || ' ' || filed::text || ' ' || validation_status
  from facts where approved_key
union all select 'authz ' || ticker, enabled::text || ' ' || manifest_hash from public.sec_ticker_metric_authz
union all select 'metric keys', pg_catalog.count(*)::text from public.sec_ticker_metric_keys
union all select 'score_snapshots rows', pg_catalog.count(*)::text from public.score_snapshots
order by 1;
