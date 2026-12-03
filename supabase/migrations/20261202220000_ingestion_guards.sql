-- Job record and overwrite guards for the validated store.
-- Depends on 20261202210000_validated_market_data.sql. Does not drop existing tables.

create table if not exists public.ingestion_runs (
  id bigint generated always as identity primary key,
  job text not null,
  mode text not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  status text not null,
  symbols_seen integer not null default 0,
  symbols_written integer not null default 0,
  api_requests integer not null default 0,
  detail text
);

alter table public.ingestion_runs enable row level security;
revoke all on public.ingestion_runs from anon, authenticated;
grant select, insert, update on public.ingestion_runs to service_role;

create or replace function public.keep_newer_raw_price()
returns trigger
language plpgsql
as $$
begin
  if new.close is null or new.close <= 0 then
    return old;
  end if;
  if old.validation_status = 'valid' and old.retrieved_at > new.retrieved_at then
    return old;
  end if;
  return new;
end;
$$;

drop trigger if exists raw_price_bars_keep_newer on public.raw_price_bars;
create trigger raw_price_bars_keep_newer
  before update on public.raw_price_bars
  for each row execute function public.keep_newer_raw_price();

create or replace function public.keep_newer_normalized_price()
returns trigger
language plpgsql
as $$
begin
  if new.close is null or new.close <= 0 then
    return old;
  end if;
  if old.validation_status = 'valid' and old.retrieved_at > new.retrieved_at then
    return old;
  end if;
  return new;
end;
$$;

drop trigger if exists normalized_price_bars_keep_newer on public.normalized_price_bars;
create trigger normalized_price_bars_keep_newer
  before update on public.normalized_price_bars
  for each row execute function public.keep_newer_normalized_price();

create or replace function public.keep_newer_sec_fact()
returns trigger
language plpgsql
as $$
begin
  if new.value is null and old.value is not null and old.validation_status = 'valid' then
    return old;
  end if;
  if old.validation_status = 'valid' and old.filed is not null and new.filed is not null and old.filed > new.filed then
    return old;
  end if;
  return new;
end;
$$;

drop trigger if exists sec_statement_facts_keep_newer on public.sec_statement_facts;
create trigger sec_statement_facts_keep_newer
  before update on public.sec_statement_facts
  for each row execute function public.keep_newer_sec_fact();
