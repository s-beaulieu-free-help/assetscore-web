-- X5.35 bounded on-demand fundamentals expiry.
-- Direct table access stays revoked. This function expires only fundamentals
-- timestamps so the next SEC refresh uses the corrected mapper. Prices are unchanged.
-- service_role may execute the function. anon and authenticated may not.

create or replace function public.expire_on_demand_fundamentals(p_ticker text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.on_demand_cache_state%rowtype;
  v_now timestamptz := timezone('utc', now());
begin
  if p_ticker is null or p_ticker !~ '^[A-Z][A-Z0-9.-]{0,9}$' then
    raise exception 'invalid ticker';
  end if;

  select * into v_row
  from public.on_demand_cache_state as cache
  where cache.ticker = p_ticker;

  if not found then
    return jsonb_build_object(
      'ticker', p_ticker,
      'found', false,
      'expired', false,
      'price_expires_at', null,
      'fundamentals_expires_at', null
    );
  end if;

  if v_row.fundamentals_expires_at is null or v_row.fundamentals_expires_at <= v_now then
    return jsonb_build_object(
      'ticker', v_row.ticker,
      'found', true,
      'expired', false,
      'price_expires_at', v_row.price_expires_at,
      'fundamentals_expires_at', v_row.fundamentals_expires_at
    );
  end if;

  update public.on_demand_cache_state as cache
  set fundamentals_expires_at = v_now,
      updated_at = v_now
  where cache.ticker = p_ticker
  returning * into v_row;

  return jsonb_build_object(
    'ticker', v_row.ticker,
    'found', true,
    'expired', true,
    'price_expires_at', v_row.price_expires_at,
    'fundamentals_expires_at', v_row.fundamentals_expires_at
  );
end;
$$;

revoke all on function public.expire_on_demand_fundamentals(text) from public;

do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke all on function public.expire_on_demand_fundamentals(text) from anon;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke all on function public.expire_on_demand_fundamentals(text) from authenticated;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'service_role') then
    grant execute on function public.expire_on_demand_fundamentals(text) to service_role;
  end if;
end
$$;
