-- X5.15 Approach B: least-privilege single-ticker SEC ingestion identity.
-- X5.17.1: restricted attributes are established only in CREATE ROLE.
-- Intended for a future separately authorized production migration.
-- Does not replace keep_newer_sec_fact or sec_statement_facts_keep_newer.
-- Role password is set out of band and is not stored in this file.
-- This file does not ALTER SUPERUSER, REPLICATION, or BYPASSRLS attributes.

do $$
declare
  role_row pg_catalog.pg_roles%rowtype;
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'sec_ticker_ingest') then
    create role sec_ticker_ingest
      login
      nosuperuser
      nocreatedb
      nocreaterole
      noinherit
      noreplication
      nobypassrls
      connection limit 2;
  else
    select * into role_row
    from pg_catalog.pg_roles
    where rolname = 'sec_ticker_ingest';

    if role_row.rolsuper
       or role_row.rolcreatedb
       or role_row.rolcreaterole
       or role_row.rolinherit
       or role_row.rolreplication
       or role_row.rolbypassrls
       or not role_row.rolcanlogin
       or role_row.rolconnlimit <> 2 then
      raise exception 'existing sec_ticker_ingest role attributes are not the approved restricted configuration';
    end if;
  end if;
end
$$;

create table if not exists public.sec_ticker_ingest_authz (
  ticker text primary key,
  cik text not null,
  filing_cutoff date not null,
  period_min date not null,
  period_max date not null,
  manifest_hash text not null,
  enabled boolean not null default false
);

create table if not exists public.sec_ticker_ingest_keys (
  ticker text not null,
  concept text not null,
  period_end date not null,
  method text not null,
  primary key (ticker, concept, period_end, method)
);

alter table public.sec_ticker_ingest_authz enable row level security;
alter table public.sec_ticker_ingest_keys enable row level security;

revoke all on table public.sec_ticker_ingest_authz from public, anon, authenticated, service_role, sec_ticker_ingest;
revoke all on table public.sec_ticker_ingest_keys from public, anon, authenticated, service_role, sec_ticker_ingest;

create or replace function public.sec_ticker_ingest_approved_ticker()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select authz.ticker
  from public.sec_ticker_ingest_authz as authz
  where authz.enabled = true
  limit 1
$$;

create or replace function public.upsert_sec_ticker_facts(p_manifest_hash text, p_rows jsonb)
returns setof public.sec_statement_facts
language plpgsql
security definer
set search_path = ''
as $$
declare
  authz public.sec_ticker_ingest_authz%rowtype;
  enabled_count integer;
  item jsonb;
  stored public.sec_statement_facts%rowtype;
  field_name text;
  allowed_fields constant text[] := array[
    'ticker',
    'concept',
    'period_end',
    'method',
    'value',
    'unit',
    'form',
    'accession',
    'filed',
    'retrieved_at',
    'validation_status',
    'limitation'
  ];
begin
  select count(*) into enabled_count
  from public.sec_ticker_ingest_authz as authz_count
  where authz_count.enabled = true;

  if enabled_count <> 1 then
    raise exception 'exactly one enabled ingest authorization is required';
  end if;

  select *
    into authz
  from public.sec_ticker_ingest_authz as authz_row
  where authz_row.enabled = true;

  if p_manifest_hash is distinct from authz.manifest_hash then
    raise exception 'manifest hash rejected';
  end if;

  if p_rows is null or pg_catalog.jsonb_typeof(p_rows) <> 'array' then
    raise exception 'rows must be a JSON array';
  end if;

  if (
    select count(distinct candidate.value->>'ticker')
    from pg_catalog.jsonb_array_elements(p_rows) as candidate(value)
  ) > 1 then
    raise exception 'exactly one ticker is required';
  end if;

  for item in
    select candidate.value
    from pg_catalog.jsonb_array_elements(p_rows) as candidate(value)
  loop
    if pg_catalog.jsonb_typeof(item) <> 'object' then
      raise exception 'candidate must be an object';
    end if;

    for field_name in
      select key_name
      from pg_catalog.jsonb_object_keys(item) as keys(key_name)
    loop
      if not (field_name = any (allowed_fields)) then
        raise exception 'unauthorized candidate field';
      end if;
    end loop;

    if coalesce(item->>'ticker', '') <> authz.ticker then
      raise exception 'ticker rejected';
    end if;

    if coalesce(item->>'concept', '') like 'metric:%'
       or coalesce(item->>'method', '') like 'metric:%' then
      raise exception 'metric write rejected';
    end if;

    if item->>'period_end' is null
       or (item->>'period_end')::date < authz.period_min
       or (item->>'period_end')::date > authz.period_max then
      raise exception 'period outside approved range';
    end if;

    if item->>'filed' is null or (item->>'filed')::date > authz.filing_cutoff then
      raise exception 'filing cutoff rejected';
    end if;

    if not exists (
      select 1
      from public.sec_ticker_ingest_keys as approved
      where approved.ticker = item->>'ticker'
        and approved.concept = item->>'concept'
        and approved.period_end = (item->>'period_end')::date
        and approved.method = item->>'method'
    ) then
      raise exception 'candidate key rejected';
    end if;

    insert into public.sec_statement_facts as stored_row (
      ticker,
      concept,
      period_end,
      value,
      unit,
      form,
      accession,
      filed,
      method,
      retrieved_at,
      validation_status,
      limitation
    ) values (
      item->>'ticker',
      item->>'concept',
      (item->>'period_end')::date,
      nullif(item->>'value', '')::numeric,
      item->>'unit',
      item->>'form',
      item->>'accession',
      (item->>'filed')::date,
      item->>'method',
      coalesce((item->>'retrieved_at')::timestamptz, pg_catalog.now()),
      coalesce(item->>'validation_status', 'valid'),
      item->>'limitation'
    )
    on conflict (ticker, concept, period_end, method) do update
      set value = excluded.value,
          unit = excluded.unit,
          form = excluded.form,
          accession = excluded.accession,
          filed = excluded.filed,
          retrieved_at = excluded.retrieved_at,
          validation_status = excluded.validation_status,
          limitation = excluded.limitation
    returning * into stored;

    return next stored;
  end loop;
end;
$$;

revoke all on function public.sec_ticker_ingest_approved_ticker() from public, anon, authenticated, service_role;
revoke all on function public.upsert_sec_ticker_facts(text, jsonb) from public, anon, authenticated, service_role;

grant connect on database postgres to sec_ticker_ingest;
grant usage on schema public to sec_ticker_ingest;
grant select on table public.sec_statement_facts to sec_ticker_ingest;
grant execute on function public.sec_ticker_ingest_approved_ticker() to sec_ticker_ingest;
grant execute on function public.upsert_sec_ticker_facts(text, jsonb) to sec_ticker_ingest;

revoke insert, update, delete, truncate, references, trigger
  on table public.sec_statement_facts from sec_ticker_ingest;

drop policy if exists sec_statement_facts_ticker_ingest_select on public.sec_statement_facts;
create policy sec_statement_facts_ticker_ingest_select
  on public.sec_statement_facts
  for select
  to sec_ticker_ingest
  using (
    ticker = public.sec_ticker_ingest_approved_ticker()
    and concept not like 'metric:%'
  );
