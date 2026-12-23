-- X5.35 restricted metric writes for the three curated mapper repairs.
-- Raw fact ingest remains on upsert_sec_ticker_facts, which still rejects metric rows.
-- service_role is not granted execute. Table DML is not granted.
-- No ticker is enabled by this file. Production apply requires separate authorization.

create table if not exists public.sec_ticker_metric_authz (
  ticker text primary key,
  cik text not null,
  filing_cutoff date not null,
  period_min date not null,
  period_max date not null,
  manifest_hash text not null,
  enabled boolean not null default false,
  constraint sec_ticker_metric_authz_ticker_check check (ticker in ('MRNA', 'DD', 'CPT'))
);

create table if not exists public.sec_ticker_metric_keys (
  ticker text not null,
  concept text not null,
  period_end date not null,
  method text not null,
  value numeric,
  unit text,
  form text,
  accession text not null,
  filed date not null,
  validation_status text not null,
  primary key (ticker, concept, period_end, method),
  constraint sec_ticker_metric_keys_concept_check check (concept like 'metric:%')
);

alter table public.sec_ticker_metric_authz enable row level security;
alter table public.sec_ticker_metric_keys enable row level security;

revoke all on table public.sec_ticker_metric_authz from public, anon, authenticated, service_role, sec_ticker_ingest;
revoke all on table public.sec_ticker_metric_keys from public, anon, authenticated, service_role, sec_ticker_ingest;

create or replace function public.upsert_sec_ticker_metrics(p_manifest_hash text, p_rows jsonb)
returns setof public.sec_statement_facts
language plpgsql
security definer
set search_path = ''
as $$
declare
  authz public.sec_ticker_metric_authz%rowtype;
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
  from public.sec_ticker_metric_authz as authz_count
  where authz_count.enabled = true;

  if enabled_count <> 1 then
    raise exception 'exactly one enabled metric authorization is required';
  end if;

  select *
    into authz
  from public.sec_ticker_metric_authz as authz_row
  where authz_row.enabled = true;

  if p_manifest_hash is distinct from authz.manifest_hash then
    raise exception 'manifest hash rejected';
  end if;

  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'metric rows rejected';
  end if;

  for item in
    select value from jsonb_array_elements(p_rows)
  loop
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

    if coalesce(item->>'concept', '') not like 'metric:%' then
      raise exception 'non-metric write rejected';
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
      from public.sec_ticker_metric_keys as approved
      where approved.ticker = item->>'ticker'
        and approved.concept = item->>'concept'
        and approved.period_end = (item->>'period_end')::date
        and approved.method = item->>'method'
        and approved.value is not distinct from nullif(item->>'value', '')::numeric
        and approved.unit is not distinct from item->>'unit'
        and approved.form is not distinct from item->>'form'
        and approved.accession = item->>'accession'
        and approved.filed = (item->>'filed')::date
        and approved.validation_status = coalesce(item->>'validation_status', 'valid')
    ) then
      raise exception 'candidate row differs from approved evidence';
    end if;

    select *
      into stored
    from public.sec_statement_facts as existing
    where existing.ticker = item->>'ticker'
      and existing.concept = item->>'concept'
      and existing.period_end = (item->>'period_end')::date
      and existing.method = item->>'method';

    if found then
      if stored.value is not distinct from nullif(item->>'value', '')::numeric
         and stored.accession is not distinct from item->>'accession'
         and stored.filed is not distinct from (item->>'filed')::date
         and stored.validation_status = coalesce(item->>'validation_status', 'valid') then
        return next stored;
        continue;
      end if;
      raise exception 'existing metric row differs; approved repair is insert-only';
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
    returning * into stored;

    return next stored;
  end loop;
end;
$$;

revoke all on function public.upsert_sec_ticker_metrics(text, jsonb) from public, anon, authenticated, service_role;

do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'sec_ticker_ingest') then
    grant execute on function public.upsert_sec_ticker_metrics(text, jsonb) to sec_ticker_ingest;
  end if;
end
$$;
