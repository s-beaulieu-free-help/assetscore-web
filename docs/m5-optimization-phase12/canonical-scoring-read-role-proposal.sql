-- PREPARED ONLY. Do not apply until a separate explicit owner authorization
-- names this scoring-read role installation.
-- Creates the dedicated least-privilege role canonical_scoring_read as NOLOGIN.
-- Does not set a password, enable LOGIN, grant membership, or modify default
-- privileges, writer functions, table ownership, triggers, existing policies,
-- or Scope B controls.

begin;

do $$
declare
  required_columns text[] := array[
    'sec_companyfacts_raw.issuer_cik',
    'sec_companyfacts_raw.source_url',
    'sec_companyfacts_raw.retrieved_at',
    'sec_companyfacts_raw.source_identity',
    'sec_companyfacts_raw.content_hash',
    'sec_companyfacts_raw.raw_payload',
    'sec_canonical_derived_metrics.issuer_cik',
    'sec_canonical_derived_metrics.ticker',
    'sec_canonical_derived_metrics.metric',
    'sec_canonical_derived_metrics.metric_value',
    'sec_canonical_derived_metrics.period_end',
    'sec_canonical_derived_metrics.reconciliation_status',
    'sec_canonical_derived_metrics.scoring_eligible',
    'sec_canonical_derived_metrics.rejection_reason',
    'sec_canonical_derived_metrics.source_observation_refs',
    'sec_canonical_derived_metrics.reconciliation_version',
    'sec_canonical_derived_metrics.identity_version',
    'sec_canonical_derived_metrics.parser_version',
    'sec_canonical_derived_metrics.evidence_hash',
    'sec_canonical_derived_metrics.validated_at',
    'sec_canonical_snapshot_integrity.snapshot_id',
    'sec_canonical_snapshot_integrity.ticker',
    'sec_canonical_snapshot_integrity.issuer_cik',
    'sec_canonical_snapshot_integrity.methodology_version',
    'sec_canonical_snapshot_integrity.reconciliation_version',
    'sec_canonical_snapshot_integrity.identity_map_version',
    'sec_canonical_snapshot_integrity.parser_version',
    'sec_canonical_snapshot_integrity.evidence_hash',
    'sec_canonical_snapshot_integrity.universe_version',
    'sec_canonical_snapshot_integrity.scoring_path',
    'sec_canonical_snapshot_integrity.generated_at',
    'sec_canonical_snapshot_integrity.metric_freshness',
    'sec_canonical_snapshot_integrity.required_metrics_reconciled'
  ];
  item text;
  v_table_name text;
  v_column_name text;
  v_policy_name text;
  existing_role pg_catalog.pg_roles%rowtype;
  policy_count integer;
  unexpected_policies integer;
  role_oid oid;
begin
  if current_database() <> 'postgres' then
    raise exception 'canonical scoring-read installation requires database postgres';
  end if;
  if current_setting('server_version_num')::integer < 170000 then
    raise exception 'canonical scoring-read installation requires PostgreSQL 17 or later';
  end if;
  if not exists (
    select 1
    from pg_catalog.pg_roles
    where rolname = current_user
      and (rolsuper or rolcreaterole)
  ) then
    raise exception 'canonical scoring-read installation requires a role-creating administrator';
  end if;

  foreach v_table_name in array array[
    'sec_companyfacts_raw',
    'sec_canonical_derived_metrics',
    'sec_canonical_snapshot_integrity'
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

  if pg_catalog.to_regprocedure('public.insert_sec_companyfacts_evidence(jsonb,jsonb)') is null
    or pg_catalog.to_regprocedure('public.insert_sec_filing_evidence(jsonb,jsonb)') is null
    or pg_catalog.to_regprocedure('public.insert_sec_canonical_derived_metrics(jsonb)') is null
    or pg_catalog.to_regprocedure('public.insert_sec_canonical_snapshot_integrity(jsonb)') is null then
    raise exception 'required Phase 11/12 writer functions are missing';
  end if;

  if pg_catalog.to_regrole('canonical_scoring_read') is not null then
    select * into existing_role
    from pg_catalog.pg_roles
    where rolname = 'canonical_scoring_read';
    if existing_role.rolinherit
      or existing_role.rolsuper
      or existing_role.rolcreatedb
      or existing_role.rolcreaterole
      or existing_role.rolbypassrls
      or existing_role.rolreplication then
      raise exception 'existing canonical_scoring_read attributes are incompatible';
    end if;
    if exists (
      select 1
      from pg_catalog.pg_auth_members am
      join pg_catalog.pg_roles r on r.oid = am.roleid
      join pg_catalog.pg_roles m on m.oid = am.member
      where m.rolname = 'canonical_scoring_read'
         or r.rolname = 'canonical_scoring_read'
    ) then
      raise exception 'canonical_scoring_read already has a role membership';
    end if;
  end if;

  foreach v_policy_name in array array[
    'canonical_scoring_read_sec_companyfacts_raw_select',
    'canonical_scoring_read_sec_canonical_derived_metrics_select',
    'canonical_scoring_read_sec_canonical_snapshot_integrity_select'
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
          and c.relname = replace(replace(v_policy_name, 'canonical_scoring_read_', ''), '_select', '')
        )
    ) then
      raise exception 'policy name % already exists on an unrelated table', v_policy_name;
    end if;
  end loop;

  foreach v_table_name in array array[
    'sec_companyfacts_raw',
    'sec_canonical_derived_metrics',
    'sec_canonical_snapshot_integrity'
  ]
  loop
    v_policy_name := 'canonical_scoring_read_' || v_table_name || '_select';
    select count(*)::integer into policy_count
    from pg_catalog.pg_policy p
    join pg_catalog.pg_class c on c.oid = p.polrelid
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname = v_table_name;
    select count(*)::integer into unexpected_policies
    from pg_catalog.pg_policy p
    join pg_catalog.pg_class c on c.oid = p.polrelid
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname = v_table_name
      and p.polname <> v_policy_name;
    if unexpected_policies > 0 then
      raise exception 'public.% already has an unrelated policy', v_table_name;
    end if;
    if policy_count > 1 then
      raise exception 'public.% has more than one policy', v_table_name;
    end if;
    if policy_count = 1 then
      role_oid := pg_catalog.to_regrole('canonical_scoring_read');
      if role_oid is null then
        raise exception 'policy % exists without canonical_scoring_read', v_policy_name;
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
  if pg_catalog.to_regrole('canonical_scoring_read') is null then
    create role canonical_scoring_read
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

