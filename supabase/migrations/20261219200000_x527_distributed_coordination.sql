-- X5.27 durable Marketstack quota accounting, shared on-demand cache, and refresh leases.
-- Prepared for isolated validation. Presence of this file does not apply it to production.
-- Monthly periods use the UTC calendar month.

create table if not exists public.marketstack_quota_policy (
  id integer primary key default 1 check (id = 1),
  monthly_limit integer not null check (monthly_limit > 0),
  curated_limit integer not null check (curated_limit >= 0),
  on_demand_limit integer not null check (on_demand_limit >= 0),
  reserved_limit integer not null check (reserved_limit >= 0),
  safety_margin integer not null check (safety_margin >= 0),
  updated_at timestamptz not null default timezone('utc', now())
);

insert into public.marketstack_quota_policy (
  id, monthly_limit, curated_limit, on_demand_limit, reserved_limit, safety_margin
) values (1, 100000, 65000, 20000, 10000, 5000)
on conflict (id) do nothing;

create table if not exists public.marketstack_quota_period_usage (
  period_key text not null,
  pipeline text not null check (pipeline in ('curated', 'on_demand', 'reserved')),
  reserved_outstanding integer not null default 0 check (reserved_outstanding >= 0),
  confirmed_consumed integer not null default 0 check (confirmed_consumed >= 0),
  failed_count integer not null default 0 check (failed_count >= 0),
  ambiguous_count integer not null default 0 check (ambiguous_count >= 0),
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  primary key (period_key, pipeline)
);

