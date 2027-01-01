-- DRAFT ONLY. Do not apply to any database.
-- Phase 11 additive durable-evidence proposal.
-- This draft is review material. It is not a production migration.
-- It does not alter public.sec_statement_facts, score_snapshots, or existing SEC writers.
-- Raw evidence, parsed observations, and derived canonical metrics remain separate.
-- Derived metrics are a cache of reconciliation results, not a second source of truth.
-- scoring_eligible on derived rows is recorded from reconciliation and is not an ingestion grant.

create table if not exists public.sec_companyfacts_raw (
  raw_id text primary key,
  issuer_cik text not null,
  source_url text not null,
  source_identity text not null,
  retrieved_at timestamptz not null,
  content_hash text not null,
  raw_payload text not null,
  stored_at timestamptz not null default now(),
  constraint sec_companyfacts_raw_cik check (issuer_cik ~ '^[0-9]{10}$'),
  constraint sec_companyfacts_raw_hash check (content_hash <> ''),
  constraint sec_companyfacts_raw_payload check (raw_payload <> ''),
  constraint sec_companyfacts_raw_identity unique (issuer_cik, content_hash)
);

create table if not exists public.sec_companyfacts_observations (
  observation_id text primary key,
  raw_id text not null references public.sec_companyfacts_raw (raw_id),
  issuer_cik text not null,
  ticker text,
  accession text,
  taxonomy text not null,
  concept text not null,
  unit text not null,
  numeric_value numeric not null,
  scale integer,
  decimals text,
  period_start date,
  period_end date not null,
  filed date,
  form text,
  dimensions jsonb not null default '[]'::jsonb,
  parser_version text not null,
  content_hash text not null,
  observation_status text not null default 'preserved',
  rejection_reason text,
  constraint sec_companyfacts_observations_cik check (issuer_cik ~ '^[0-9]{10}$'),
  constraint sec_companyfacts_observations_parser check (parser_version <> ''),
  constraint sec_companyfacts_observations_status check (observation_status in ('preserved', 'rejected', 'review_required')),
  constraint sec_companyfacts_observations_identity unique (raw_id, taxonomy, concept, unit, period_start, period_end, accession, dimensions)
);

create table if not exists public.sec_filing_evidence_raw_documents (
  raw_document_id text primary key,
  issuer_cik text not null,
  accession text not null,
  document text not null,
  source_url text,
  retrieved_at timestamptz,
  content_hash text not null,
  raw_document text not null,
  archive_reference text,
  stored_at timestamptz not null default now(),
  constraint sec_filing_evidence_raw_documents_cik check (issuer_cik ~ '^[0-9]{10}$'),
  constraint sec_filing_evidence_raw_documents_accession check (accession <> ''),
  constraint sec_filing_evidence_raw_documents_document check (document <> ''),
  constraint sec_filing_evidence_raw_documents_hash check (content_hash <> ''),
  constraint sec_filing_evidence_raw_documents_identity unique (issuer_cik, accession, document, content_hash)
);

create table if not exists public.sec_filing_evidence_documents (
  document_id text primary key,
  raw_document_id text not null references public.sec_filing_evidence_raw_documents (raw_document_id),
  issuer_cik text not null,
  ticker text,
  listed_security_class text,
  share_class_identifier text,
  accession text not null,
  document text not null,
  form text,
  filing_date date,
  report_date date,
  fiscal_year integer,
  fiscal_period text,
  parser_version text not null,
  content_hash text not null,
  source_hash text not null,
  amendment_of_accession text,
  supersedes_accession text,
  evidence_status text not null default 'preserved',
  stored_at timestamptz not null default now(),
  constraint sec_filing_evidence_documents_cik check (issuer_cik ~ '^[0-9]{10}$'),
  constraint sec_filing_evidence_documents_accession check (accession <> ''),
  constraint sec_filing_evidence_documents_document check (document <> ''),
  constraint sec_filing_evidence_documents_parser check (parser_version <> ''),
  constraint sec_filing_evidence_documents_hash check (content_hash <> '' and source_hash <> ''),
  constraint sec_filing_evidence_documents_status check (evidence_status in ('preserved', 'rejected', 'review_required')),
  constraint sec_filing_evidence_documents_identity unique (issuer_cik, accession, document, parser_version, content_hash)
);

