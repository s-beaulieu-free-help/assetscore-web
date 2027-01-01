-- PREPARED ONLY. Do not apply until a separate explicit owner authorization
-- names this market-data scoring-read role installation revision.
-- Revision r2 preserves the original NOLOGIN role, four-table SELECT grants,
-- and four role-scoped SELECT policies. It does not revoke PUBLIC EXECUTE,
-- grant function EXECUTE, set a password, enable LOGIN, grant membership, or
-- modify canonical_scoring_read, default privileges, writer functions, table
-- ownership, triggers, existing policies for other roles, or Scope B controls.
--
-- Scoring reads require these columns:
--   latest_prices: ticker, trading_date, close, currency, exchange, retrieved_at, validation_status
--   normalized_price_bars: ticker, trading_date, high, low, close, normalization_version, validation_status
--   corporate_actions: ticker, action_date, factor
--   normalization_decisions: ticker, published_date, action, normalization_version
-- Table-level SELECT is granted because the scoring queries filter and order on
-- those columns. RLS remains enabled. A role-scoped SELECT policy is required
-- because a NOBYPASSRLS role with GRANT SELECT and no policy sees zero rows.
-- Trigger functions and the normalization_decisions identity sequence are not
-- required for SELECT and are not granted.
--
-- public.keep_validated_latest_price and public.keep_newer_normalized_price
-- return trigger and cannot be called directly. PostgreSQL grants EXECUTE on
-- new functions to PUBLIC by default. has_function_privilege() is therefore
-- true for every role, including this one, even though the installation does
-- not grant EXECUTE. Existing trigger firing does not require the DML role to
-- hold EXECUTE. This revision leaves those function ACLs unchanged and fails
-- closed only on an explicit EXECUTE grant to market_data_scoring_read, a
-- non-trigger return type, or a write privilege that could fire the triggers.

begin;

do $$
declare
  required_columns text[] := array[
    'latest_prices.ticker',
    'latest_prices.trading_date',
    'latest_prices.close',
    'latest_prices.currency',
    'latest_prices.exchange',
    'latest_prices.retrieved_at',
    'latest_prices.validation_status',
    'normalized_price_bars.ticker',
    'normalized_price_bars.trading_date',
    'normalized_price_bars.high',
    'normalized_price_bars.low',
    'normalized_price_bars.close',
    'normalized_price_bars.normalization_version',
    'normalized_price_bars.validation_status',
    'corporate_actions.ticker',
    'corporate_actions.action_date',
    'corporate_actions.factor',
    'normalization_decisions.ticker',
    'normalization_decisions.published_date',
    'normalization_decisions.action',
    'normalization_decisions.normalization_version'
  ];
  item text;
  v_table_name text;
  v_column_name text;
  v_policy_name text;
  existing_role pg_catalog.pg_roles%rowtype;
  unexpected_role_policies integer;
  role_oid oid;
