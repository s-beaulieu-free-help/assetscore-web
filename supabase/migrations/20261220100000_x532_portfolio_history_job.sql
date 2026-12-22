-- X5.32: least-privilege portfolio-history job access.
-- The scheduled job keeps the existing service_role workflow identity.
-- It does not receive table SELECT on user portfolios or holdings.
-- User RLS policies are unchanged. No dedicated portfolio-history login exists.
-- SECURITY DEFINER functions run with search_path = pg_catalog and use
-- schema-qualified application tables so untrusted objects cannot redirect them.

create or replace function public.portfolio_history_job_portfolios()
returns table (id uuid)
language sql
stable
security definer
set search_path = pg_catalog
as $$
  select portfolios.id
  from public.portfolios
  order by portfolios.id;
$$;

create or replace function public.portfolio_history_job_holdings()
returns table (portfolio_id uuid, ticker text, shares numeric)
language sql
stable
security definer
set search_path = pg_catalog
as $$
  select portfolio_stocks.portfolio_id, portfolio_stocks.ticker, portfolio_stocks.shares
  from public.portfolio_stocks
  where portfolio_stocks.shares is not null
    and portfolio_stocks.shares > 0
  order by portfolio_stocks.portfolio_id, portfolio_stocks.ticker;
$$;

create or replace function public.publish_portfolio_history_snapshot(p_days jsonb, p_holdings jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  day_count integer := 0;
  holding_count integer := 0;
begin
  if p_days is null or pg_catalog.jsonb_typeof(p_days) <> 'array' then
    raise exception 'portfolio history days payload must be an array';
  end if;
  if p_holdings is null or pg_catalog.jsonb_typeof(p_holdings) <> 'array' then
    raise exception 'portfolio holding history payload must be an array';
  end if;

  if exists (
    select 1
    from pg_catalog.jsonb_array_elements(p_days) as item
    where pg_catalog.jsonb_typeof(item) <> 'object'
       or nullif(item->>'portfolio_id', '') is null
       or nullif(item->>'snapshot_date', '') is null
  ) then
    raise exception 'portfolio history days require portfolio_id and snapshot_date';
  end if;

  if exists (
    select 1
    from pg_catalog.jsonb_array_elements(p_holdings) as item
    where pg_catalog.jsonb_typeof(item) <> 'object'
       or nullif(item->>'portfolio_id', '') is null
       or nullif(item->>'snapshot_date', '') is null
       or nullif(item->>'ticker', '') is null
       or nullif(item->>'shares', '') is null
  ) then
    raise exception 'portfolio holding history requires portfolio_id, snapshot_date, ticker, and shares';
  end if;

  perform
    (item->>'portfolio_id')::uuid,
    (item->>'snapshot_date')::date
  from pg_catalog.jsonb_array_elements(p_days) as item;

  perform
    (item->>'portfolio_id')::uuid,
    (item->>'snapshot_date')::date,
    (item->>'shares')::numeric,
    nullif(item->>'close_price', '')::numeric,
    nullif(item->>'price_date', '')::date,
    nullif(item->>'market_value', '')::numeric,
    nullif(item->>'allocation_percent', '')::numeric
  from pg_catalog.jsonb_array_elements(p_holdings) as item;

  if exists (
    select 1
    from pg_catalog.jsonb_array_elements(p_days) as item
    where not exists (
      select 1
      from public.portfolios
      where portfolios.id = (item->>'portfolio_id')::uuid
    )
  ) or exists (
    select 1
    from pg_catalog.jsonb_array_elements(p_holdings) as item
    where not exists (
      select 1
      from public.portfolios
      where portfolios.id = (item->>'portfolio_id')::uuid
    )
  ) then
    raise exception 'portfolio history requires an existing portfolio';
  end if;

  insert into public.portfolio_history_days (portfolio_id, snapshot_date, currency)
  select
    (item->>'portfolio_id')::uuid,
    (item->>'snapshot_date')::date,
    coalesce(nullif(item->>'currency', ''), 'USD')
  from pg_catalog.jsonb_array_elements(p_days) as item
  on conflict (portfolio_id, snapshot_date) do nothing;
  get diagnostics day_count = row_count;

  insert into public.portfolio_holding_history (
    portfolio_id,
    snapshot_date,
    ticker,
    shares,
    close_price,
    price_date,
    market_value,
    allocation_percent,
    currency
  )
  select
    (item->>'portfolio_id')::uuid,
    (item->>'snapshot_date')::date,
    upper(item->>'ticker'),
    (item->>'shares')::numeric,
    nullif(item->>'close_price', '')::numeric,
    nullif(item->>'price_date', '')::date,
    nullif(item->>'market_value', '')::numeric,
    nullif(item->>'allocation_percent', '')::numeric,
    coalesce(nullif(item->>'currency', ''), 'USD')
  from pg_catalog.jsonb_array_elements(p_holdings) as item
  on conflict (portfolio_id, snapshot_date, ticker) do nothing;
  get diagnostics holding_count = row_count;

  if exists (
    select 1
    from pg_catalog.jsonb_array_elements(p_holdings) as holding
    where not exists (
      select 1
      from public.portfolio_history_days as day
      where day.portfolio_id = (holding->>'portfolio_id')::uuid
        and day.snapshot_date = (holding->>'snapshot_date')::date
    )
  ) then
    raise exception 'portfolio holding history requires a matching history day';
  end if;

  return pg_catalog.jsonb_build_object(
    'days_inserted', day_count,
    'holdings_inserted', holding_count
  );
end;
$$;

alter function public.portfolio_history_job_portfolios() owner to postgres;
alter function public.portfolio_history_job_holdings() owner to postgres;
alter function public.publish_portfolio_history_snapshot(jsonb, jsonb) owner to postgres;

revoke all on function public.portfolio_history_job_portfolios() from public, anon, authenticated;
revoke all on function public.portfolio_history_job_holdings() from public, anon, authenticated;
revoke all on function public.publish_portfolio_history_snapshot(jsonb, jsonb) from public, anon, authenticated;

grant execute on function public.portfolio_history_job_portfolios() to service_role;
grant execute on function public.portfolio_history_job_holdings() to service_role;
grant execute on function public.publish_portfolio_history_snapshot(jsonb, jsonb) to service_role;
