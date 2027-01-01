-- DRAFT ONLY. Do not apply to any database.
-- Phase 8 filing-evidence persistence proposal.
-- Additive: creates new tables and one restricted writer. It does not alter
-- public.sec_statement_facts, public.sec_fact_observations, or existing SEC writers.
-- Raw filing documents, document metadata, and parsed observations are stored separately.
-- Filing evidence is not a canonical metric store. scoring_eligible is constrained false.
-- Direct table writes are revoked. Inserts occur only through the restricted function.

create table if not exists public.sec_filing_evidence_raw_documents (
  raw_document_id text primary key,
  issuer_cik text not null,
  accession text not null,
  document text not null,
  content_hash text not null,
  raw_document text not null,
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

create index if not exists sec_filing_evidence_raw_documents_issuer_idx
  on public.sec_filing_evidence_raw_documents (issuer_cik, accession);

create index if not exists sec_filing_evidence_documents_issuer_idx
  on public.sec_filing_evidence_documents (issuer_cik, accession, parser_version);

create index if not exists sec_filing_evidence_observations_lookup_idx
  on public.sec_filing_evidence_observations (issuer_cik, accession, concept, period_end);

create or replace function public.reject_sec_filing_evidence_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'sec filing evidence is immutable';
end;
$$;

drop trigger if exists sec_filing_evidence_raw_documents_immutable on public.sec_filing_evidence_raw_documents;
create trigger sec_filing_evidence_raw_documents_immutable
  before update or delete on public.sec_filing_evidence_raw_documents
  for each row execute function public.reject_sec_filing_evidence_change();

drop trigger if exists sec_filing_evidence_documents_immutable on public.sec_filing_evidence_documents;
create trigger sec_filing_evidence_documents_immutable
  before update or delete on public.sec_filing_evidence_documents
  for each row execute function public.reject_sec_filing_evidence_change();

drop trigger if exists sec_filing_evidence_observations_immutable on public.sec_filing_evidence_observations;
create trigger sec_filing_evidence_observations_immutable
  before update or delete on public.sec_filing_evidence_observations
  for each row execute function public.reject_sec_filing_evidence_change();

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
  if coalesce(p_document->>'scoring_eligible', 'false') <> 'false' then
    raise exception 'filing evidence cannot be scoring eligible';
  end if;

  raw_key := pg_catalog.concat_ws(
    '|',
    p_document->>'issuer_cik',
    p_document->>'accession',
    p_document->>'document',
    p_document->>'content_hash'
  );
  document_key := pg_catalog.concat_ws(
    '|',
    p_document->>'issuer_cik',
    p_document->>'accession',
    p_document->>'document',
    p_document->>'parser_version',
    p_document->>'content_hash'
  );

  insert into public.sec_filing_evidence_raw_documents (
    raw_document_id, issuer_cik, accession, document, content_hash, raw_document
  ) values (
    raw_key,
    p_document->>'issuer_cik',
    p_document->>'accession',
    p_document->>'document',
    p_document->>'content_hash',
    p_document->>'raw_document'
  )
  on conflict (issuer_cik, accession, document, content_hash) do nothing;

  insert into public.sec_filing_evidence_documents (
    document_id, raw_document_id, issuer_cik, ticker, listed_security_class, share_class_identifier,
    accession, document, form, filing_date, report_date, fiscal_year, fiscal_period,
    parser_version, content_hash, source_hash, amendment_of_accession, supersedes_accession,
    evidence_status
  ) values (
    document_key,
    raw_key,
    p_document->>'issuer_cik',
    p_document->>'ticker',
    p_document->>'listed_security_class',
    p_document->>'share_class_identifier',
    p_document->>'accession',
    p_document->>'document',
    p_document->>'form',
    nullif(p_document->>'filing_date', '')::date,
    nullif(p_document->>'report_date', '')::date,
    nullif(p_document->>'fiscal_year', '')::integer,
    p_document->>'fiscal_period',
    p_document->>'parser_version',
    p_document->>'content_hash',
    p_document->>'source_hash',
    p_document->>'amendment_of_accession',
    p_document->>'supersedes_accession',
    coalesce(p_document->>'evidence_status', 'preserved')
  )
  on conflict (issuer_cik, accession, document, parser_version, content_hash) do nothing;

  for observation in select value from pg_catalog.jsonb_array_elements(p_observations)
  loop
    if coalesce(observation->>'concept', '') like 'metric:%' then
      raise exception 'filing evidence cannot store canonical metrics';
    end if;
    if coalesce(observation->>'scoring_eligible', 'false') <> 'false' then
      raise exception 'filing evidence cannot be scoring eligible';
    end if;
    entity_cik := pg_catalog.regexp_replace(coalesce(observation->>'entity_identifier', ''), '\D', '', 'g');
    if entity_cik = '' or pg_catalog.lpad(entity_cik, 10, '0') <> p_document->>'issuer_cik' then
      raise exception 'filing entity CIK does not match the issuer';
    end if;
    observation_key := pg_catalog.concat_ws(
      '|',
      document_key,
      observation->>'context_id',
      observation->>'qualified_concept',
      coalesce(observation->'dimensions', '[]'::jsonb)::text
    );
    insert into public.sec_filing_evidence_observations (
      observation_id, document_id, issuer_cik, accession, context_id, taxonomy, concept,
      qualified_concept, raw_value, numeric_value, normalized_value, unit, normalized_unit,
      scale, decimals, period_start, period_end, instant, fiscal_period, entity_identifier,
      listed_security_class, share_class_identifier, dimensions, observation_status,
      rejection_reason, scoring_eligible
    ) values (
      observation_key,
      document_key,
      p_document->>'issuer_cik',
      p_document->>'accession',
      observation->>'context_id',
      observation->>'taxonomy',
      observation->>'concept',
      observation->>'qualified_concept',
      observation->>'raw_value',
      nullif(observation->>'numeric_value', '')::numeric,
      nullif(observation->>'normalized_value', '')::numeric,
      observation->>'unit',
      observation->>'normalized_unit',
      nullif(observation->>'scale', '')::integer,
      observation->>'decimals',
      nullif(observation->>'period_start', '')::date,
      nullif(observation->>'period_end', '')::date,
      nullif(observation->>'instant', '')::date,
      observation->>'fiscal_period',
      pg_catalog.lpad(entity_cik, 10, '0'),
      observation->>'listed_security_class',
      observation->>'share_class_identifier',
      coalesce(observation->'dimensions', '[]'::jsonb),
      coalesce(observation->>'observation_status', 'preserved'),
      observation->>'rejection_reason',
      false
    )
    on conflict (document_id, context_id, qualified_concept, dimensions) do nothing;
  end loop;

  return document_key;
end;
$$;

alter table public.sec_filing_evidence_raw_documents enable row level security;
alter table public.sec_filing_evidence_documents enable row level security;
alter table public.sec_filing_evidence_observations enable row level security;

revoke all on table public.sec_filing_evidence_raw_documents from public, anon, authenticated, service_role, sec_ticker_ingest;
revoke all on table public.sec_filing_evidence_documents from public, anon, authenticated, service_role, sec_ticker_ingest;
revoke all on table public.sec_filing_evidence_observations from public, anon, authenticated, service_role, sec_ticker_ingest;
revoke all on function public.insert_sec_filing_evidence(jsonb, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.reject_sec_filing_evidence_change() from public, anon, authenticated, service_role, sec_ticker_ingest;

grant select on table public.sec_filing_evidence_raw_documents to service_role;
grant select on table public.sec_filing_evidence_documents to service_role;
grant select on table public.sec_filing_evidence_observations to service_role;
grant execute on function public.insert_sec_filing_evidence(jsonb, jsonb) to sec_ticker_ingest;

-- Rollback draft, only with separate authorization and after evidence retention review:
-- drop function if exists public.insert_sec_filing_evidence(jsonb, jsonb);
-- drop table if exists public.sec_filing_evidence_observations;
-- drop table if exists public.sec_filing_evidence_documents;
-- drop table if exists public.sec_filing_evidence_raw_documents;
-- drop function if exists public.reject_sec_filing_evidence_change();
-- Do not drop these tables merely to disable the feature if evidence must be retained.