create table if not exists public.marketstack_quota_reservations (
  id uuid primary key default gen_random_uuid(),
  idempotency_key text not null unique,
  period_key text not null,
  pipeline text not null check (pipeline in ('curated', 'on_demand', 'reserved')),
  endpoint text not null,
  reserved_count integer not null check (reserved_count > 0),
  confirmed_count integer not null default 0 check (confirmed_count >= 0),
  failed_count integer not null default 0 check (failed_count >= 0),
  ambiguous_count integer not null default 0 check (ambiguous_count >= 0),
  status text not null check (status in ('reserved', 'consumed', 'failed', 'ambiguous', 'reconciled', 'cancelled')),
  job_id text not null,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create table if not exists public.on_demand_cache_state (
  ticker text primary key,
  fundamentals_retrieved_at timestamptz,
  fundamentals_expires_at timestamptz,
  price_retrieved_at timestamptz,
  price_expires_at timestamptz,
  history_retrieved_at timestamptz,
  history_expires_at timestamptz,
  availability_state text not null,
  last_successful_refresh timestamptz,
  last_attempted_refresh timestamptz,
  refresh_status text not null default 'idle',
  cache_generation bigint not null default 0,
  provider_metadata jsonb not null default '{}'::jsonb,
  snapshot jsonb,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create table if not exists public.on_demand_refresh_leases (
  ticker text not null,
  refresh_type text not null check (refresh_type in ('bundle', 'sec', 'price')),
  owner_token text not null,
  fencing_token bigint not null,
  job_id text not null,
  lease_expires_at timestamptz not null,
  status text not null check (status in ('active', 'released', 'expired')),
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  primary key (ticker, refresh_type)
);

alter table public.marketstack_quota_policy enable row level security;
alter table public.marketstack_quota_period_usage enable row level security;
alter table public.marketstack_quota_reservations enable row level security;
alter table public.on_demand_cache_state enable row level security;
alter table public.on_demand_refresh_leases enable row level security;

revoke all on table public.marketstack_quota_policy from public;
revoke all on table public.marketstack_quota_period_usage from public;
revoke all on table public.marketstack_quota_reservations from public;
revoke all on table public.on_demand_cache_state from public;
revoke all on table public.on_demand_refresh_leases from public;

do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke all on table public.marketstack_quota_policy from anon;
    revoke all on table public.marketstack_quota_period_usage from anon;
    revoke all on table public.marketstack_quota_reservations from anon;
    revoke all on table public.on_demand_cache_state from anon;
    revoke all on table public.on_demand_refresh_leases from anon;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke all on table public.marketstack_quota_policy from authenticated;
    revoke all on table public.marketstack_quota_period_usage from authenticated;
    revoke all on table public.marketstack_quota_reservations from authenticated;
    revoke all on table public.on_demand_cache_state from authenticated;
    revoke all on table public.on_demand_refresh_leases from authenticated;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'service_role') then
    revoke all on table public.marketstack_quota_policy from service_role;
    revoke all on table public.marketstack_quota_period_usage from service_role;
    revoke all on table public.marketstack_quota_reservations from service_role;
    revoke all on table public.on_demand_cache_state from service_role;
    revoke all on table public.on_demand_refresh_leases from service_role;
  end if;
end
$$;

create or replace function public.x527_lane_limit(p_pipeline text)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select case p_pipeline
    when 'curated' then policy.curated_limit
    when 'on_demand' then policy.on_demand_limit
    when 'reserved' then policy.reserved_limit
    else null
  end
  from public.marketstack_quota_policy as policy
  where policy.id = 1
$$;

create or replace function public.x527_lane_used(
  p_reserved integer,
  p_confirmed integer,
  p_failed integer,
  p_ambiguous integer
) returns integer
language sql
immutable
security definer
set search_path = ''
as $$
  select coalesce(p_reserved, 0) + coalesce(p_confirmed, 0) + coalesce(p_failed, 0) + coalesce(p_ambiguous, 0)
$$;

create or replace function public.reserve_marketstack_quota(
  p_idempotency_key text,
  p_pipeline text,
  p_endpoint text,
  p_count integer,
  p_job_id text,
  p_now timestamptz default timezone('utc', now())
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_period text;
  v_existing public.marketstack_quota_reservations%rowtype;
  v_policy public.marketstack_quota_policy%rowtype;
  v_lane_limit integer;
  v_lane_used integer;
  v_total_used integer;
  v_id uuid;
begin
  if p_idempotency_key is null or length(p_idempotency_key) < 8 or length(p_idempotency_key) > 160 then
    raise exception 'invalid idempotency key';
  end if;
  if p_pipeline not in ('curated', 'on_demand', 'reserved') then
    raise exception 'invalid pipeline';
  end if;
  if p_endpoint is null or length(p_endpoint) < 1 or length(p_endpoint) > 120 then
    raise exception 'invalid endpoint';
  end if;
  if p_count is null or p_count <= 0 then
    raise exception 'reservation count must be positive';
  end if;
  if p_job_id is null or p_job_id !~ '^[A-Za-z0-9:_-]{1,120}$' then
    raise exception 'invalid job identifier';
  end if;

  v_period := to_char(p_now at time zone 'UTC', 'YYYY-MM');
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('marketstack-quota-' || v_period));

  select * into v_existing
  from public.marketstack_quota_reservations as reservation
  where reservation.idempotency_key = p_idempotency_key;

  if found then
    if v_existing.pipeline <> p_pipeline or v_existing.reserved_count <> p_count or v_existing.job_id <> p_job_id then
      raise exception 'idempotency key conflict';
    end if;
    return jsonb_build_object(
      'id', v_existing.id,
      'status', v_existing.status,
      'period_key', v_existing.period_key,
      'reserved_count', v_existing.reserved_count,
      'duplicate', true
    );
  end if;

  select * into v_policy from public.marketstack_quota_policy as policy where policy.id = 1;
  if not found then
    raise exception 'quota policy is unavailable';
  end if;

  insert into public.marketstack_quota_period_usage (period_key, pipeline)
  values (v_period, 'curated'), (v_period, 'on_demand'), (v_period, 'reserved')
  on conflict (period_key, pipeline) do nothing;

  perform 1
  from public.marketstack_quota_period_usage as usage
  where usage.period_key = v_period
  for update;

  v_lane_limit := public.x527_lane_limit(p_pipeline);

  select public.x527_lane_used(usage.reserved_outstanding, usage.confirmed_consumed, usage.failed_count, usage.ambiguous_count)
    into v_lane_used
  from public.marketstack_quota_period_usage as usage
  where usage.period_key = v_period and usage.pipeline = p_pipeline;

  select coalesce(sum(public.x527_lane_used(usage.reserved_outstanding, usage.confirmed_consumed, usage.failed_count, usage.ambiguous_count)), 0)
    into v_total_used
  from public.marketstack_quota_period_usage as usage
  where usage.period_key = v_period;

  if v_lane_used + p_count > v_lane_limit then
    raise exception 'quota-exhausted';
  end if;
  if v_total_used + p_count > (v_policy.monthly_limit - v_policy.safety_margin) then
    raise exception 'quota-exhausted';
  end if;

  insert into public.marketstack_quota_reservations (
    idempotency_key, period_key, pipeline, endpoint, reserved_count, status, job_id, created_at, updated_at
  ) values (
    p_idempotency_key, v_period, p_pipeline, p_endpoint, p_count, 'reserved', p_job_id,
    timezone('utc', now()), timezone('utc', now())
  ) returning id into v_id;

  update public.marketstack_quota_period_usage as usage
  set reserved_outstanding = usage.reserved_outstanding + p_count,
      updated_at = timezone('utc', now())
  where usage.period_key = v_period and usage.pipeline = p_pipeline;

  return jsonb_build_object(
    'id', v_id,
    'status', 'reserved',
    'period_key', v_period,
    'reserved_count', p_count,
    'duplicate', false
  );
end;
$$;

create or replace function public.finalize_marketstack_quota(
  p_reservation_id uuid,
  p_outcome text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.marketstack_quota_reservations%rowtype;
begin
  if p_outcome not in ('consumed', 'failed', 'ambiguous', 'cancelled') then
    raise exception 'invalid reservation outcome';
  end if;

  select * into v_row
  from public.marketstack_quota_reservations as reservation
  where reservation.id = p_reservation_id
  for update;

  if not found then
    raise exception 'reservation not found';
  end if;
  if v_row.status <> 'reserved' then
    raise exception 'reservation already finalized';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('marketstack-quota-' || v_row.period_key));

  if p_outcome = 'cancelled' then
    update public.marketstack_quota_reservations as reservation
    set status = 'cancelled', updated_at = timezone('utc', now())
    where reservation.id = p_reservation_id;
    update public.marketstack_quota_period_usage as usage
    set reserved_outstanding = usage.reserved_outstanding - v_row.reserved_count,
        updated_at = timezone('utc', now())
    where usage.period_key = v_row.period_key and usage.pipeline = v_row.pipeline;
  elsif p_outcome = 'consumed' then
    update public.marketstack_quota_reservations as reservation
    set status = 'consumed',
        confirmed_count = v_row.reserved_count,
        updated_at = timezone('utc', now())
    where reservation.id = p_reservation_id;
    update public.marketstack_quota_period_usage as usage
    set reserved_outstanding = usage.reserved_outstanding - v_row.reserved_count,
        confirmed_consumed = usage.confirmed_consumed + v_row.reserved_count,
        updated_at = timezone('utc', now())
    where usage.period_key = v_row.period_key and usage.pipeline = v_row.pipeline;
  elsif p_outcome = 'failed' then
    update public.marketstack_quota_reservations as reservation
    set status = 'failed',
        failed_count = v_row.reserved_count,
        updated_at = timezone('utc', now())
    where reservation.id = p_reservation_id;
    update public.marketstack_quota_period_usage as usage
    set reserved_outstanding = usage.reserved_outstanding - v_row.reserved_count,
        failed_count = usage.failed_count + v_row.reserved_count,
        updated_at = timezone('utc', now())
    where usage.period_key = v_row.period_key and usage.pipeline = v_row.pipeline;
  else
    update public.marketstack_quota_reservations as reservation
    set status = 'ambiguous',
        ambiguous_count = v_row.reserved_count,
        updated_at = timezone('utc', now())
    where reservation.id = p_reservation_id;
    update public.marketstack_quota_period_usage as usage
    set reserved_outstanding = usage.reserved_outstanding - v_row.reserved_count,
        ambiguous_count = usage.ambiguous_count + v_row.reserved_count,
        updated_at = timezone('utc', now())
    where usage.period_key = v_row.period_key and usage.pipeline = v_row.pipeline;
  end if;

  return jsonb_build_object('id', p_reservation_id, 'status', p_outcome);
end;
$$;

create or replace function public.reconcile_marketstack_quota(
  p_reservation_id uuid,
  p_actual_count integer
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.marketstack_quota_reservations%rowtype;
  v_charged integer;
  v_delta integer;
  v_policy public.marketstack_quota_policy%rowtype;
  v_total_used integer;
  v_lane_used integer;
  v_lane_limit integer;
begin
  if p_actual_count is null or p_actual_count < 0 then
    raise exception 'invalid actual usage';
  end if;

  select * into v_row
  from public.marketstack_quota_reservations as reservation
  where reservation.id = p_reservation_id
  for update;

  if not found then
    raise exception 'reservation not found';
  end if;
  if v_row.status not in ('consumed', 'failed', 'ambiguous', 'reconciled') then
    raise exception 'reservation cannot be reconciled';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('marketstack-quota-' || v_row.period_key));

  v_charged := v_row.confirmed_count + v_row.failed_count + v_row.ambiguous_count;
  v_delta := p_actual_count - v_charged;

  if v_delta > 0 then
    select * into v_policy from public.marketstack_quota_policy as policy where policy.id = 1;
    select public.x527_lane_used(usage.reserved_outstanding, usage.confirmed_consumed, usage.failed_count, usage.ambiguous_count)
      into v_lane_used
    from public.marketstack_quota_period_usage as usage
    where usage.period_key = v_row.period_key and usage.pipeline = v_row.pipeline;
    select coalesce(sum(public.x527_lane_used(usage.reserved_outstanding, usage.confirmed_consumed, usage.failed_count, usage.ambiguous_count)), 0)
      into v_total_used
    from public.marketstack_quota_period_usage as usage
    where usage.period_key = v_row.period_key;
    v_lane_limit := public.x527_lane_limit(v_row.pipeline);
    if v_lane_used + v_delta > v_lane_limit or v_total_used + v_delta > (v_policy.monthly_limit - v_policy.safety_margin) then
      raise exception 'quota-exhausted';
    end if;
  end if;

  if v_row.status = 'failed' then
    update public.marketstack_quota_period_usage as usage
    set failed_count = usage.failed_count + v_delta,
        updated_at = timezone('utc', now())
    where usage.period_key = v_row.period_key and usage.pipeline = v_row.pipeline;
    update public.marketstack_quota_reservations as reservation
    set failed_count = p_actual_count, status = 'reconciled', updated_at = timezone('utc', now())
    where reservation.id = p_reservation_id;
  elsif v_row.status = 'ambiguous' then
    update public.marketstack_quota_period_usage as usage
    set ambiguous_count = usage.ambiguous_count + v_delta,
        updated_at = timezone('utc', now())
    where usage.period_key = v_row.period_key and usage.pipeline = v_row.pipeline;
    update public.marketstack_quota_reservations as reservation
    set ambiguous_count = p_actual_count, status = 'reconciled', updated_at = timezone('utc', now())
    where reservation.id = p_reservation_id;
  else
    update public.marketstack_quota_period_usage as usage
    set confirmed_consumed = usage.confirmed_consumed + v_delta,
        updated_at = timezone('utc', now())
    where usage.period_key = v_row.period_key and usage.pipeline = v_row.pipeline;
    update public.marketstack_quota_reservations as reservation
    set confirmed_count = p_actual_count, status = 'reconciled', updated_at = timezone('utc', now())
    where reservation.id = p_reservation_id;
  end if;

  return jsonb_build_object('id', p_reservation_id, 'status', 'reconciled', 'actual_count', p_actual_count);
end;
$$;

create or replace function public.read_marketstack_quota_usage(
  p_now timestamptz default timezone('utc', now())
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_period text;
  v_result jsonb;
begin
  v_period := to_char(p_now at time zone 'UTC', 'YYYY-MM');
  select coalesce(jsonb_agg(jsonb_build_object(
    'period_key', usage.period_key,
    'pipeline', usage.pipeline,
    'reserved_outstanding', usage.reserved_outstanding,
    'confirmed_consumed', usage.confirmed_consumed,
    'failed_count', usage.failed_count,
    'ambiguous_count', usage.ambiguous_count,
    'used', public.x527_lane_used(usage.reserved_outstanding, usage.confirmed_consumed, usage.failed_count, usage.ambiguous_count)
  ) order by usage.pipeline), '[]'::jsonb)
    into v_result
  from public.marketstack_quota_period_usage as usage
  where usage.period_key = v_period;
  return jsonb_build_object('period_key', v_period, 'pipelines', v_result);
end;
$$;

create or replace function public.read_on_demand_cache(p_ticker text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_row public.on_demand_cache_state%rowtype;
begin
  if p_ticker is null or p_ticker !~ '^[A-Z][A-Z0-9.-]{0,9}$' then
    raise exception 'invalid ticker';
  end if;
  select * into v_row from public.on_demand_cache_state as cache where cache.ticker = p_ticker;
  if not found then
    return null;
  end if;
  return to_jsonb(v_row);
end;
$$;

create or replace function public.acquire_on_demand_lease(
  p_ticker text,
  p_refresh_type text,
  p_owner_token text,
  p_job_id text,
  p_ttl_ms integer,
  p_now timestamptz default timezone('utc', now())
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.on_demand_refresh_leases%rowtype;
  v_fencing bigint;
  v_conflict boolean := false;
begin
  if p_ticker is null or p_ticker !~ '^[A-Z][A-Z0-9.-]{0,9}$' then
    raise exception 'invalid ticker';
  end if;
  if p_refresh_type not in ('bundle', 'sec', 'price') then
    raise exception 'invalid refresh type';
  end if;
  if p_owner_token is null or p_owner_token !~ '^[A-Za-z0-9-]{8,80}$' then
    raise exception 'invalid owner token';
  end if;
  if p_job_id is null or p_job_id !~ '^[A-Za-z0-9:_-]{1,120}$' then
    raise exception 'invalid job identifier';
  end if;
  if p_ttl_ms is null or p_ttl_ms < 20 or p_ttl_ms > 120000 then
    raise exception 'invalid lease ttl';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('on-demand-lease-' || p_ticker));

  if p_refresh_type = 'bundle' then
    select exists (
      select 1 from public.on_demand_refresh_leases as lease
      where lease.ticker = p_ticker
        and lease.refresh_type in ('sec', 'price')
        and lease.status = 'active'
        and lease.lease_expires_at > p_now
    ) into v_conflict;
  elsif p_refresh_type = 'sec' then
    select exists (
      select 1 from public.on_demand_refresh_leases as lease
      where lease.ticker = p_ticker
        and lease.refresh_type in ('bundle', 'price')
        and lease.status = 'active'
        and lease.lease_expires_at > p_now
    ) into v_conflict;
  else
    select exists (
      select 1 from public.on_demand_refresh_leases as lease
      where lease.ticker = p_ticker
        and lease.refresh_type in ('bundle', 'sec')
        and lease.status = 'active'
        and lease.lease_expires_at > p_now
    ) into v_conflict;
  end if;
  if v_conflict then
    return jsonb_build_object('acquired', false, 'reason', 'conflict');
  end if;

  select * into v_row
  from public.on_demand_refresh_leases as lease
  where lease.ticker = p_ticker and lease.refresh_type = p_refresh_type
  for update;

  if found and v_row.status = 'active' and v_row.lease_expires_at > p_now then
    return jsonb_build_object(
      'acquired', false,
      'reason', 'held',
      'job_id', v_row.job_id,
      'fencing_token', v_row.fencing_token
    );
  end if;

  v_fencing := coalesce(v_row.fencing_token, 0) + 1;

  insert into public.on_demand_refresh_leases (
    ticker, refresh_type, owner_token, fencing_token, job_id, lease_expires_at, status, created_at, updated_at
  ) values (
    p_ticker, p_refresh_type, p_owner_token, v_fencing, p_job_id,
    p_now + make_interval(secs => p_ttl_ms / 1000.0), 'active',
    timezone('utc', now()), timezone('utc', now())
  )
  on conflict (ticker, refresh_type) do update
  set owner_token = excluded.owner_token,
      fencing_token = excluded.fencing_token,
      job_id = excluded.job_id,
      lease_expires_at = excluded.lease_expires_at,
      status = 'active',
      updated_at = timezone('utc', now());

  insert into public.on_demand_cache_state (
    ticker, availability_state, refresh_status, last_attempted_refresh, cache_generation
  ) values (
    p_ticker, 'unavailable', 'refreshing', p_now, 0
  )
  on conflict (ticker) do update
  set refresh_status = 'refreshing',
      last_attempted_refresh = p_now,
      updated_at = timezone('utc', now());

  return jsonb_build_object(
    'acquired', true,
    'owner_token', p_owner_token,
    'fencing_token', v_fencing,
    'job_id', p_job_id
  );
end;
$$;

create or replace function public.renew_on_demand_lease(
  p_ticker text,
  p_refresh_type text,
  p_owner_token text,
  p_fencing_token bigint,
  p_ttl_ms integer,
  p_now timestamptz default timezone('utc', now())
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.on_demand_refresh_leases%rowtype;
begin
  if p_ticker is null or p_ticker !~ '^[A-Z][A-Z0-9.-]{0,9}$' then
    raise exception 'invalid ticker';
  end if;
  select * into v_row
  from public.on_demand_refresh_leases as lease
  where lease.ticker = p_ticker and lease.refresh_type = p_refresh_type
  for update;
  if not found then
    raise exception 'lease not found';
  end if;
  if v_row.owner_token <> p_owner_token or v_row.fencing_token <> p_fencing_token then
    raise exception 'lease ownership violation';
  end if;
  if v_row.status <> 'active' or v_row.lease_expires_at <= p_now then
    raise exception 'lease is not active';
  end if;
  update public.on_demand_refresh_leases as lease
  set lease_expires_at = p_now + make_interval(secs => p_ttl_ms / 1000.0),
      updated_at = timezone('utc', now())
  where lease.ticker = p_ticker and lease.refresh_type = p_refresh_type;
  return jsonb_build_object('renewed', true, 'fencing_token', p_fencing_token);
end;
$$;

create or replace function public.release_on_demand_lease(
  p_ticker text,
  p_refresh_type text,
  p_owner_token text,
  p_fencing_token bigint
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.on_demand_refresh_leases%rowtype;
begin
  if p_ticker is null or p_ticker !~ '^[A-Z][A-Z0-9.-]{0,9}$' then
    raise exception 'invalid ticker';
  end if;
  select * into v_row
  from public.on_demand_refresh_leases as lease
  where lease.ticker = p_ticker and lease.refresh_type = p_refresh_type
  for update;
  if not found then
    raise exception 'lease not found';
  end if;
  if v_row.owner_token <> p_owner_token or v_row.fencing_token <> p_fencing_token then
    raise exception 'lease ownership violation';
  end if;
  update public.on_demand_refresh_leases as lease
  set status = 'released', updated_at = timezone('utc', now())
  where lease.ticker = p_ticker and lease.refresh_type = p_refresh_type;
  return jsonb_build_object('released', true);
end;
$$;

create or replace function public.commit_on_demand_cache(
  p_ticker text,
  p_refresh_type text,
  p_owner_token text,
  p_fencing_token bigint,
  p_snapshot jsonb,
  p_availability text,
  p_price_ttl_ms integer,
  p_fundamentals_ttl_ms integer,
  p_metadata jsonb,
  p_now timestamptz default timezone('utc', now())
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.on_demand_refresh_leases%rowtype;
  v_price numeric;
  v_generation bigint;
  v_scope text;
begin
  if p_ticker is null or p_ticker !~ '^[A-Z][A-Z0-9.-]{0,9}$' then
    raise exception 'invalid ticker';
  end if;
  select * into v_row
  from public.on_demand_refresh_leases as lease
  where lease.ticker = p_ticker and lease.refresh_type = p_refresh_type
  for update;
  if not found then
    raise exception 'lease not found';
  end if;
  if v_row.owner_token <> p_owner_token or v_row.fencing_token <> p_fencing_token then
    raise exception 'stale worker rejected';
  end if;
  if v_row.status <> 'active' or v_row.lease_expires_at <= p_now then
    raise exception 'stale worker rejected';
  end if;

  if p_snapshot is not null then
    v_price := nullif(p_snapshot ->> 'price', '')::numeric;
    if v_price is null or v_price <= 0 then
      raise exception 'missing price rejected';
    end if;
  end if;

  v_scope := coalesce(p_metadata ->> 'refreshScope', p_refresh_type);

  insert into public.on_demand_cache_state (
    ticker, availability_state, refresh_status, cache_generation, snapshot, provider_metadata
  ) values (
    p_ticker, coalesce(p_availability, 'ready'), 'succeeded', 1, p_snapshot, coalesce(p_metadata, '{}'::jsonb)
  )
  on conflict (ticker) do update
  set snapshot = coalesce(excluded.snapshot, public.on_demand_cache_state.snapshot),
      availability_state = excluded.availability_state,
      refresh_status = 'succeeded',
      cache_generation = public.on_demand_cache_state.cache_generation + 1,
      provider_metadata = excluded.provider_metadata,
      price_retrieved_at = case when v_scope in ('bundle', 'price') then p_now else public.on_demand_cache_state.price_retrieved_at end,
      price_expires_at = case when v_scope in ('bundle', 'price') then p_now + make_interval(secs => p_price_ttl_ms / 1000.0) else public.on_demand_cache_state.price_expires_at end,
      history_retrieved_at = case when v_scope in ('bundle', 'price') then p_now else public.on_demand_cache_state.history_retrieved_at end,
      history_expires_at = case when v_scope in ('bundle', 'price') then p_now + make_interval(secs => p_price_ttl_ms / 1000.0) else public.on_demand_cache_state.history_expires_at end,
      fundamentals_retrieved_at = case when v_scope in ('bundle', 'sec') then p_now else public.on_demand_cache_state.fundamentals_retrieved_at end,
      fundamentals_expires_at = case when v_scope in ('bundle', 'sec') then p_now + make_interval(secs => p_fundamentals_ttl_ms / 1000.0) else public.on_demand_cache_state.fundamentals_expires_at end,
      last_successful_refresh = p_now,
      last_attempted_refresh = p_now,
      updated_at = timezone('utc', now())
  returning cache_generation into v_generation;

  return jsonb_build_object('committed', true, 'cache_generation', v_generation);
end;
$$;

create or replace function public.mark_on_demand_refresh_failed(
  p_ticker text,
  p_refresh_type text,
  p_owner_token text,
  p_fencing_token bigint,
  p_now timestamptz default timezone('utc', now())
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.on_demand_refresh_leases%rowtype;
begin
  select * into v_row
  from public.on_demand_refresh_leases as lease
  where lease.ticker = p_ticker and lease.refresh_type = p_refresh_type
  for update;
  if not found then
    raise exception 'lease not found';
  end if;
  if v_row.owner_token <> p_owner_token or v_row.fencing_token <> p_fencing_token then
    raise exception 'lease ownership violation';
  end if;
  if v_row.status <> 'active' or v_row.lease_expires_at <= p_now then
    raise exception 'stale worker rejected';
  end if;
  update public.on_demand_cache_state as cache
  set refresh_status = 'failed',
      last_attempted_refresh = p_now,
      availability_state = case when cache.snapshot is null then 'unavailable' else 'stale' end,
      updated_at = timezone('utc', now())
  where cache.ticker = p_ticker;
  return jsonb_build_object('marked', true);
end;
$$;

revoke all on function public.x527_lane_limit(text) from public;
revoke all on function public.x527_lane_used(integer, integer, integer, integer) from public;
revoke all on function public.reserve_marketstack_quota(text, text, text, integer, text, timestamptz) from public;
revoke all on function public.finalize_marketstack_quota(uuid, text) from public;
revoke all on function public.reconcile_marketstack_quota(uuid, integer) from public;
revoke all on function public.read_marketstack_quota_usage(timestamptz) from public;
revoke all on function public.read_on_demand_cache(text) from public;
revoke all on function public.acquire_on_demand_lease(text, text, text, text, integer, timestamptz) from public;
revoke all on function public.renew_on_demand_lease(text, text, text, bigint, integer, timestamptz) from public;
revoke all on function public.release_on_demand_lease(text, text, text, bigint) from public;
revoke all on function public.commit_on_demand_cache(text, text, text, bigint, jsonb, text, integer, integer, jsonb, timestamptz) from public;
revoke all on function public.mark_on_demand_refresh_failed(text, text, text, bigint, timestamptz) from public;

do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke all on function public.reserve_marketstack_quota(text, text, text, integer, text, timestamptz) from anon;
    revoke all on function public.finalize_marketstack_quota(uuid, text) from anon;
    revoke all on function public.reconcile_marketstack_quota(uuid, integer) from anon;
    revoke all on function public.read_marketstack_quota_usage(timestamptz) from anon;
    revoke all on function public.read_on_demand_cache(text) from anon;
    revoke all on function public.acquire_on_demand_lease(text, text, text, text, integer, timestamptz) from anon;
    revoke all on function public.renew_on_demand_lease(text, text, text, bigint, integer, timestamptz) from anon;
    revoke all on function public.release_on_demand_lease(text, text, text, bigint) from anon;
    revoke all on function public.commit_on_demand_cache(text, text, text, bigint, jsonb, text, integer, integer, jsonb, timestamptz) from anon;
    revoke all on function public.mark_on_demand_refresh_failed(text, text, text, bigint, timestamptz) from anon;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke all on function public.reserve_marketstack_quota(text, text, text, integer, text, timestamptz) from authenticated;
    revoke all on function public.finalize_marketstack_quota(uuid, text) from authenticated;
    revoke all on function public.reconcile_marketstack_quota(uuid, integer) from authenticated;
    revoke all on function public.read_marketstack_quota_usage(timestamptz) from authenticated;
    revoke all on function public.read_on_demand_cache(text) from authenticated;
    revoke all on function public.acquire_on_demand_lease(text, text, text, text, integer, timestamptz) from authenticated;
    revoke all on function public.renew_on_demand_lease(text, text, text, bigint, integer, timestamptz) from authenticated;
    revoke all on function public.release_on_demand_lease(text, text, text, bigint) from authenticated;
    revoke all on function public.commit_on_demand_cache(text, text, text, bigint, jsonb, text, integer, integer, jsonb, timestamptz) from authenticated;
    revoke all on function public.mark_on_demand_refresh_failed(text, text, text, bigint, timestamptz) from authenticated;
  end if;
end
$$;

do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'service_role') then
    grant execute on function public.reserve_marketstack_quota(text, text, text, integer, text, timestamptz) to service_role;
    grant execute on function public.finalize_marketstack_quota(uuid, text) to service_role;
    grant execute on function public.reconcile_marketstack_quota(uuid, integer) to service_role;
    grant execute on function public.read_marketstack_quota_usage(timestamptz) to service_role;
    grant execute on function public.read_on_demand_cache(text) to service_role;
    grant execute on function public.acquire_on_demand_lease(text, text, text, text, integer, timestamptz) to service_role;
    grant execute on function public.renew_on_demand_lease(text, text, text, bigint, integer, timestamptz) to service_role;
    grant execute on function public.release_on_demand_lease(text, text, text, bigint) to service_role;
    grant execute on function public.commit_on_demand_cache(text, text, text, bigint, jsonb, text, integer, integer, jsonb, timestamptz) to service_role;
    grant execute on function public.mark_on_demand_refresh_failed(text, text, text, bigint, timestamptz) to service_role;
  end if;
end
$$;
