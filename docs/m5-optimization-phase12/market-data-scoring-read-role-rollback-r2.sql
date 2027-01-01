-- PREPARED ONLY. Do not apply until a separate explicit owner authorization
-- names rollback of market_data_scoring_read revision r2.
-- Removes only the dedicated market-data scoring-read role, its grants, and its
-- SELECT policies. Does not drop market tables, change canonical_scoring_read,
-- modify existing grants for service_role, authenticated, or anon, or change
-- function ACLs. Revision r2 never revoked PUBLIC EXECUTE, so rollback does not
-- restore function privileges.

begin;

do $$
begin
  if current_database() <> 'postgres' then
    raise exception 'market-data scoring-read rollback requires database postgres';
  end if;
  if not exists (
    select 1
    from pg_catalog.pg_roles
    where rolname = current_user
      and (rolsuper or rolcreaterole)
  ) then
    raise exception 'market-data scoring-read rollback requires a role-creating administrator';
  end if;
  if pg_catalog.to_regrole('market_data_scoring_read') is not null
    and exists (
      select 1
      from pg_catalog.pg_auth_members am
      join pg_catalog.pg_roles r on r.oid = am.roleid
      join pg_catalog.pg_roles m on m.oid = am.member
      where m.rolname = 'market_data_scoring_read'
         or r.rolname = 'market_data_scoring_read'
    ) then
    raise exception 'market_data_scoring_read has a role membership and cannot be dropped safely';
  end if;
end;
$$;

drop policy if exists market_data_scoring_read_latest_prices_select on public.latest_prices;
drop policy if exists market_data_scoring_read_normalized_price_bars_select on public.normalized_price_bars;
drop policy if exists market_data_scoring_read_corporate_actions_select on public.corporate_actions;
drop policy if exists market_data_scoring_read_normalization_decisions_select on public.normalization_decisions;

do $$
begin
  if pg_catalog.to_regrole('market_data_scoring_read') is not null then
    revoke all on table public.latest_prices from market_data_scoring_read;
    revoke all on table public.normalized_price_bars from market_data_scoring_read;
    revoke all on table public.corporate_actions from market_data_scoring_read;
    revoke all on table public.normalization_decisions from market_data_scoring_read;
    revoke usage on schema public from market_data_scoring_read;
    revoke connect on database postgres from market_data_scoring_read;
    drop role market_data_scoring_read;
  end if;
end;
$$;

do $$
begin
  if pg_catalog.to_regrole('market_data_scoring_read') is not null then
    raise exception 'market_data_scoring_read still exists after rollback';
  end if;
  if exists (
    select 1
    from pg_catalog.pg_policy
    where polname in (
      'market_data_scoring_read_latest_prices_select',
      'market_data_scoring_read_normalized_price_bars_select',
      'market_data_scoring_read_corporate_actions_select',
      'market_data_scoring_read_normalization_decisions_select'
    )
  ) then
    raise exception 'market_data_scoring_read policies remain after rollback';
  end if;
  if pg_catalog.to_regrole('canonical_scoring_read') is not null
    and (
      has_table_privilege('canonical_scoring_read', 'public.latest_prices', 'SELECT')
      or has_table_privilege('canonical_scoring_read', 'public.normalized_price_bars', 'SELECT')
    ) then
    raise exception 'rollback must not grant market-table SELECT to canonical_scoring_read';
  end if;
  if exists (
    select 1
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'keep_validated_latest_price',
        'keep_newer_normalized_price'
      )
      and p.proacl is not null
      and not has_function_privilege('public', p.oid, 'EXECUTE')
  ) then
    raise exception 'rollback must not change trigger-function PUBLIC EXECUTE';
  end if;
end;
$$;

commit;
