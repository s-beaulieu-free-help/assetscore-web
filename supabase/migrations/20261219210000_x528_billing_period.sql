-- X5.28 configurable Marketstack accounting periods.
-- Additive to 20261219200000_x527_distributed_coordination.sql.
-- Presence of this file does not apply it to production.
-- Default mode remains the UTC calendar month until an account boundary is established.
-- This migration does not delete historical usage and does not reset active reservations.

create table if not exists public.x528_migration_ledger (
  migration_id text primary key,
  applied_at timestamptz not null default timezone('utc', now()),
  notes text not null
);

create table if not exists public.marketstack_quota_accounting_config (
  id integer primary key default 1 check (id = 1),
  mode text not null check (mode in ('utc_calendar_month', 'billing_anniversary', 'explicit_window')),
  anniversary_day integer check (anniversary_day is null or (anniversary_day >= 1 and anniversary_day <= 28)),
  timezone text not null default 'UTC' check (timezone = 'UTC'),
  configured_starts_at timestamptz,
  configured_ends_at timestamptz,
  config_version bigint not null default 1 check (config_version >= 1),
  configured_at timestamptz not null default timezone('utc', now()),
  constraint marketstack_quota_accounting_config_mode_values check (
    (mode = 'utc_calendar_month' and anniversary_day is null and configured_starts_at is null and configured_ends_at is null)
    or (mode = 'billing_anniversary' and anniversary_day is not null and configured_starts_at is null and configured_ends_at is null)
    or (mode = 'explicit_window' and anniversary_day is null and configured_starts_at is not null and configured_ends_at is not null and configured_ends_at > configured_starts_at)
  )
);

insert into public.marketstack_quota_accounting_config (
  id, mode, anniversary_day, timezone, configured_starts_at, configured_ends_at, config_version
) values (1, 'utc_calendar_month', null, 'UTC', null, null, 1)
on conflict (id) do nothing;

create table if not exists public.marketstack_quota_periods (
  period_key text primary key,
  mode text not null check (mode in ('utc_calendar_month', 'billing_anniversary', 'explicit_window')),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  recorded_at timestamptz not null default timezone('utc', now()),
  constraint marketstack_quota_periods_bounds check (ends_at > starts_at)
);

create table if not exists public.marketstack_quota_period_transitions (
  id bigint generated always as identity primary key,
  config_version bigint not null unique,
  from_mode text,
  from_anniversary_day integer,
  from_starts_at timestamptz,
  from_ends_at timestamptz,
  to_mode text not null,
  to_anniversary_day integer,
  to_starts_at timestamptz,
  to_ends_at timestamptz,
  changed_at timestamptz not null default timezone('utc', now())
);

create index if not exists marketstack_quota_reservations_period_idx
  on public.marketstack_quota_reservations (period_key, pipeline);
create index if not exists marketstack_quota_reservations_job_idx
  on public.marketstack_quota_reservations (job_id);
create index if not exists on_demand_refresh_leases_expiry_idx
  on public.on_demand_refresh_leases (status, lease_expires_at);
create index if not exists on_demand_cache_state_status_idx
  on public.on_demand_cache_state (refresh_status);
create index if not exists marketstack_quota_period_usage_period_idx
  on public.marketstack_quota_period_usage (period_key);

alter table public.x528_migration_ledger enable row level security;
alter table public.marketstack_quota_accounting_config enable row level security;
alter table public.marketstack_quota_periods enable row level security;
alter table public.marketstack_quota_period_transitions enable row level security;

revoke all on table public.x528_migration_ledger from public;
revoke all on table public.marketstack_quota_accounting_config from public;
revoke all on table public.marketstack_quota_periods from public;
revoke all on table public.marketstack_quota_period_transitions from public;

do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke all on table public.x528_migration_ledger from anon;
    revoke all on table public.marketstack_quota_accounting_config from anon;
    revoke all on table public.marketstack_quota_periods from anon;
    revoke all on table public.marketstack_quota_period_transitions from anon;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke all on table public.x528_migration_ledger from authenticated;
    revoke all on table public.marketstack_quota_accounting_config from authenticated;
    revoke all on table public.marketstack_quota_periods from authenticated;
    revoke all on table public.marketstack_quota_period_transitions from authenticated;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'service_role') then
    revoke all on table public.x528_migration_ledger from service_role;
    revoke all on table public.marketstack_quota_accounting_config from service_role;
    revoke all on table public.marketstack_quota_periods from service_role;
    revoke all on table public.marketstack_quota_period_transitions from service_role;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'sec_ticker_ingest') then
    revoke all on table public.x528_migration_ledger from sec_ticker_ingest;
    revoke all on table public.marketstack_quota_accounting_config from sec_ticker_ingest;
    revoke all on table public.marketstack_quota_periods from sec_ticker_ingest;
    revoke all on table public.marketstack_quota_period_transitions from sec_ticker_ingest;
  end if;