create table if not exists public.sec_filing_evidence_observations (
  observation_id text primary key,
  document_id text not null references public.sec_filing_evidence_documents (document_id),
  issuer_cik text not null,
  accession text not null,
  context_id text not null,
  taxonomy text not null,
  concept text not null,
  qualified_concept text not null,
  raw_value text,
  numeric_value numeric,
  normalized_value numeric,
  unit text,
  normalized_unit text,
  scale integer,
  decimals text,
  period_start date,
  period_end date,
  instant date,
  fiscal_period text,
  entity_identifier text not null,
  listed_security_class text,
  share_class_identifier text,
  dimensions jsonb not null default '[]'::jsonb,
  observation_status text not null default 'preserved',
  rejection_reason text,
  scoring_eligible boolean not null default false,
  constraint sec_filing_evidence_observations_entity check (entity_identifier ~ '^[0-9]{10}$'),
  constraint sec_filing_evidence_observations_not_metric check (concept not like 'metric:%'),
  constraint sec_filing_evidence_observations_not_scoring check (scoring_eligible = false),
  constraint sec_filing_evidence_observations_status check (observation_status in ('preserved', 'rejected', 'review_required')),
  constraint sec_filing_evidence_observations_identity unique (document_id, context_id, qualified_concept, dimensions)
);

create table if not exists public.sec_canonical_derived_metrics (
  derived_id text primary key,
  issuer_cik text not null,
  ticker text not null,
  metric text not null,
  metric_value numeric,
  period_end date,
  reconciliation_status text not null,
  scoring_eligible boolean not null,
  rejection_reason text,
  source_observation_refs jsonb not null default '[]'::jsonb,
  reconciliation_version text not null,
  identity_version text not null,
  parser_version text not null,
  evidence_hash text not null,
  validated_at timestamptz not null,
  constraint sec_canonical_derived_metrics_cik check (issuer_cik ~ '^[0-9]{10}$'),
  constraint sec_canonical_derived_metrics_versions check (
    reconciliation_version <> '' and identity_version <> '' and parser_version <> '' and evidence_hash <> ''
  ),
  constraint sec_canonical_derived_metrics_identity unique (
    issuer_cik, ticker, metric, evidence_hash, reconciliation_version, identity_version, parser_version
  )
);

create table if not exists public.sec_canonical_snapshot_integrity (
  snapshot_id text primary key,
  ticker text not null,
  issuer_cik text not null,
  methodology_version text not null,
  reconciliation_version text not null,
  identity_map_version text not null,
  parser_version text not null,
  evidence_hash text not null,
  universe_version text not null,
  scoring_path text not null,
  generated_at timestamptz not null,
  metric_freshness jsonb not null,
  required_metrics_reconciled boolean not null,
  constraint sec_canonical_snapshot_integrity_cik check (issuer_cik ~ '^[0-9]{10}$'),
  constraint sec_canonical_snapshot_integrity_path check (scoring_path in ('canonical-stored-data', 'shared-refresh'))
);

create index if not exists sec_companyfacts_raw_issuer_idx
  on public.sec_companyfacts_raw (issuer_cik, retrieved_at desc);
create index if not exists sec_companyfacts_observations_lookup_idx
  on public.sec_companyfacts_observations (issuer_cik, concept, period_end);
create index if not exists sec_filing_evidence_raw_documents_issuer_idx
  on public.sec_filing_evidence_raw_documents (issuer_cik, accession);
create index if not exists sec_filing_evidence_documents_issuer_idx
  on public.sec_filing_evidence_documents (issuer_cik, accession, parser_version);
create index if not exists sec_filing_evidence_observations_lookup_idx
  on public.sec_filing_evidence_observations (issuer_cik, accession, concept, period_end);