begin
  if current_database() <> 'postgres' then
    raise exception 'market-data scoring-read installation requires database postgres';
  end if;
  if current_setting('server_version_num')::integer < 170000 then
    raise exception 'market-data scoring-read installation requires PostgreSQL 17 or later';
  end if;
  if not exists (
    select 1
    from pg_catalog.pg_roles
    where rolname = current_user
      and (rolsuper or rolcreaterole)
  ) then
    raise exception 'market-data scoring-read installation requires a role-creating administrator';
  end if;

  foreach v_table_name in array array[
    'latest_prices',
    'normalized_price_bars',
    'corporate_actions',
    'normalization_decisions'
  ]
  loop
    if pg_catalog.to_regclass('public.' || v_table_name) is null then
      raise exception 'required table public.% is missing', v_table_name;
    end if;
    if not exists (
      select 1
      from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relname = v_table_name
        and c.relrowsecurity
        and not c.relforcerowsecurity
    ) then
      raise exception 'public.% must keep RLS enabled and not forced', v_table_name;
    end if;
  end loop;

  foreach item in array required_columns
  loop
    v_table_name := split_part(item, '.', 1);
    v_column_name := split_part(item, '.', 2);
    if not exists (
      select 1
      from information_schema.columns cols
      where cols.table_schema = 'public'
        and cols.table_name = v_table_name
        and cols.column_name = v_column_name
    ) then
      raise exception 'required column public.% is missing', item;
    end if;
  end loop;

  if pg_catalog.to_regrole('canonical_scoring_read') is not null then
    if has_table_privilege('canonical_scoring_read', 'public.latest_prices', 'SELECT')
      or has_table_privilege('canonical_scoring_read', 'public.normalized_price_bars', 'SELECT')
      or has_table_privilege('canonical_scoring_read', 'public.corporate_actions', 'SELECT')
      or has_table_privilege('canonical_scoring_read', 'public.normalization_decisions', 'SELECT') then
      raise exception 'canonical_scoring_read already has market-table SELECT; installation refuses to broaden or reuse that role';
    end if;
  end if;

  if pg_catalog.to_regrole('market_data_scoring_read') is not null then
    select * into existing_role
    from pg_catalog.pg_roles
    where rolname = 'market_data_scoring_read';
    if existing_role.rolinherit
      or existing_role.rolsuper
      or existing_role.rolcreatedb
      or existing_role.rolcreaterole
      or existing_role.rolbypassrls
      or existing_role.rolreplication then
      raise exception 'existing market_data_scoring_read attributes are incompatible';
    end if;
    if exists (
      select 1
      from pg_catalog.pg_auth_members am
      join pg_catalog.pg_roles r on r.oid = am.roleid
      join pg_catalog.pg_roles m on m.oid = am.member
      where m.rolname = 'market_data_scoring_read'
         or r.rolname = 'market_data_scoring_read'
    ) then
      raise exception 'market_data_scoring_read already has a role membership';
    end if;
  end if;

  foreach v_policy_name in array array[
    'market_data_scoring_read_latest_prices_select',
    'market_data_scoring_read_normalized_price_bars_select',
    'market_data_scoring_read_corporate_actions_select',
    'market_data_scoring_read_normalization_decisions_select'
  ]
  loop
    if exists (
      select 1
      from pg_catalog.pg_policy p
      join pg_catalog.pg_class c on c.oid = p.polrelid
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where p.polname = v_policy_name
        and not (
          n.nspname = 'public'
          and c.relname = replace(replace(v_policy_name, 'market_data_scoring_read_', ''), '_select', '')
        )
    ) then
      raise exception 'policy name % already exists on an unrelated table', v_policy_name;
    end if;
  end loop;

  role_oid := pg_catalog.to_regrole('market_data_scoring_read');
  foreach v_table_name in array array[
    'latest_prices',
    'normalized_price_bars',
    'corporate_actions',
    'normalization_decisions'
  ]
  loop
    v_policy_name := 'market_data_scoring_read_' || v_table_name || '_select';
    select count(*)::integer into unexpected_role_policies
    from pg_catalog.pg_policy p
    join pg_catalog.pg_class c on c.oid = p.polrelid
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname = v_table_name
      and role_oid is not null
      and role_oid = any (p.polroles)
      and p.polname <> v_policy_name;
    if unexpected_role_policies > 0 then
      raise exception 'public.% already has an unrelated policy for market_data_scoring_read', v_table_name;
    end if;
    if exists (
      select 1
      from pg_catalog.pg_policy p
      join pg_catalog.pg_class c on c.oid = p.polrelid
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relname = v_table_name
        and p.polname = v_policy_name
    ) then
      if role_oid is null then
        raise exception 'policy % exists without market_data_scoring_read', v_policy_name;
      end if;
      if not exists (
        select 1
        from pg_catalog.pg_policy p
        join pg_catalog.pg_class c on c.oid = p.polrelid
        join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public'
          and c.relname = v_table_name
          and p.polname = v_policy_name
          and p.polcmd = 'r'
          and p.polpermissive
          and p.polroles = array[role_oid]
          and pg_catalog.pg_get_expr(p.polqual, p.polrelid) = 'true'
          and p.polwithcheck is null
      ) then
        raise exception 'existing policy % does not match the required SELECT policy', v_policy_name;
      end if;
    end if;
  end loop;
end;
$$;