end
$$;

create or replace function public.x528_period_bounds(
  p_now timestamptz default timezone('utc', now())
) returns table (
  period_key text,
  starts_at timestamptz,
  ends_at timestamptz,
  mode text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  cfg public.marketstack_quota_accounting_config%rowtype;
  local_ts timestamp;
  start_date date;
  start_ts timestamptz;
  end_ts timestamptz;
  previous_month date;
begin
  select * into cfg
  from public.marketstack_quota_accounting_config as accounting
  where accounting.id = 1;
  if not found then
    raise exception 'quota accounting configuration is unavailable';
  end if;

  local_ts := p_now at time zone 'UTC';

  if cfg.mode = 'utc_calendar_month' then
    start_ts := (date_trunc('month', local_ts) at time zone 'UTC');
    end_ts := start_ts + interval '1 month';
    period_key := to_char(local_ts, 'YYYY-MM');
    starts_at := start_ts;
    ends_at := end_ts;
    mode := cfg.mode;
    return next;
    return;
  end if;

  if cfg.mode = 'billing_anniversary' then
    if cfg.anniversary_day is null or cfg.anniversary_day < 1 or cfg.anniversary_day > 28 then
      raise exception 'billing anniversary is not configured';
    end if;
    if extract(day from local_ts) >= cfg.anniversary_day then
      start_date := make_date(
        extract(year from local_ts)::integer,
        extract(month from local_ts)::integer,
        cfg.anniversary_day
      );
    else
      previous_month := (make_date(extract(year from local_ts)::integer, extract(month from local_ts)::integer, 1) - interval '1 month')::date;
      start_date := make_date(
        extract(year from previous_month)::integer,
        extract(month from previous_month)::integer,
        cfg.anniversary_day
      );
    end if;
    start_ts := (start_date::timestamp at time zone 'UTC');
    end_ts := ((start_date + interval '1 month')::timestamp at time zone 'UTC');
    period_key := 'ANN-' || to_char(start_date, 'YYYY-MM-DD');
    starts_at := start_ts;
    ends_at := end_ts;
    mode := cfg.mode;
    return next;
    return;
  end if;

  if cfg.mode = 'explicit_window' then
    if cfg.configured_starts_at is null or cfg.configured_ends_at is null then
      raise exception 'explicit accounting window is not configured';
    end if;
    if cfg.configured_ends_at <= cfg.configured_starts_at then
      raise exception 'explicit accounting window is invalid';
    end if;
    if p_now < cfg.configured_starts_at or p_now >= cfg.configured_ends_at then
      raise exception 'accounting period window does not cover the requested time';
    end if;
    period_key := 'EXP-'
      || to_char(cfg.configured_starts_at at time zone 'UTC', 'YYYYMMDD"T"HH24MISS')
      || '-'
      || to_char(cfg.configured_ends_at at time zone 'UTC', 'YYYYMMDD"T"HH24MISS');
    starts_at := cfg.configured_starts_at;
    ends_at := cfg.configured_ends_at;
    mode := cfg.mode;
    return next;
    return;
  end if;

  raise exception 'unsupported accounting period mode';
end;
$$;

create or replace function public.x528_period_key(p_now timestamptz default timezone('utc', now()))
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select bounds.period_key
  from public.x528_period_bounds(p_now) as bounds
$$;

create or replace function public.x528_ensure_period(p_now timestamptz default timezone('utc', now()))
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_key text;
  v_start timestamptz;
  v_end timestamptz;
  v_mode text;
begin
  select bounds.period_key, bounds.starts_at, bounds.ends_at, bounds.mode
    into v_key, v_start, v_end, v_mode
  from public.x528_period_bounds(p_now) as bounds;

  insert into public.marketstack_quota_periods (period_key, mode, starts_at, ends_at)
  values (v_key, v_mode, v_start, v_end)
  on conflict (period_key) do nothing;

  return v_key;
end;
$$;

create or replace function public.configure_marketstack_quota_period(
  p_mode text,
  p_anniversary_day integer default null,
  p_starts_at timestamptz default null,
  p_ends_at timestamptz default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  cfg public.marketstack_quota_accounting_config%rowtype;
  v_day integer;
  v_start timestamptz;
  v_end timestamptz;
  v_version bigint;
begin
  if p_mode not in ('utc_calendar_month', 'billing_anniversary', 'explicit_window') then
    raise exception 'unsupported accounting period mode';
  end if;

  if p_mode = 'utc_calendar_month' then
    v_day := null;
    v_start := null;
    v_end := null;
  elsif p_mode = 'billing_anniversary' then
    if p_anniversary_day is null or p_anniversary_day < 1 or p_anniversary_day > 28 then
      raise exception 'billing anniversary is not configured';
    end if;
    v_day := p_anniversary_day;
    v_start := null;
    v_end := null;
  else
    if p_starts_at is null or p_ends_at is null or p_ends_at <= p_starts_at then
      raise exception 'explicit accounting window is invalid';
    end if;
    v_day := null;
    v_start := p_starts_at;
    v_end := p_ends_at;
  end if;

  select * into cfg
  from public.marketstack_quota_accounting_config as accounting
  where accounting.id = 1
  for update;

  if not found then
    raise exception 'quota accounting configuration is unavailable';
  end if;

  if cfg.mode = p_mode
     and cfg.anniversary_day is not distinct from v_day
     and cfg.configured_starts_at is not distinct from v_start
     and cfg.configured_ends_at is not distinct from v_end then
    return jsonb_build_object(
      'status', 'already_configured',
      'mode', cfg.mode,
      'anniversary_day', cfg.anniversary_day,
      'configured_starts_at', cfg.configured_starts_at,
      'configured_ends_at', cfg.configured_ends_at,
      'config_version', cfg.config_version,
      'usage_reset', false
    );
  end if;

  v_version := cfg.config_version + 1;

  insert into public.marketstack_quota_period_transitions (
    config_version,
    from_mode,
    from_anniversary_day,
    from_starts_at,
    from_ends_at,
    to_mode,
    to_anniversary_day,
    to_starts_at,
    to_ends_at
  ) values (
    v_version,
    cfg.mode,
    cfg.anniversary_day,
    cfg.configured_starts_at,
    cfg.configured_ends_at,
    p_mode,
    v_day,
    v_start,
    v_end
  );

  update public.marketstack_quota_accounting_config as accounting
  set mode = p_mode,
      anniversary_day = v_day,
      configured_starts_at = v_start,
      configured_ends_at = v_end,
      config_version = v_version,
      configured_at = timezone('utc', now())
  where accounting.id = 1;

  return jsonb_build_object(
    'status', 'configured',
    'mode', p_mode,
    'anniversary_day', v_day,
    'configured_starts_at', v_start,
    'configured_ends_at', v_end,
    'config_version', v_version,
    'usage_reset', false
  );
end;
$$;

create or replace function public.read_marketstack_quota_period(
  p_now timestamptz default timezone('utc', now())
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  cfg public.marketstack_quota_accounting_config%rowtype;
  v_key text;
  v_start timestamptz;
  v_end timestamptz;
  v_mode text;
begin
  select * into cfg
  from public.marketstack_quota_accounting_config as accounting
  where accounting.id = 1;
  if not found then
    raise exception 'quota accounting configuration is unavailable';
  end if;

  select bounds.period_key, bounds.starts_at, bounds.ends_at, bounds.mode
    into v_key, v_start, v_end, v_mode
  from public.x528_period_bounds(p_now) as bounds;

  return jsonb_build_object(
    'period_key', v_key,
    'starts_at', v_start,
    'ends_at', v_end,
    'mode', v_mode,
    'anniversary_day', cfg.anniversary_day,
    'timezone', cfg.timezone,
    'config_version', cfg.config_version
  );
end;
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

  v_period := public.x528_ensure_period(p_now);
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
  v_start timestamptz;
  v_end timestamptz;
  v_result jsonb;
begin
  select bounds.period_key, bounds.starts_at, bounds.ends_at
    into v_period, v_start, v_end
  from public.x528_period_bounds(p_now) as bounds;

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

  return jsonb_build_object(
    'period_key', v_period,
    'starts_at', v_start,
    'ends_at', v_end,
    'pipelines', v_result
  );
end;
$$;

create or replace function public.read_marketstack_quota_usage_for_period(p_period_key text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
begin
  if p_period_key is null or length(p_period_key) < 4 or length(p_period_key) > 80 then
    raise exception 'invalid period key';
  end if;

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
  where usage.period_key = p_period_key;

  return jsonb_build_object('period_key', p_period_key, 'pipelines', v_result);
end;
$$;

create or replace function public.reconcile_marketstack_provider_usage(
  p_period_key text,
  p_provider_reported integer default null
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_confirmed integer;
  v_failed integer;
  v_ambiguous integer;
  v_reserved integer;
  v_charged integer;
begin
  if p_period_key is null or length(p_period_key) < 4 or length(p_period_key) > 80 then
    raise exception 'invalid period key';
  end if;
  if p_provider_reported is not null and p_provider_reported < 0 then
    raise exception 'invalid provider usage';
  end if;

  select
    coalesce(sum(usage.confirmed_consumed), 0),
    coalesce(sum(usage.failed_count), 0),
    coalesce(sum(usage.ambiguous_count), 0),
    coalesce(sum(usage.reserved_outstanding), 0)
    into v_confirmed, v_failed, v_ambiguous, v_reserved
  from public.marketstack_quota_period_usage as usage
  where usage.period_key = p_period_key;

  v_charged := v_confirmed + v_failed + v_ambiguous + v_reserved;

  return jsonb_build_object(
    'period_key', p_period_key,
    'internal_confirmed', v_confirmed,
    'internal_failed', v_failed,
    'internal_ambiguous', v_ambiguous,
    'internal_reserved_outstanding', v_reserved,
    'internal_charged', v_charged,
    'provider_reported', p_provider_reported,
    'difference', case when p_provider_reported is null then null else v_charged - p_provider_reported end,
    'status', case when p_provider_reported is null then 'provider_usage_unavailable' else 'compared' end,
    'failed_requests_remain_charged_internally', true
  );
end;
$$;

insert into public.x528_migration_ledger (migration_id, notes)
values
  ('20261219200000_x527_distributed_coordination', 'Required predecessor. Applied before this migration.'),
  ('20261219210000_x528_billing_period', 'Configurable accounting period. Repeated execution does not reset usage.')
on conflict (migration_id) do nothing;

revoke all on function public.x528_period_bounds(timestamptz) from public;
revoke all on function public.x528_period_key(timestamptz) from public;
revoke all on function public.x528_ensure_period(timestamptz) from public;
revoke all on function public.configure_marketstack_quota_period(text, integer, timestamptz, timestamptz) from public;
revoke all on function public.read_marketstack_quota_period(timestamptz) from public;
revoke all on function public.read_marketstack_quota_usage_for_period(text) from public;
revoke all on function public.reconcile_marketstack_provider_usage(text, integer) from public;
revoke all on function public.reserve_marketstack_quota(text, text, text, integer, text, timestamptz) from public;
revoke all on function public.read_marketstack_quota_usage(timestamptz) from public;

do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke all on function public.configure_marketstack_quota_period(text, integer, timestamptz, timestamptz) from anon;
    revoke all on function public.read_marketstack_quota_period(timestamptz) from anon;
    revoke all on function public.read_marketstack_quota_usage_for_period(text) from anon;
    revoke all on function public.reconcile_marketstack_provider_usage(text, integer) from anon;
    revoke all on function public.reserve_marketstack_quota(text, text, text, integer, text, timestamptz) from anon;
    revoke all on function public.read_marketstack_quota_usage(timestamptz) from anon;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke all on function public.configure_marketstack_quota_period(text, integer, timestamptz, timestamptz) from authenticated;
    revoke all on function public.read_marketstack_quota_period(timestamptz) from authenticated;
    revoke all on function public.read_marketstack_quota_usage_for_period(text) from authenticated;
    revoke all on function public.reconcile_marketstack_provider_usage(text, integer) from authenticated;
    revoke all on function public.reserve_marketstack_quota(text, text, text, integer, text, timestamptz) from authenticated;
    revoke all on function public.read_marketstack_quota_usage(timestamptz) from authenticated;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'sec_ticker_ingest') then
    revoke all on function public.configure_marketstack_quota_period(text, integer, timestamptz, timestamptz) from sec_ticker_ingest;
    revoke all on function public.read_marketstack_quota_period(timestamptz) from sec_ticker_ingest;
    revoke all on function public.reserve_marketstack_quota(text, text, text, integer, text, timestamptz) from sec_ticker_ingest;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'service_role') then
    revoke all on function public.configure_marketstack_quota_period(text, integer, timestamptz, timestamptz) from service_role;
    grant execute on function public.read_marketstack_quota_period(timestamptz) to service_role;
    grant execute on function public.read_marketstack_quota_usage_for_period(text) to service_role;
    grant execute on function public.reconcile_marketstack_provider_usage(text, integer) to service_role;
    grant execute on function public.reserve_marketstack_quota(text, text, text, integer, text, timestamptz) to service_role;
    grant execute on function public.read_marketstack_quota_usage(timestamptz) to service_role;
  end if;
end
$$;