create index if not exists sec_canonical_derived_metrics_lookup_idx
  on public.sec_canonical_derived_metrics (issuer_cik, ticker, evidence_hash, reconciliation_version);

create or replace function public.reject_sec_canonical_evidence_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'canonical evidence is immutable';
end;
$$;

do $$
declare
  table_name text;
begin
  foreach table_name in array array[
    'sec_companyfacts_raw',
    'sec_companyfacts_observations',
    'sec_filing_evidence_raw_documents',
    'sec_filing_evidence_documents',
    'sec_filing_evidence_observations',
    'sec_canonical_derived_metrics',
    'sec_canonical_snapshot_integrity'
  ]
  loop
    execute format('drop trigger if exists %I_immutable on public.%I', table_name, table_name);
    execute format(
      'create trigger %I_immutable before update or delete on public.%I for each row execute function public.reject_sec_canonical_evidence_change()',
      table_name,
      table_name
    );
  end loop;
end;
$$;

create or replace function public.insert_sec_companyfacts_evidence(p_raw jsonb, p_observations jsonb)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  raw_key text;
  observation jsonb;
  observation_key text;
begin
  if p_raw is null or pg_catalog.jsonb_typeof(p_raw) <> 'object' then
    raise exception 'Companyfacts raw evidence is required';
  end if;
  if pg_catalog.jsonb_typeof(p_observations) <> 'array' then
    raise exception 'Companyfacts observations must be an array';
  end if;
  if coalesce(p_raw->>'issuer_cik', '') !~ '^[0-9]{10}$' then
    raise exception 'issuer CIK rejected';
  end if;
  if coalesce(p_raw->>'content_hash', '') = '' or coalesce(p_raw->>'raw_payload', '') = '' then
    raise exception 'content hash and raw payload are required';
  end if;
  if coalesce(p_raw->>'source_url', '') = '' or coalesce(p_raw->>'retrieved_at', '') = '' then
    raise exception 'source URL and retrieval timestamp are required';
  end if;

  raw_key := pg_catalog.concat_ws('|', p_raw->>'issuer_cik', p_raw->>'content_hash');
  insert into public.sec_companyfacts_raw (
    raw_id, issuer_cik, source_url, source_identity, retrieved_at, content_hash, raw_payload
  ) values (
    raw_key,
    p_raw->>'issuer_cik',
    p_raw->>'source_url',
    coalesce(p_raw->>'source_identity', p_raw->>'issuer_cik'),
    (p_raw->>'retrieved_at')::timestamptz,
    p_raw->>'content_hash',
    p_raw->>'raw_payload'
  )
  on conflict (issuer_cik, content_hash) do nothing;

  for observation in select value from pg_catalog.jsonb_array_elements(p_observations)
  loop
    if coalesce(observation->>'issuer_cik', p_raw->>'issuer_cik') <> p_raw->>'issuer_cik' then
      raise exception 'Companyfacts observation CIK does not match the issuer';
    end if;
    observation_key := pg_catalog.concat_ws(
      '|',
      raw_key,
      observation->>'taxonomy',
      observation->>'concept',
      observation->>'unit',
      coalesce(observation->>'period_start', ''),
      observation->>'period_end',
      coalesce(observation->>'accession', ''),
      coalesce(observation->'dimensions', '[]'::jsonb)::text
    );
    insert into public.sec_companyfacts_observations (
      observation_id, raw_id, issuer_cik, ticker, accession, taxonomy, concept, unit, numeric_value,
      scale, decimals, period_start, period_end, filed, form, dimensions, parser_version, content_hash,
      observation_status, rejection_reason
    ) values (
      observation_key,
      raw_key,
      p_raw->>'issuer_cik',
      observation->>'ticker',
      observation->>'accession',
      observation->>'taxonomy',
      observation->>'concept',
      observation->>'unit',
      (observation->>'numeric_value')::numeric,
      nullif(observation->>'scale', '')::integer,
      observation->>'decimals',
      nullif(observation->>'period_start', '')::date,
      (observation->>'period_end')::date,
      nullif(observation->>'filed', '')::date,
      observation->>'form',
      coalesce(observation->'dimensions', '[]'::jsonb),
      observation->>'parser_version',
      p_raw->>'content_hash',
      coalesce(observation->>'observation_status', 'preserved'),
      observation->>'rejection_reason'
    )
    on conflict (observation_id) do nothing;
  end loop;

  return raw_key;