grant connect on database postgres to canonical_scoring_read;
grant usage on schema public to canonical_scoring_read;
grant select on table public.sec_companyfacts_raw to canonical_scoring_read;
grant select on table public.sec_canonical_derived_metrics to canonical_scoring_read;
grant select on table public.sec_canonical_snapshot_integrity to canonical_scoring_read;

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_policy where polname = 'canonical_scoring_read_sec_companyfacts_raw_select'
  ) then
    create policy canonical_scoring_read_sec_companyfacts_raw_select
      on public.sec_companyfacts_raw
      for select
      to canonical_scoring_read
      using (true);
  end if;
  if not exists (
    select 1 from pg_catalog.pg_policy where polname = 'canonical_scoring_read_sec_canonical_derived_metrics_select'
  ) then
    create policy canonical_scoring_read_sec_canonical_derived_metrics_select
      on public.sec_canonical_derived_metrics
      for select
      to canonical_scoring_read
      using (true);
  end if;
  if not exists (
    select 1 from pg_catalog.pg_policy where polname = 'canonical_scoring_read_sec_canonical_snapshot_integrity_select'
  ) then
    create policy canonical_scoring_read_sec_canonical_snapshot_integrity_select
      on public.sec_canonical_snapshot_integrity
      for select
      to canonical_scoring_read
      using (true);
  end if;
end;
$$;

do $$
declare
  extra_table_privileges integer;
  extra_public_relations integer;
  writer_execute integer;
begin
  if exists (
    select 1
    from pg_catalog.pg_roles
    where rolname = 'canonical_scoring_read'
      and (
        rolinherit
        or rolsuper
        or rolcreatedb
        or rolcreaterole
        or rolbypassrls
        or rolreplication
      )
  ) then
    raise exception 'canonical_scoring_read attributes broadened during installation';
  end if;
  if not has_database_privilege('canonical_scoring_read', 'postgres', 'CONNECT')
    or has_database_privilege('canonical_scoring_read', 'postgres', 'CREATE')
    or not has_schema_privilege('canonical_scoring_read', 'public', 'USAGE')
    or has_schema_privilege('canonical_scoring_read', 'public', 'CREATE') then
    raise exception 'canonical_scoring_read database or schema access is not least-privilege';
  end if;
  if not has_table_privilege('canonical_scoring_read', 'public.sec_companyfacts_raw', 'SELECT')
    or not has_table_privilege('canonical_scoring_read', 'public.sec_canonical_derived_metrics', 'SELECT')
    or not has_table_privilege('canonical_scoring_read', 'public.sec_canonical_snapshot_integrity', 'SELECT') then
    raise exception 'canonical_scoring_read is missing a required SELECT grant';
  end if;

  select count(*)::integer into extra_table_privileges
  from information_schema.role_table_grants
  where grantee = 'canonical_scoring_read'
    and (
      table_schema <> 'public'
      or table_name not in (
        'sec_companyfacts_raw',
        'sec_canonical_derived_metrics',
        'sec_canonical_snapshot_integrity'
      )
      or privilege_type <> 'SELECT'
    );
  if extra_table_privileges > 0 then
    raise exception 'canonical_scoring_read has extra table privileges';
  end if;

  select count(*)::integer into extra_public_relations
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and c.relkind in ('r', 'p', 'v', 'm', 'f')
    and c.relname not in (
      'sec_companyfacts_raw',
      'sec_canonical_derived_metrics',
      'sec_canonical_snapshot_integrity'
    )
    and (
      has_table_privilege('canonical_scoring_read', c.oid, 'SELECT')
      or has_table_privilege('canonical_scoring_read', c.oid, 'INSERT')
      or has_table_privilege('canonical_scoring_read', c.oid, 'UPDATE')
      or has_table_privilege('canonical_scoring_read', c.oid, 'DELETE')
    );
  if extra_public_relations > 0 then
    raise exception 'canonical_scoring_read can access an unrelated public relation';
  end if;

  select count(*)::integer into writer_execute
  from pg_catalog.pg_proc p
  join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.proname in (
      'insert_sec_companyfacts_evidence',
      'insert_sec_filing_evidence',
      'insert_sec_canonical_derived_metrics',
      'insert_sec_canonical_snapshot_integrity'
    )
    and has_function_privilege('canonical_scoring_read', p.oid, 'EXECUTE');
  if writer_execute > 0 then
    raise exception 'canonical_scoring_read has writer-function EXECUTE privilege';
  end if;
end;
$$;

commit;
