-- DRAFT ONLY. Do not apply to any database.
-- Narrow derived-metric and snapshot-integrity writer proposal.
-- This draft does not alter Phase 11 tables, immutability triggers, table ACLs,
-- Companyfacts or filing writer functions, or Scope B protections.
-- Derived metrics remain a cache of reconciliation results, not a second source of truth.
-- Filing observations remain non-scoring. review_required evidence cannot be promoted.

create or replace function public.insert_sec_canonical_derived_metrics(p_metrics jsonb)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_metric jsonb;
  derived_key text;
  existing public.sec_canonical_derived_metrics%rowtype;
  source_ref text;
  ref_parts text[];
  observation_key text;
  observation_value numeric;
  observation_status text;
  observation_cik text;
  observation_hash text;
  raw_exists boolean;
  inserted_count integer := 0;
  identical_count integer := 0;
  v_issuer_cik text;
  v_ticker text;
  v_evidence_hash text;
  v_reconciliation_version text;
  v_identity_version text;
  v_parser_version text;
begin
  if p_metrics is null or pg_catalog.jsonb_typeof(p_metrics) <> 'array' or pg_catalog.jsonb_array_length(p_metrics) = 0 then
    raise exception 'derived metrics are required';
  end if;

  v_issuer_cik := p_metrics->0->>'issuer_cik';
  v_ticker := p_metrics->0->>'ticker';
  v_evidence_hash := p_metrics->0->>'evidence_hash';
  v_reconciliation_version := p_metrics->0->>'reconciliation_version';
  v_identity_version := p_metrics->0->>'identity_version';
  v_parser_version := p_metrics->0->>'parser_version';

  if coalesce(v_issuer_cik, '') !~ '^[0-9]{10}$' then
    raise exception 'issuer CIK rejected';
  end if;
  if coalesce(v_ticker, '') = '' or coalesce(v_evidence_hash, '') = '' then
    raise exception 'ticker and evidence hash are required';
  end if;
  if coalesce(v_reconciliation_version, '') = '' or coalesce(v_identity_version, '') = '' or coalesce(v_parser_version, '') = '' then
    raise exception 'reconciliation, identity, and parser versions are required';
  end if;

  select exists(
    select 1
    from public.sec_companyfacts_raw as raw
    where raw.issuer_cik = v_issuer_cik
      and raw.content_hash = v_evidence_hash
  ) into raw_exists;
  if not raw_exists then
    raise exception 'unverified source evidence rejected';
  end if;

  for v_metric in select value from pg_catalog.jsonb_array_elements(p_metrics)
  loop
    if coalesce(v_metric->>'issuer_cik', '') <> v_issuer_cik then
      raise exception 'derived metric CIK does not match the issuer';
    end if;
    if coalesce(v_metric->>'ticker', '') <> v_ticker then
      raise exception 'derived metric ticker does not match the issuer';
    end if;
    if coalesce(v_metric->>'evidence_hash', '') <> v_evidence_hash then
      raise exception 'derived metric evidence hash does not match';
    end if;
    if coalesce(v_metric->>'reconciliation_version', '') <> v_reconciliation_version
      or coalesce(v_metric->>'identity_version', '') <> v_identity_version
      or coalesce(v_metric->>'parser_version', '') <> v_parser_version then
      raise exception 'derived metric versions do not match';
    end if;
    if coalesce(v_metric->>'metric', '') = '' or coalesce(v_metric->>'reconciliation_status', '') = '' then
      raise exception 'metric identity and reconciliation status are required';
    end if;
    if coalesce(v_metric->>'validated_at', '') = '' then
      raise exception 'validated timestamp is required';
    end if;
    if pg_catalog.jsonb_typeof(coalesce(v_metric->'source_observation_refs', '[]'::jsonb)) <> 'array' then
      raise exception 'source observation references must be an array';
    end if;
    if coalesce((v_metric->>'scoring_eligible')::boolean, false) then
      if v_metric->>'metric_value' is null then
        raise exception 'scoring-eligible metric is missing a reproducible value';
      end if;
      if pg_catalog.jsonb_array_length(v_metric->'source_observation_refs') = 0 then
        raise exception 'scoring-eligible metric is missing source observation references';
      end if;
      if v_metric->>'reconciliation_status' in ('STALE', 'CONFLICTING', 'REVIEW_REQUIRED', 'MISSING', 'UNAPPROVED_EQUIVALENCE', 'INSUFFICIENT_HISTORY') then
        raise exception 'unsupported or stale values cannot be persisted as scoring-eligible';
      end if;
    end if;

    for source_ref in
      select pg_catalog.jsonb_array_elements_text(coalesce(v_metric->'source_observation_refs', '[]'::jsonb))
    loop
      if source_ref like 'filing:%' or source_ref like '%|filing|%' then
        raise exception 'filing evidence cannot be persisted as a scoring source';
      end if;
      ref_parts := pg_catalog.string_to_array(source_ref, '|');
      if pg_catalog.array_length(ref_parts, 1) < 9 then
        raise exception 'source observation reference is not reproducible';
      end if;
      if ref_parts[1] <> v_issuer_cik then
        raise exception 'source observation CIK does not match the issuer';
      end if;
      if ref_parts[2] <> v_evidence_hash then
        raise exception 'source observation hash does not match';
      end if;
      observation_key := pg_catalog.concat_ws(
        '|',
        ref_parts[1] || '|' || ref_parts[2],
        ref_parts[3],
        ref_parts[4],
        ref_parts[5],
        coalesce(ref_parts[6], ''),
        ref_parts[7],
        coalesce(ref_parts[8], ''),
        '[]'
      );
      select
        obs.numeric_value,
        obs.observation_status,
        obs.issuer_cik,
        obs.content_hash
      into observation_value, observation_status, observation_cik, observation_hash
      from public.sec_companyfacts_observations as obs
      where obs.observation_id = observation_key;
      if not found then
        raise exception 'source observation is missing';
      end if;
      if observation_cik <> v_issuer_cik or observation_hash <> v_evidence_hash then
        raise exception 'source observation identity does not match';
      end if;
      if observation_status <> 'preserved' then
        raise exception 'unverified or review-required source observation rejected';
      end if;
      if observation_value is distinct from ref_parts[9]::numeric then
        raise exception 'source observation value does not match';
      end if;
    end loop;

    derived_key := pg_catalog.concat_ws(
      '|',
      v_issuer_cik,
      v_ticker,
      v_metric->>'metric',
      v_evidence_hash,
      v_reconciliation_version,
      v_identity_version,
      v_parser_version
    );

    select *
    into existing
    from public.sec_canonical_derived_metrics as stored
    where stored.issuer_cik = v_issuer_cik
      and stored.ticker = v_ticker
      and stored.metric = v_metric->>'metric'
      and stored.evidence_hash = v_evidence_hash
      and stored.reconciliation_version = v_reconciliation_version
      and stored.identity_version = v_identity_version
      and stored.parser_version = v_parser_version;

    if found then
      if existing.derived_id is distinct from derived_key
        or existing.metric_value is distinct from nullif(v_metric->>'metric_value', '')::numeric
        or existing.period_end is distinct from nullif(v_metric->>'period_end', '')::date
        or existing.reconciliation_status is distinct from v_metric->>'reconciliation_status'
        or existing.scoring_eligible is distinct from coalesce((v_metric->>'scoring_eligible')::boolean, false)
        or existing.rejection_reason is distinct from v_metric->>'rejection_reason'
        or existing.source_observation_refs is distinct from coalesce(v_metric->'source_observation_refs', '[]'::jsonb)
        or existing.validated_at is distinct from (v_metric->>'validated_at')::timestamptz then
        raise exception 'conflicting derived metric version rejected';
      end if;
      identical_count := identical_count + 1;
    else
      insert into public.sec_canonical_derived_metrics (
        derived_id, issuer_cik, ticker, metric, metric_value, period_end, reconciliation_status,
        scoring_eligible, rejection_reason, source_observation_refs, reconciliation_version,
        identity_version, parser_version, evidence_hash, validated_at
      ) values (
        derived_key,
        v_issuer_cik,
        v_ticker,
        v_metric->>'metric',
        nullif(v_metric->>'metric_value', '')::numeric,
        nullif(v_metric->>'period_end', '')::date,
        v_metric->>'reconciliation_status',
        coalesce((v_metric->>'scoring_eligible')::boolean, false),
        v_metric->>'rejection_reason',
        coalesce(v_metric->'source_observation_refs', '[]'::jsonb),
        v_reconciliation_version,
        v_identity_version,
        v_parser_version,
        v_evidence_hash,
        (v_metric->>'validated_at')::timestamptz
      );
      inserted_count := inserted_count + 1;
    end if;
  end loop;

  if inserted_count = 0 then
    return 'unchanged_identical';
  end if;
  if identical_count > 0 then
    raise exception 'partial derived metric retry rejected';
  end if;
  return 'inserted';
