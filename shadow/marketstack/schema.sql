-- Shadow proposal only. This file has not been applied to Supabase.

create table if not exists public.market_price_bars (
  provider text not null,
  ticker text not null,
  trading_date date not null,
  open numeric,
  high numeric,
  low numeric,
  close numeric check (close is null or close > 0),
  volume numeric,
  adj_close numeric,
  currency text,
  exchange text,
  retrieved_at timestamptz not null,
  validation_status text not null,
  primary key (provider, ticker, trading_date)
);

-- A later response may fill an empty row. It may not replace a validated close
-- that was stored from a newer retrieval.
create or replace function public.keep_newer_market_price()
returns trigger
language plpgsql
as $$
begin
  if old.validation_status = 'valid'
     and old.retrieved_at >= new.retrieved_at then
    return old;
  end if;
  if new.close is null or new.close <= 0 then
    return old;
  end if;
  return new;
end;
$$;
