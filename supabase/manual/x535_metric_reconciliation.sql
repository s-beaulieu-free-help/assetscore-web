-- X5.35: read-only reconciliation of the approved metric repair with the metric rows
-- production already holds for MRNA, DD and CPT.
--
-- The approved scope is 23 inserts (MRNA 9, DD 7, CPT 7), taken from the dry run in
-- shadow/sec/cache/x535-revenue-backfill-report.json. Two rows that dry run reported
-- as unchanged are listed as reference rows and are not part of the 23.
-- The dry-run report records value, accession, filing date and validation status for
-- each row; it does not record unit or form, so those are shown but not compared.
-- sec_statement_facts stores period_end only; there is no period start column.
--
-- Sections
--   existing   every stored metric row (concept metric:*) for MRNA, DD and CPT, with
--              its association to the manifest
--   proposed   each of the 23 inserts, classified:
--                MISSING                        no row with this key; insert candidate
--                ALREADY PRESENT AND IDENTICAL  same key, value, accession, filing date
--                                               and status; the insert is a no-op
--                CONFLICT                       same key, but a compared field differs;
--                                               upsert_sec_ticker_metrics would abort
--                INVALID OR STALE               no row with this key, but production
--                                               holds the same metric for a later
--                                               period, or the manifest row itself is
--                                               not a valid insert
--   reference  the two rows the dry run reported as unchanged
--   summary    counts
--
-- One SELECT statement. It reads public.sec_statement_facts and writes nothing.
-- Run it in the SQL editor as postgres.