do $$
begin
  if pg_catalog.to_regrole('market_data_scoring_read') is null then
    create role market_data_scoring_read
      nologin
      noinherit
      nosuperuser
      nocreatedb
      nocreaterole
      nobypassrls
      noreplication;
  end if;
end;
$$;

alter role market_data_scoring_read set default_transaction_read_only = on;
alter role market_data_scoring_read set statement_timeout = '5s';

grant connect on database postgres to market_data_scoring_read;
grant usage on schema public to market_data_scoring_read;
grant select on table public.latest_prices to market_data_scoring_read;
grant select on table public.normalized_price_bars to market_data_scoring_read;
grant select on table public.corporate_actions to market_data_scoring_read;
grant select on table public.normalization_decisions to market_data_scoring_read;

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_policy where polname = 'market_data_scoring_read_latest_prices_select'
  ) then
    create policy market_data_scoring_read_latest_prices_select
      on public.latest_prices
      for select
      to market_data_scoring_read
      using (true);
  end if;
  if not exists (
    select 1 from pg_catalog.pg_policy where polname = 'market_data_scoring_read_normalized_price_bars_select'
  ) then
    create policy market_data_scoring_read_normalized_price_bars_select
      on public.normalized_price_bars
      for select
      to market_data_scoring_read
      using (true);
  end if;
  if not exists (
    select 1 from pg_catalog.pg_policy where polname = 'market_data_scoring_read_corporate_actions_select'
  ) then
    create policy market_data_scoring_read_corporate_actions_select
      on public.corporate_actions
      for select
      to market_data_scoring_read
      using (true);
  end if;
  if not exists (
    select 1 from pg_catalog.pg_policy where polname = 'market_data_scoring_read_normalization_decisions_select'
  ) then
    create policy market_data_scoring_read_normalization_decisions_select
      on public.normalization_decisions
      for select
      to market_data_scoring_read
      using (true);
  end if;
end;
$$;

do $$
declare
  extra_table_privileges integer;
  extra_public_relations integer;
  trigger_function_count integer;
  explicit_function_execute integer;
