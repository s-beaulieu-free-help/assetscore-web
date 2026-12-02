-- Proposed schema for the SEC shadow warehouse.
-- Do not apply this to the hosted database. It is not a production migration.
-- Prices, market cap, price-to-earnings, momentum, and portfolio values are intentionally absent.

create table if not exists sec_entities (
  cik char(10) primary key,
  ticker text,
  company_name text not null,
  sic text,
  sic_description text,
  source text not null default 'sec_submissions',
  retrieved_at timestamptz not null
);

create table if not exists sec_facts (
  cik char(10) not null references sec_entities (cik),
  taxonomy text not null,
  concept text not null,
  reported_value numeric not null,
  unit text not null,
  currency text,
  period_start date,
  period_end date not null,
  filed date not null,
  accession_number text,
  form_type text,
  fiscal_year integer,
  fiscal_period text,
  is_latest_for_period boolean not null,
  retrieved_at timestamptz not null,
  primary key (cik, taxonomy, concept, unit, period_start, period_end, filed, accession_number)
);

create table if not exists sec_metrics (
  cik char(10) not null references sec_entities (cik),
  metric text not null,
  period_end date,
  accepted_value numeric,
  reported_value numeric,
  unit text,
  currency text,
  taxonomy text,
  concept text,
  form_type text,
  filed date,
  accession_number text,
  method text not null,
  reliable boolean not null,
  reason text,
  calculated_at timestamptz not null,
  primary key (cik, metric, period_end)
);

create table if not exists sec_comparisons (
  ticker text not null,
  metric text not null,
  published_value numeric,
  sec_accepted_value numeric,
  sec_reported_value numeric,
  pillar_published integer,
  pillar_shadow integer,
  headline_effect integer,
  reliable boolean not null,
  reason text not null,
  compared_at timestamptz not null,
  primary key (ticker, metric)
);

comment on table sec_facts is
  'Original XBRL facts. Earlier filings for the same period stay in the table. is_latest_for_period marks the latest filed value.';