with
  manifest(ticker, concept, period_end, method, value, accession, filed, validation_status, kind) as (
    values
      ('MRNA', 'metric:annual_revenue', date '2025-12-31', 'annual_duration', 1944000000::numeric, '0001682852-26-000033', date '2026-02-20', 'valid', 'insert'),
      ('MRNA', 'metric:annual_revenue_prior', date '2024-12-31', 'annual_duration', 3236000000, '0001682852-26-000033', date '2026-02-20', 'valid', 'insert'),
      ('MRNA', 'metric:revenue_growth', date '2025-12-31', 'latest_annual_over_prior_annual_same_concept', -0.3992583436341162, '0001682852-26-000033', date '2026-02-20', 'valid', 'insert'),
      ('MRNA', 'metric:quarterly_revenue', date '2026-09-30', 'reported_quarter', 1313000000, '0001682852-26-000197', date '2026-11-06', 'valid', 'insert'),
      ('MRNA', 'metric:quarterly_revenue_growth', date '2026-09-30', 'discrete_quarter_versus_year_ago_quarter', 0.29232283464566927, '0001682852-26-000197', date '2026-11-06', 'valid', 'insert'),
      ('MRNA', 'metric:net_income', date '2025-12-31', 'same_period_as_revenue', -2822000000, '0001682852-26-000033', date '2026-02-20', 'valid', 'insert'),
      ('MRNA', 'metric:net_margin', date '2025-12-31', 'net_income_over_revenue', -1.4516460905349795, '0001682852-26-000033', date '2026-02-20', 'valid', 'insert'),
      ('MRNA', 'metric:operating_income', date '2025-12-31', 'same_period_as_revenue', -3074000000, '0001682852-26-000033', date '2026-02-20', 'valid', 'insert'),
      ('MRNA', 'metric:operating_margin', date '2025-12-31', 'operating_income_over_revenue', -1.581275720164609, '0001682852-26-000033', date '2026-02-20', 'valid', 'insert'),
      ('DD', 'metric:annual_revenue', date '2025-12-31', 'annual_duration', 6849000000, '0001666700-26-000013', date '2026-02-17', 'valid', 'insert'),
      ('DD', 'metric:annual_revenue_prior', date '2024-12-31', 'annual_duration', 6719000000, '0001666700-26-000013', date '2026-02-17', 'valid', 'insert'),
      ('DD', 'metric:revenue_growth', date '2025-12-31', 'latest_annual_over_prior_annual_same_concept', 0.019348117279357046, '0001666700-26-000013', date '2026-02-17', 'valid', 'insert'),
      ('DD', 'metric:quarterly_revenue', date '2026-09-30', 'reported_quarter', 1868000000, '0001666700-26-000060', date '2026-11-03', 'valid', 'insert'),
      ('DD', 'metric:quarterly_revenue_growth', date '2026-09-30', 'discrete_quarter_versus_year_ago_quarter', 0.040668523676880224, '0001666700-26-000060', date '2026-11-03', 'valid', 'insert'),
      ('DD', 'metric:net_income', date '2025-12-31', 'same_period_as_revenue', -779000000, '0001666700-26-000013', date '2026-02-17', 'valid', 'insert'),
      ('DD', 'metric:net_margin', date '2025-12-31', 'net_income_over_revenue', -0.11373923200467222, '0001666700-26-000013', date '2026-02-17', 'valid', 'insert'),
      ('CPT', 'metric:annual_revenue', date '2025-12-31', 'annual_duration', 1573544000, '0001628280-26-007697', date '2026-02-12', 'valid', 'insert'),
      ('CPT', 'metric:annual_revenue_prior', date '2024-12-31', 'annual_duration', 1543842000, '0001628280-26-007697', date '2026-02-12', 'valid', 'insert'),
      ('CPT', 'metric:revenue_growth', date '2025-12-31', 'latest_annual_over_prior_annual_same_concept', 0.019239015391471406, '0001628280-26-007697', date '2026-02-12', 'valid', 'insert'),
      ('CPT', 'metric:quarterly_revenue', date '2026-09-30', 'reported_quarter', 381061000, '0001628280-26-071470', date '2026-11-06', 'valid', 'insert'),
      ('CPT', 'metric:quarterly_revenue_growth', date '2026-09-30', 'discrete_quarter_versus_year_ago_quarter', -0.03693678666383607, '0001628280-26-071470', date '2026-11-06', 'valid', 'insert'),
      ('CPT', 'metric:net_income', date '2025-12-31', 'same_period_as_revenue', 384462000, '0001628280-26-007697', date '2026-02-12', 'valid', 'insert'),
      ('CPT', 'metric:net_margin', date '2025-12-31', 'net_income_over_revenue', 0.2443287254757414, '0001628280-26-007697', date '2026-02-12', 'valid', 'insert'),
      ('MRNA', 'metric:operating_cash_flow', date '2025-12-31', 'same_period_as_revenue', -1873000000, '0001682852-26-000033', date '2026-02-20', 'valid', 'reference'),
      ('CPT', 'metric:operating_cash_flow', date '2025-12-31', 'same_period_as_revenue', 826621000, '0001628280-26-007697', date '2026-02-12', 'valid', 'reference')
  ),
  stored as (
    select f.* from public.sec_statement_facts as f
    where f.ticker in ('MRNA', 'DD', 'CPT') and f.concept like 'metric:%'
  ),
  compared as (
    select m.*, s.value as stored_value, s.unit, s.form, s.accession as stored_accession, s.filed as stored_filed,
      s.validation_status as stored_status, s.retrieved_at, s.limitation, s.ticker is not null as present,
      case when s.ticker is null then '' else pg_catalog.concat_ws('; ',
        case when s.value is distinct from m.value then pg_catalog.format('value %s, approved %s', s.value, m.value) end,
        case when s.accession is distinct from m.accession then pg_catalog.format('accession %s, approved %s', s.accession, m.accession) end,
        case when s.filed is distinct from m.filed then pg_catalog.format('filed %s, approved %s', s.filed, m.filed) end,
        case when s.validation_status is distinct from m.validation_status then pg_catalog.format('status %s, approved %s', s.validation_status, m.validation_status) end
      ) end as differences,
      (select pg_catalog.max(l.period_end) from stored as l
       where l.ticker = m.ticker and l.concept = m.concept and l.method = m.method and l.period_end > m.period_end) as later_period,
      (select pg_catalog.count(*) from public.sec_statement_facts as raw
       where raw.ticker = m.ticker and raw.concept not like 'metric:%' and raw.accession = m.accession) as raw_rows_same_accession
    from manifest as m
    left join stored as s
      on s.ticker = m.ticker and s.concept = m.concept and s.period_end = m.period_end and s.method = m.method
  ),
  classified as (
    select c.*,
      case
        when c.present and c.differences = '' then 'ALREADY PRESENT AND IDENTICAL'
        when c.present then 'CONFLICT'
        when c.later_period is not null or c.value is null or c.validation_status <> 'valid' then 'INVALID OR STALE'
        else 'MISSING' end as classification
    from compared as c
  ),
  report_rows(section, ticker, concept, period_end, method, value, unit, form, accession, filed, validation_status,
       retrieved_at, manifest, classification, detail) as (
    select 'existing', s.ticker, s.concept, s.period_end, s.method, s.value, s.unit, s.form, s.accession, s.filed,
      s.validation_status, s.retrieved_at::text,
      coalesce((select case m.kind when 'insert' then 'proposed insert key' else 'reference row' end
                from manifest as m
                where m.ticker = s.ticker and m.concept = s.concept and m.period_end = s.period_end and m.method = s.method),
               'not in the manifest'),
      '', coalesce('limitation: ' || s.limitation, '')
    from stored as s
    union all
    select case c.kind when 'insert' then 'proposed' else 'reference' end,
      c.ticker, c.concept, c.period_end, c.method, c.value, c.unit, c.form, c.accession, c.filed, c.validation_status,
      c.retrieved_at::text, c.kind,
      case when c.kind = 'reference' and c.classification = 'ALREADY PRESENT AND IDENTICAL' then 'UNCHANGED AS REVIEWED'
           when c.kind = 'reference' and not c.present then 'REFERENCE MISSING'
           when c.kind = 'reference' then 'REFERENCE DIFFERS'
           else c.classification end,
      pg_catalog.concat_ws('; ',
        nullif(c.differences, ''),
        case when c.later_period is not null then 'production already holds this metric for ' || c.later_period end,
        pg_catalog.format('%s stored raw fact rows cite accession %s', c.raw_rows_same_accession, c.accession))
    from classified as c
  )
select section, ticker, concept, period_end, method, value, unit, form, accession, filed, validation_status,
  retrieved_at, manifest, classification, detail
from (
  select 0 as part, * from report_rows
  union all
  select 1, 'summary', t.ticker, 'existing metric rows', null, '', pg_catalog.count(s.ticker)::numeric,
    null, null, null, null, null, null, '', '', ''
  from (values ('MRNA'), ('DD'), ('CPT')) as t(ticker) left join stored as s on s.ticker = t.ticker
  group by t.ticker
  union all
  select 1, 'summary', '', k.classification, null, '',
    (select pg_catalog.count(*) from classified as c where c.kind = 'insert' and c.classification = k.classification)::numeric,
    null, null, null, null, null, null, '', '', ''
  from (values ('MISSING'), ('ALREADY PRESENT AND IDENTICAL'), ('CONFLICT'), ('INVALID OR STALE')) as k(classification)
) as report
order by part, section, ticker, concept, period_end, method;