end;
$$;

create or replace function public.insert_sec_canonical_snapshot_integrity(p_snapshot jsonb)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  existing public.sec_canonical_snapshot_integrity%rowtype;
  v_issuer_cik text;
  v_ticker text;
  v_evidence_hash text;
  required_metric text;
  metric_row public.sec_canonical_derived_metrics%rowtype;
  raw_exists boolean;
begin
  if p_snapshot is null or pg_catalog.jsonb_typeof(p_snapshot) <> 'object' then
    raise exception 'snapshot integrity record is required';
  end if;

  v_issuer_cik := p_snapshot->>'issuer_cik';
  v_ticker := p_snapshot->>'ticker';
  v_evidence_hash := p_snapshot->>'evidence_hash';

  if coalesce(v_issuer_cik, '') !~ '^[0-9]{10}$' then
    raise exception 'issuer CIK rejected';
  end if;
  if coalesce(v_ticker, '') = '' or coalesce(p_snapshot->>'snapshot_id', '') = '' then
    raise exception 'snapshot identity is required';
  end if;
  if coalesce(p_snapshot->>'methodology_version', '') = ''
    or coalesce(p_snapshot->>'reconciliation_version', '') = ''
    or coalesce(p_snapshot->>'identity_map_version', '') = ''
    or coalesce(p_snapshot->>'parser_version', '') = ''
    or coalesce(v_evidence_hash, '') = ''
    or coalesce(p_snapshot->>'universe_version', '') = ''
    or coalesce(p_snapshot->>'generated_at', '') = '' then
    raise exception 'snapshot versions, evidence hash, and generation timestamp are required';
  end if;
  if coalesce(p_snapshot->>'scoring_path', '') not in ('canonical-stored-data', 'shared-refresh') then
    raise exception 'snapshot scoring path is invalid';
  end if;
  if pg_catalog.jsonb_typeof(coalesce(p_snapshot->'metric_freshness', 'null'::jsonb)) <> 'object' then
    raise exception 'snapshot metric freshness is required';
  end if;

  select exists(
    select 1
    from public.sec_companyfacts_raw as raw
    where raw.issuer_cik = v_issuer_cik
      and raw.content_hash = v_evidence_hash
  ) into raw_exists;
  if not raw_exists then
    raise exception 'unverified source evidence rejected';
  end if;

  if coalesce((p_snapshot->>'required_metrics_reconciled')::boolean, false) then
    foreach required_metric in array array['annual_revenue', 'net_income', 'shares_outstanding', 'annual_diluted_eps']
    loop
      if (
        select count(*)
        from public.sec_canonical_derived_metrics as stored
        where stored.issuer_cik = v_issuer_cik
          and stored.ticker = v_ticker
          and stored.metric = required_metric
          and stored.evidence_hash = v_evidence_hash
          and stored.reconciliation_version = p_snapshot->>'reconciliation_version'
          and stored.identity_version = p_snapshot->>'identity_map_version'
      ) <> 1 then
        raise exception 'incomplete snapshot cannot be marked valid';
      end if;
      select *
      into metric_row
      from public.sec_canonical_derived_metrics as stored
      where stored.issuer_cik = v_issuer_cik
        and stored.ticker = v_ticker
        and stored.metric = required_metric
        and stored.evidence_hash = v_evidence_hash
        and stored.reconciliation_version = p_snapshot->>'reconciliation_version'
        and stored.identity_version = p_snapshot->>'identity_map_version';
      if metric_row.scoring_eligible is not true
        or metric_row.metric_value is null
        or metric_row.reconciliation_status in ('STALE', 'CONFLICTING', 'REVIEW_REQUIRED', 'MISSING', 'UNAPPROVED_EQUIVALENCE')
        or pg_catalog.jsonb_array_length(metric_row.source_observation_refs) = 0 then
        raise exception 'incomplete or inconsistent snapshot cannot be marked valid';
      end if;
    end loop;
  end if;

  select *
  into existing
  from public.sec_canonical_snapshot_integrity as stored
  where stored.snapshot_id = p_snapshot->>'snapshot_id'
     or (
       stored.issuer_cik = v_issuer_cik
       and stored.ticker = v_ticker
       and stored.evidence_hash = v_evidence_hash
       and stored.reconciliation_version = p_snapshot->>'reconciliation_version'
       and stored.identity_map_version = p_snapshot->>'identity_map_version'
       and stored.parser_version = p_snapshot->>'parser_version'
     )
  limit 1;

  if found then
    if existing.snapshot_id is distinct from p_snapshot->>'snapshot_id'
      or existing.ticker is distinct from v_ticker
      or existing.issuer_cik is distinct from v_issuer_cik
      or existing.methodology_version is distinct from p_snapshot->>'methodology_version'
      or existing.reconciliation_version is distinct from p_snapshot->>'reconciliation_version'
      or existing.identity_map_version is distinct from p_snapshot->>'identity_map_version'
      or existing.parser_version is distinct from p_snapshot->>'parser_version'
      or existing.evidence_hash is distinct from v_evidence_hash
      or existing.universe_version is distinct from p_snapshot->>'universe_version'
      or existing.scoring_path is distinct from p_snapshot->>'scoring_path'
      or existing.generated_at is distinct from (p_snapshot->>'generated_at')::timestamptz
      or existing.metric_freshness is distinct from p_snapshot->'metric_freshness'
      or existing.required_metrics_reconciled is distinct from coalesce((p_snapshot->>'required_metrics_reconciled')::boolean, false) then
      raise exception 'conflicting snapshot integrity version rejected';
    end if;
    return 'unchanged_identical';
  end if;

  insert into public.sec_canonical_snapshot_integrity (
    snapshot_id, ticker, issuer_cik, methodology_version, reconciliation_version, identity_map_version,
    parser_version, evidence_hash, universe_version, scoring_path, generated_at, metric_freshness,
    required_metrics_reconciled
  ) values (
    p_snapshot->>'snapshot_id',
    v_ticker,
    v_issuer_cik,
    p_snapshot->>'methodology_version',
    p_snapshot->>'reconciliation_version',
    p_snapshot->>'identity_map_version',
    p_snapshot->>'parser_version',
    v_evidence_hash,
    p_snapshot->>'universe_version',
    p_snapshot->>'scoring_path',
    (p_snapshot->>'generated_at')::timestamptz,
    p_snapshot->'metric_freshness',
    coalesce((p_snapshot->>'required_metrics_reconciled')::boolean, false)
  );

  return 'inserted';
end;
$$;

revoke all on function public.insert_sec_canonical_derived_metrics(jsonb) from public, anon, authenticated, service_role;
revoke all on function public.insert_sec_canonical_snapshot_integrity(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.insert_sec_canonical_derived_metrics(jsonb) to sec_ticker_ingest;
grant execute on function public.insert_sec_canonical_snapshot_integrity(jsonb) to sec_ticker_ingest;
