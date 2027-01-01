-- DRAFT ONLY. Do not apply to any database.
-- Narrow snapshot-writer correction for parser-version matching.
-- This draft does not alter Phase 11 tables, immutability triggers, table ACLs,
-- Companyfacts or filing writer functions, derived-metric writer logic, or Scope B protections.
-- Snapshot parser_version identifies the Companyfacts parser that produced the
-- scoring metrics attested by the snapshot. Filing inline-XBRL parser versions
-- remain on filing evidence and are not scoring-metric identity.
--
-- The installed snapshot writer looks up required metrics by issuer, ticker,
-- metric, evidence hash, reconciliation version, and identity-map version, but
-- not parser_version. A valid snapshot can therefore be accepted against a
-- required metric written under a different parser version.
--
-- This correction requires exactly one stored required-metric row for that
-- identity and requires that row's parser_version to equal the snapshot
-- parser_version. Mixed parser versions, missing metrics, and mismatched
-- parser versions cannot produce a valid snapshot.
-- Companion local payload alignment: derived-metric snapshot records now use
-- parser_version m5-phase11-companyfacts-1, matching the scoring metrics.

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
      if metric_row.parser_version is distinct from p_snapshot->>'parser_version'
        or metric_row.scoring_eligible is not true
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

revoke all on function public.insert_sec_canonical_snapshot_integrity(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.insert_sec_canonical_snapshot_integrity(jsonb) to sec_ticker_ingest;