end;
$$;

create or replace function public.insert_sec_filing_evidence(p_document jsonb, p_observations jsonb)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  raw_key text;
  document_key text;
  observation jsonb;
  observation_key text;
  entity_cik text;
begin
  if p_document is null or pg_catalog.jsonb_typeof(p_document) <> 'object' then
    raise exception 'filing evidence document is required';
  end if;
  if pg_catalog.jsonb_typeof(p_observations) <> 'array' then
    raise exception 'filing evidence observations must be an array';
  end if;
  if coalesce(p_document->>'issuer_cik', '') !~ '^[0-9]{10}$' then
    raise exception 'issuer CIK rejected';
  end if;
  if coalesce(p_document->>'accession', '') = '' or coalesce(p_document->>'document', '') = '' then
    raise exception 'accession and document identity are required';
  end if;
  if coalesce(p_document->>'parser_version', '') = '' or coalesce(p_document->>'content_hash', '') = '' or coalesce(p_document->>'source_hash', '') = '' then
    raise exception 'parser version and content hashes are required';
  end if;
  if coalesce(p_document->>'raw_document', '') = '' then
    raise exception 'raw filing document is required';
  end if;

  raw_key := pg_catalog.concat_ws('|', p_document->>'issuer_cik', p_document->>'accession', p_document->>'document', p_document->>'content_hash');
  document_key := pg_catalog.concat_ws('|', p_document->>'issuer_cik', p_document->>'accession', p_document->>'document', p_document->>'parser_version', p_document->>'content_hash');

  insert into public.sec_filing_evidence_raw_documents (
    raw_document_id, issuer_cik, accession, document, source_url, retrieved_at, content_hash, raw_document, archive_reference
  ) values (
    raw_key,
    p_document->>'issuer_cik',
    p_document->>'accession',
    p_document->>'document',
    p_document->>'source_url',
    nullif(p_document->>'retrieved_at', '')::timestamptz,
    p_document->>'content_hash',
    p_document->>'raw_document',
    p_document->>'archive_reference'
  )
  on conflict (issuer_cik, accession, document, content_hash) do nothing;

  insert into public.sec_filing_evidence_documents (
    document_id, raw_document_id, issuer_cik, ticker, listed_security_class, share_class_identifier,
    accession, document, form, filing_date, report_date, fiscal_year, fiscal_period,
    parser_version, content_hash, source_hash, amendment_of_accession, supersedes_accession, evidence_status
  ) values (
    document_key, raw_key, p_document->>'issuer_cik', p_document->>'ticker', p_document->>'listed_security_class',
    p_document->>'share_class_identifier', p_document->>'accession', p_document->>'document', p_document->>'form',
    nullif(p_document->>'filing_date', '')::date, nullif(p_document->>'report_date', '')::date,
    nullif(p_document->>'fiscal_year', '')::integer, p_document->>'fiscal_period', p_document->>'parser_version',
    p_document->>'content_hash', p_document->>'source_hash', p_document->>'amendment_of_accession',
    p_document->>'supersedes_accession', coalesce(p_document->>'evidence_status', 'preserved')
  )
  on conflict (issuer_cik, accession, document, parser_version, content_hash) do nothing;

  for observation in select value from pg_catalog.jsonb_array_elements(p_observations)
  loop
    if coalesce(observation->>'concept', '') like 'metric:%' then
      raise exception 'filing evidence cannot store canonical metrics';
    end if;
    entity_cik := pg_catalog.regexp_replace(coalesce(observation->>'entity_identifier', ''), '\D', '', 'g');
    if entity_cik = '' or pg_catalog.lpad(entity_cik, 10, '0') <> p_document->>'issuer_cik' then
      raise exception 'filing entity CIK does not match the issuer';
    end if;
    observation_key := pg_catalog.concat_ws('|', document_key, observation->>'context_id', observation->>'qualified_concept', coalesce(observation->'dimensions', '[]'::jsonb)::text);
    insert into public.sec_filing_evidence_observations (
      observation_id, document_id, issuer_cik, accession, context_id, taxonomy, concept, qualified_concept,
      raw_value, numeric_value, normalized_value, unit, normalized_unit, scale, decimals, period_start, period_end,
      instant, fiscal_period, entity_identifier, listed_security_class, share_class_identifier, dimensions,
      observation_status, rejection_reason, scoring_eligible
    ) values (
      observation_key, document_key, p_document->>'issuer_cik', p_document->>'accession', observation->>'context_id',
      observation->>'taxonomy', observation->>'concept', observation->>'qualified_concept', observation->>'raw_value',
      nullif(observation->>'numeric_value', '')::numeric, nullif(observation->>'normalized_value', '')::numeric,
      observation->>'unit', observation->>'normalized_unit', nullif(observation->>'scale', '')::integer, observation->>'decimals',
      nullif(observation->>'period_start', '')::date, nullif(observation->>'period_end', '')::date, nullif(observation->>'instant', '')::date,
      observation->>'fiscal_period', pg_catalog.lpad(entity_cik, 10, '0'), observation->>'listed_security_class',
      observation->>'share_class_identifier', coalesce(observation->'dimensions', '[]'::jsonb),
      coalesce(observation->>'observation_status', 'preserved'), observation->>'rejection_reason', false
    )
    on conflict (document_id, context_id, qualified_concept, dimensions) do nothing;
  end loop;

  return document_key;
