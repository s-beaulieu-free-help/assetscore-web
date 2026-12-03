-- Proposal for the post-FMP store. Not applied by this migration file's presence alone.
-- A newer retrieval must not replace a validated row. An empty close must not replace a price.

create table if not exists public.raw_price_bars (
  ticker text not null,
  trading_date date not null,
  open numeric,
  high numeric,
  low numeric,
  close numeric check (close > 0),
  volume numeric,
  currency text,
  exchange text,
  source text not null default 'marketstack',
  retrieved_at timestamptz not null,
  validation_status text not null,
  primary key (ticker, trading_date, source)
);

create table if not exists public.normalized_price_bars (
  ticker text not null,
  trading_date date not null,
  open numeric,
  high numeric,
  low numeric,
  close numeric check (close > 0),
  split_factor numeric not null check (split_factor > 0),
  normalization_version text not null,
  source text not null default 'marketstack',
  retrieved_at timestamptz not null,
  validation_status text not null,
  primary key (ticker, trading_date, normalization_version)
);

create table if not exists public.corporate_actions (
  ticker text not null,
  action_date date not null,
  factor numeric,
  source text not null,
  retrieved_at timestamptz not null,
  primary key (ticker, action_date, source)
);

create table if not exists public.normalization_decisions (
  id bigint generated always as identity primary key,
  ticker text not null,
  published_date date not null,
  effective_date date,
  factor numeric,
  action text not null,
  reason text not null,
  observed_jump numeric,
  normalization_version text not null,
  decided_at timestamptz not null
);

create table if not exists public.latest_prices (
  ticker text primary key,
  trading_date date not null,
  close numeric not null check (close > 0),
  currency text,
  exchange text,
  retrieved_at timestamptz not null,
  validation_status text not null
);

create table if not exists public.sec_statement_facts (
  ticker text not null,
  concept text not null,
  period_end date not null,
  value numeric,
  unit text,
  form text,
  accession text,
  filed date,
  method text not null,
  retrieved_at timestamptz not null,
  validation_status text not null,
  limitation text,
  primary key (ticker, concept, period_end, method)
);

alter table public.raw_price_bars enable row level security;
alter table public.normalized_price_bars enable row level security;
alter table public.corporate_actions enable row level security;
alter table public.normalization_decisions enable row level security;
alter table public.latest_prices enable row level security;
alter table public.sec_statement_facts enable row level security;

revoke all on public.raw_price_bars, public.normalized_price_bars, public.corporate_actions, public.normalization_decisions, public.latest_prices, public.sec_statement_facts from anon, authenticated;
grant select on public.latest_prices, public.normalized_price_bars, public.sec_statement_facts to authenticated;
grant select, insert, update on public.raw_price_bars, public.normalized_price_bars, public.corporate_actions, public.normalization_decisions, public.latest_prices, public.sec_statement_facts to service_role;

create or replace function public.keep_validated_latest_price()
returns trigger
language plpgsql
as $$
begin
  if old.validation_status = 'valid' and old.retrieved_at >= new.retrieved_at then
    return old;
  end if;
  if new.close is null or new.close <= 0 then
    return old;
  end if;
  return new;
end;
$$;

drop trigger if exists latest_prices_keep_validated on public.latest_prices;
create trigger latest_prices_keep_validated
  before update on public.latest_prices
  for each row execute function public.keep_validated_latest_price();