begin
  if exists (
    select 1
    from pg_catalog.pg_roles
    where rolname = 'market_data_scoring_read'
      and (
        rolinherit
        or rolsuper
        or rolcreatedb
        or rolcreaterole
        or rolbypassrls
        or rolreplication
      )
  ) then
    raise exception 'market_data_scoring_read attributes broadened during installation';
  end if;
  if not has_database_privilege('market_data_scoring_read', 'postgres', 'CONNECT')
    or has_database_privilege('market_data_scoring_read', 'postgres', 'CREATE')
    or not has_schema_privilege('market_data_scoring_read', 'public', 'USAGE')
    or has_schema_privilege('market_data_scoring_read', 'public', 'CREATE') then
    raise exception 'market_data_scoring_read database or schema access is not least-privilege';
  end if;
  if not has_table_privilege('market_data_scoring_read', 'public.latest_prices', 'SELECT')
    or not has_table_privilege('market_data_scoring_read', 'public.normalized_price_bars', 'SELECT')
    or not has_table_privilege('market_data_scoring_read', 'public.corporate_actions', 'SELECT')
    or not has_table_privilege('market_data_scoring_read', 'public.normalization_decisions', 'SELECT') then
    raise exception 'market_data_scoring_read is missing a required SELECT grant';
  end if;

  select count(*)::integer into extra_table_privileges
  from information_schema.role_table_grants
  where grantee = 'market_data_scoring_read'
    and (
      table_schema <> 'public'
      or table_name not in (
        'latest_prices',
        'normalized_price_bars',
        'corporate_actions',
        'normalization_decisions'
      )
      or privilege_type <> 'SELECT'
    );
  if extra_table_privileges > 0 then
    raise exception 'market_data_scoring_read has extra table privileges';
  end if;

  select count(*)::integer into extra_public_relations
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and c.relkind in ('r', 'p', 'v', 'm', 'f')
    and c.relname not in (
      'latest_prices',
      'normalized_price_bars',
      'corporate_actions',
      'normalization_decisions'
    )
    and (
      has_table_privilege('market_data_scoring_read', c.oid, 'SELECT')
      or has_table_privilege('market_data_scoring_read', c.oid, 'INSERT')
      or has_table_privilege('market_data_scoring_read', c.oid, 'UPDATE')
      or has_table_privilege('market_data_scoring_read', c.oid, 'DELETE')
    );
  if extra_public_relations > 0 then
    raise exception 'market_data_scoring_read can access an unrelated public relation';
  end if;

  if has_table_privilege('market_data_scoring_read', 'public.latest_prices', 'INSERT')
    or has_table_privilege('market_data_scoring_read', 'public.latest_prices', 'UPDATE')
    or has_table_privilege('market_data_scoring_read', 'public.latest_prices', 'DELETE')
    or has_table_privilege('market_data_scoring_read', 'public.latest_prices', 'TRUNCATE')
    or has_table_privilege('market_data_scoring_read', 'public.latest_prices', 'TRIGGER')
    or has_table_privilege('market_data_scoring_read', 'public.normalized_price_bars', 'INSERT')
    or has_table_privilege('market_data_scoring_read', 'public.normalized_price_bars', 'UPDATE')
    or has_table_privilege('market_data_scoring_read', 'public.normalized_price_bars', 'DELETE')
    or has_table_privilege('market_data_scoring_read', 'public.normalized_price_bars', 'TRUNCATE')
    or has_table_privilege('market_data_scoring_read', 'public.normalized_price_bars', 'TRIGGER')
    or has_table_privilege('market_data_scoring_read', 'public.corporate_actions', 'INSERT')
    or has_table_privilege('market_data_scoring_read', 'public.corporate_actions', 'UPDATE')
    or has_table_privilege('market_data_scoring_read', 'public.corporate_actions', 'DELETE')
    or has_table_privilege('market_data_scoring_read', 'public.corporate_actions', 'TRUNCATE')
    or has_table_privilege('market_data_scoring_read', 'public.corporate_actions', 'TRIGGER')
    or has_table_privilege('market_data_scoring_read', 'public.normalization_decisions', 'INSERT')
    or has_table_privilege('market_data_scoring_read', 'public.normalization_decisions', 'UPDATE')
    or has_table_privilege('market_data_scoring_read', 'public.normalization_decisions', 'DELETE')
    or has_table_privilege('market_data_scoring_read', 'public.normalization_decisions', 'TRUNCATE')
    or has_table_privilege('market_data_scoring_read', 'public.normalization_decisions', 'TRIGGER') then
    raise exception 'market_data_scoring_read has a write or trigger privilege on a market table';
  end if;

  if pg_catalog.to_regclass('public.normalization_decisions_id_seq') is not null
    and has_sequence_privilege('market_data_scoring_read', 'public.normalization_decisions_id_seq', 'USAGE') then
    raise exception 'market_data_scoring_read has sequence USAGE privilege';
  end if;

  select count(*)::integer into trigger_function_count
  from pg_catalog.pg_proc p
  join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.proname in (
      'keep_validated_latest_price',
      'keep_newer_normalized_price'
    )
    and p.prorettype = 'pg_catalog.trigger'::regtype;
  if trigger_function_count <> 2 then
    raise exception 'required market-data trigger functions are missing or do not return trigger';
  end if;

  select count(*)::integer into explicit_function_execute
  from pg_catalog.pg_proc p
  join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  cross join lateral pg_catalog.aclexplode(
    coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))
  ) as acl
  join pg_catalog.pg_roles granted on granted.oid = acl.grantee
  where granted.rolname = 'market_data_scoring_read'
    and acl.privilege_type = 'EXECUTE';
  if explicit_function_execute > 0 then
    raise exception 'market_data_scoring_read has an explicit function EXECUTE grant';
  end if;

  if pg_catalog.to_regrole('canonical_scoring_read') is not null then
    if has_table_privilege('canonical_scoring_read', 'public.latest_prices', 'SELECT')
      or has_table_privilege('canonical_scoring_read', 'public.normalized_price_bars', 'SELECT')
      or has_table_privilege('canonical_scoring_read', 'public.corporate_actions', 'SELECT')
      or has_table_privilege('canonical_scoring_read', 'public.normalization_decisions', 'SELECT') then
      raise exception 'canonical_scoring_read market-table access changed during installation';
    end if;
  end if;
end;
$$;

commit;