end;
$$;

alter table public.sec_companyfacts_raw enable row level security;
alter table public.sec_companyfacts_observations enable row level security;
alter table public.sec_filing_evidence_raw_documents enable row level security;
alter table public.sec_filing_evidence_documents enable row level security;
alter table public.sec_filing_evidence_observations enable row level security;
alter table public.sec_canonical_derived_metrics enable row level security;
alter table public.sec_canonical_snapshot_integrity enable row level security;

revoke all on table public.sec_companyfacts_raw from public, anon, authenticated, service_role, sec_ticker_ingest;
revoke all on table public.sec_companyfacts_observations from public, anon, authenticated, service_role, sec_ticker_ingest;
revoke all on table public.sec_filing_evidence_raw_documents from public, anon, authenticated, service_role, sec_ticker_ingest;
revoke all on table public.sec_filing_evidence_documents from public, anon, authenticated, service_role, sec_ticker_ingest;
revoke all on table public.sec_filing_evidence_observations from public, anon, authenticated, service_role, sec_ticker_ingest;
revoke all on table public.sec_canonical_derived_metrics from public, anon, authenticated, service_role, sec_ticker_ingest;
revoke all on table public.sec_canonical_snapshot_integrity from public, anon, authenticated, service_role, sec_ticker_ingest;
revoke all on function public.insert_sec_companyfacts_evidence(jsonb, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.insert_sec_filing_evidence(jsonb, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.reject_sec_canonical_evidence_change() from public, anon, authenticated, service_role, sec_ticker_ingest;

grant select on table public.sec_companyfacts_raw to service_role;
grant select on table public.sec_companyfacts_observations to service_role;
grant select on table public.sec_filing_evidence_raw_documents to service_role;
grant select on table public.sec_filing_evidence_documents to service_role;
grant select on table public.sec_filing_evidence_observations to service_role;
grant select on table public.sec_canonical_derived_metrics to service_role;
grant select on table public.sec_canonical_snapshot_integrity to service_role;
grant execute on function public.insert_sec_companyfacts_evidence(jsonb, jsonb) to sec_ticker_ingest;
grant execute on function public.insert_sec_filing_evidence(jsonb, jsonb) to sec_ticker_ingest;
