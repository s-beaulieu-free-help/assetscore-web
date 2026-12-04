-- NOT APPLIED.
-- Prepared 2026-12-04. Do not run this file until there is an explicit authorization.
-- It is ordered before 20261203180000 so a later directory run reconciles the hosted
-- legacy tables before that file's guard sees them. Do not apply it from this task.
-- It does not alter, update, or delete public.sec_statement_facts.
-- It does not grant UPDATE or DELETE.
-- Run the whole file as one statement. The work is a single DO block, so a failed
-- check rolls back every rename and create from this file.
--
-- Recognized starting states:
--   legacy: the empty three-table shape from the first proposal, with no conflicts table.
--   v4: the four-table shape already created by this file or by 20261203180000.
-- Any other catalog, any row in a legacy table, or any extra dependency raises.
-- A legacy run renames the empty tables, indexes, constraints, and sequences to
-- *_legacy_v2 and creates the V4 objects under the original names.
-- Rollback while the new tables are still empty: drop the four new tables and
-- rename the *_legacy_v2 tables, indexes, constraints, and sequences back.
-- After any observation is stored, leave both copies in place. Dropping either copy
-- destroys stored observations.

do $reconcile$
declare
  observations text;
  decisions text;
  selections text;
  conflicts text;
  legacy_observations constant text := 'accession:text:YES,cik:text:NO,concept:text:NO,filed:date:YES,fiscal_period:text:YES,fiscal_year:int4:YES,form:text:YES,frame:text:YES,ingested_at:timestamptz:NO,period_end:date:NO,period_start:date:YES,source_id:text:NO,taxonomy:text:NO,ticker:text:YES,unit:text:YES,value:numeric:YES';
  legacy_decisions constant text := 'decided_at:timestamptz:NO,id:int8:NO,previous_status:text:YES,reason:text:NO,rule_version:text:NO,source_id:text:NO,status:text:NO';
  shared_selections constant text := 'cik:text:NO,concept:text:NO,cutoff:date:YES,id:int8:NO,period_end:date:NO,period_start:date:YES,rule_version:text:NO,selected_at:timestamptz:NO,selection_scope:text:NO,source_id:text:NO,taxonomy:text:NO,unit:text:NO';
  v4_observations constant text := 'accession:text:YES,cik:text:NO,concept:text:NO,dimensions:text:YES,filed:date:YES,fingerprint:text:NO,fiscal_period:text:YES,fiscal_year:int4:YES,form:text:YES,frame:text:YES,ingested_at:timestamptz:NO,period_end:date:NO,period_start:date:YES,source_id:text:NO,taxonomy:text:NO,ticker:text:YES,unit:text:YES,value:numeric:YES';
  v4_decisions constant text := 'decided_at:timestamptz:NO,id:int8:NO,previous_decision_id:int8:YES,previous_status:text:YES,reason:text:NO,rule_version:text:NO,source_id:text:NO,status:text:NO';
  v4_conflicts constant text := 'detected_at:timestamptz:NO,id:int8:NO,incoming_fingerprint:text:NO,source_id:text:NO,stored_fingerprint:text:NO';
  action text;
  object_name text;
begin
  if to_regclass('public.sec_statement_facts') is null then
    raise exception 'sec_statement_facts is missing; this reconciliation does not create or replace it';
  end if;
  if not exists (select 1 from pg_roles where rolname = 'anon')
     or not exists (select 1 from pg_roles where rolname = 'authenticated')
     or not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise exception 'anon, authenticated, or service_role is missing';
  end if;

  select coalesce(string_agg(column_name || ':' || udt_name || ':' || is_nullable, ',' order by column_name), '')
    into observations
    from information_schema.columns
    where table_schema = 'public' and table_name = 'sec_fact_observations';
  select coalesce(string_agg(column_name || ':' || udt_name || ':' || is_nullable, ',' order by column_name), '')
    into decisions
    from information_schema.columns
    where table_schema = 'public' and table_name = 'sec_fact_decisions';
  select coalesce(string_agg(column_name || ':' || udt_name || ':' || is_nullable, ',' order by column_name), '')
    into selections
    from information_schema.columns
    where table_schema = 'public' and table_name = 'sec_fact_selections';
  select coalesce(string_agg(column_name || ':' || udt_name || ':' || is_nullable, ',' order by column_name), '')
    into conflicts
    from information_schema.columns
    where table_schema = 'public' and table_name = 'sec_fact_conflicts';

  if observations = legacy_observations and decisions = legacy_decisions and selections = shared_selections and conflicts = '' then
    action := 'legacy';
  elsif observations = v4_observations and decisions = v4_decisions and selections = shared_selections and conflicts = v4_conflicts then
    action := 'v4';
  else
    raise exception 'sec fact schema is not the recognized legacy or V4 shape';
  end if;

  if action = 'legacy' then
    lock table public.sec_fact_observations, public.sec_fact_decisions, public.sec_fact_selections in access exclusive mode;
    if (select count(*) from public.sec_fact_observations) <> 0
       or (select count(*) from public.sec_fact_decisions) <> 0
       or (select count(*) from public.sec_fact_selections) <> 0 then
      raise exception 'legacy sec fact tables contain rows; refusing to reconcile';
    end if;
    if exists (
      select 1 from pg_constraint
      where confrelid in ('public.sec_fact_observations'::regclass, 'public.sec_fact_decisions'::regclass, 'public.sec_fact_selections'::regclass)
        and conrelid not in ('public.sec_fact_observations'::regclass, 'public.sec_fact_decisions'::regclass, 'public.sec_fact_selections'::regclass)
    ) then
      raise exception 'another table references the legacy sec fact tables';
    end if;
    if exists (
      select 1
      from pg_depend dependency
      join pg_rewrite rewrite on rewrite.oid = dependency.objid
      join pg_class view_rel on view_rel.oid = rewrite.ev_class
      where dependency.refobjid in ('public.sec_fact_observations'::regclass, 'public.sec_fact_decisions'::regclass, 'public.sec_fact_selections'::regclass)
        and view_rel.relkind = 'v'
    ) then
      raise exception 'a view depends on the legacy sec fact tables';
    end if;
    if exists (select 1 from pg_policy where polrelid in ('public.sec_fact_observations'::regclass, 'public.sec_fact_decisions'::regclass, 'public.sec_fact_selections'::regclass)) then
      raise exception 'a row level policy already exists on a legacy sec fact table';
    end if;
    if (select string_agg(indexname, ',' order by indexname) from pg_indexes where schemaname = 'public' and tablename = 'sec_fact_observations')
         is distinct from 'sec_fact_observations_lookup,sec_fact_observations_pkey'
       or (select string_agg(indexname, ',' order by indexname) from pg_indexes where schemaname = 'public' and tablename = 'sec_fact_decisions')
         is distinct from 'sec_fact_decisions_pkey,sec_fact_decisions_source'
       or (select string_agg(indexname, ',' order by indexname) from pg_indexes where schemaname = 'public' and tablename = 'sec_fact_selections')
         is distinct from 'sec_fact_selections_key,sec_fact_selections_pkey' then
      raise exception 'legacy sec fact indexes do not match the recognized shape';
    end if;
    if (select string_agg(conname, ',' order by conname) from pg_constraint where conrelid = 'public.sec_fact_observations'::regclass)
         is distinct from 'sec_fact_observations_pkey'
       or (select string_agg(conname, ',' order by conname) from pg_constraint where conrelid = 'public.sec_fact_decisions'::regclass)
         is distinct from 'sec_fact_decisions_pkey,sec_fact_decisions_source_id_fkey,sec_fact_decisions_status_check'
       or (select string_agg(conname, ',' order by conname) from pg_constraint where conrelid = 'public.sec_fact_selections'::regclass)
         is distinct from 'sec_fact_selections_pkey,sec_fact_selections_selection_scope_check,sec_fact_selections_source_id_fkey' then
      raise exception 'legacy sec fact constraints do not match the recognized shape';
    end if;
    if (select string_agg(tgname, ',' order by tgname) from pg_trigger where tgrelid = 'public.sec_fact_observations'::regclass and not tgisinternal)
         is distinct from 'sec_fact_observations_immutable'
       or (select string_agg(tgname, ',' order by tgname) from pg_trigger where tgrelid = 'public.sec_fact_decisions'::regclass and not tgisinternal)
         is distinct from 'sec_fact_decisions_append_only'
       or (select string_agg(tgname, ',' order by tgname) from pg_trigger where tgrelid = 'public.sec_fact_selections'::regclass and not tgisinternal)
         is distinct from 'sec_fact_selections_keep_accepted'
       or (select pg_get_triggerdef(oid) from pg_trigger where tgrelid = 'public.sec_fact_selections'::regclass and tgname = 'sec_fact_selections_keep_accepted')
         not like '%BEFORE INSERT OR UPDATE%' then
      raise exception 'legacy sec fact triggers do not match the recognized shape';
    end if;
    if exists (
      select 1 from information_schema.role_table_grants
      where table_schema = 'public'
        and table_name in ('sec_fact_observations', 'sec_fact_decisions', 'sec_fact_selections')
        and grantee in ('anon', 'authenticated', 'PUBLIC')
    ) then
      raise exception 'anon, authenticated, or public has a grant on a legacy sec fact table';
    end if;
    if (select string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants where table_schema = 'public' and table_name = 'sec_fact_observations' and grantee = 'service_role')
         is distinct from 'INSERT,SELECT'
       or (select string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants where table_schema = 'public' and table_name = 'sec_fact_decisions' and grantee = 'service_role')
         is distinct from 'INSERT,SELECT'
       or (select string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants where table_schema = 'public' and table_name = 'sec_fact_selections' and grantee = 'service_role')
         is distinct from 'INSERT,SELECT,UPDATE' then
      raise exception 'service_role grants on the legacy sec fact tables do not match the recognized shape';
    end if;

    for object_name in
      select conname from pg_constraint
      where conrelid in ('public.sec_fact_observations'::regclass, 'public.sec_fact_decisions'::regclass, 'public.sec_fact_selections'::regclass)
    loop
      execute format('alter table %s rename constraint %I to %I',
        (select conrelid::regclass::text from pg_constraint where conname = object_name and connamespace = 'public'::regnamespace),
        object_name, object_name || '_legacy_v2');
    end loop;
    for object_name in
      select indexname from pg_indexes
      where schemaname = 'public' and tablename in ('sec_fact_observations', 'sec_fact_decisions', 'sec_fact_selections')
        and indexname not like '%\_legacy\_v2' escape '\'
    loop
      execute format('alter index public.%I rename to %I', object_name, object_name || '_legacy_v2');
    end loop;
    alter sequence public.sec_fact_decisions_id_seq rename to sec_fact_decisions_legacy_v2_id_seq;
    alter sequence public.sec_fact_selections_id_seq rename to sec_fact_selections_legacy_v2_id_seq;
    drop trigger sec_fact_observations_immutable on public.sec_fact_observations;
    drop trigger sec_fact_decisions_append_only on public.sec_fact_decisions;
    drop trigger sec_fact_selections_keep_accepted on public.sec_fact_selections;
    alter table public.sec_fact_observations rename to sec_fact_observations_legacy_v2;
    alter table public.sec_fact_decisions rename to sec_fact_decisions_legacy_v2;
    alter table public.sec_fact_selections rename to sec_fact_selections_legacy_v2;
    revoke all on public.sec_fact_observations_legacy_v2, public.sec_fact_decisions_legacy_v2, public.sec_fact_selections_legacy_v2 from anon, authenticated, service_role, public;

    execute $v4$
      create table public.sec_fact_observations (
        source_id text primary key,
        fingerprint text not null,
        cik text not null,
        ticker text,
        taxonomy text not null,
        concept text not null,
        value numeric,
        unit text,
        period_start date,
        period_end date not null,
        filed date,
        accession text,
        form text,
        fiscal_year integer,
        fiscal_period text,
        frame text,
        dimensions text,
        ingested_at timestamptz not null default now(),
        constraint sec_fact_observations_not_calculated check (concept not like 'metric:%')
      );
      create index sec_fact_observations_lookup
        on public.sec_fact_observations (cik, taxonomy, concept, period_end, filed);
      create table public.sec_fact_conflicts (
        id bigint generated always as identity primary key,
        source_id text not null references public.sec_fact_observations (source_id),
        stored_fingerprint text not null,
        incoming_fingerprint text not null,
        detected_at timestamptz not null default now()
      );
      create index sec_fact_conflicts_source
        on public.sec_fact_conflicts (source_id, detected_at);
      create table public.sec_fact_decisions (
        id bigint generated always as identity primary key,
        source_id text not null references public.sec_fact_observations (source_id),
        decided_at timestamptz not null default now(),
        rule_version text not null,
        status text not null check (status in ('accepted', 'rejected', 'pending', 'superseded', 'missing-provenance', 'invalid')),
        reason text not null,
        previous_decision_id bigint,
        previous_status text
      );
      create index sec_fact_decisions_source
        on public.sec_fact_decisions (source_id, decided_at desc, id desc);
      create table public.sec_fact_selections (
        id bigint generated always as identity primary key,
        selection_scope text not null check (selection_scope in ('current', 'historical')),
        cik text not null,
        taxonomy text not null,
        concept text not null,
        unit text not null,
        period_start date,
        period_end date not null,
        cutoff date,
        rule_version text not null,
        source_id text not null references public.sec_fact_observations (source_id),
        selected_at timestamptz not null default now()
      );
      create index sec_fact_selections_lookup
        on public.sec_fact_selections (selection_scope, cik, taxonomy, concept, period_end, selected_at desc);
    $v4$;

    execute $functions$
      create or replace function public.reject_sec_observation_change()
      returns trigger language plpgsql as $fn$
      begin
        raise exception 'sec_fact_observations are immutable';
      end;
      $fn$;
      create trigger sec_fact_observations_immutable
        before update or delete on public.sec_fact_observations
        for each row execute function public.reject_sec_observation_change();
      create or replace function public.reject_sec_conflict_change()
      returns trigger language plpgsql as $fn$
      begin
        raise exception 'sec_fact_conflicts are append-only';
      end;
      $fn$;
      create trigger sec_fact_conflicts_append_only
        before update or delete on public.sec_fact_conflicts
        for each row execute function public.reject_sec_conflict_change();
      create or replace function public.reject_sec_decision_change()
      returns trigger language plpgsql as $fn$
      begin
        raise exception 'sec_fact_decisions are append-only';
      end;
      $fn$;
      create trigger sec_fact_decisions_append_only
        before update or delete on public.sec_fact_decisions
        for each row execute function public.reject_sec_decision_change();
      create or replace function public.reject_sec_selection_change()
      returns trigger language plpgsql as $fn$
      begin
        raise exception 'sec_fact_selections are append-only';
      end;
      $fn$;
      create trigger sec_fact_selections_append_only
        before update or delete on public.sec_fact_selections
        for each row execute function public.reject_sec_selection_change();
      create or replace function public.keep_accepted_sec_selection()
      returns trigger language plpgsql as $fn$
      declare
        chosen public.sec_fact_observations;
        current_source text;
        current_filed date;
        latest_status text;
      begin
        perform pg_advisory_xact_lock(hashtext(new.cik || '|' || new.taxonomy || '|' || new.concept || '|' || new.period_end::text));
        select * into chosen from public.sec_fact_observations where source_id = new.source_id;
        if not found or chosen.value is null or chosen.accession is null or chosen.filed is null then
          return null;
        end if;
        select status into latest_status
          from public.sec_fact_decisions
          where source_id = new.source_id
          order by decided_at desc, id desc
          limit 1;
        if latest_status is distinct from 'accepted' then
          return null;
        end if;
        if new.selection_scope = 'historical' and (new.cutoff is null or chosen.filed > new.cutoff) then
          return null;
        end if;
        select source_id into current_source
          from public.sec_fact_selections
          where selection_scope = new.selection_scope
            and cik = new.cik
            and taxonomy = new.taxonomy
            and concept = new.concept
            and unit = new.unit
            and period_end = new.period_end
            and rule_version = new.rule_version
            and coalesce(period_start, '0001-01-01'::date) = coalesce(new.period_start, '0001-01-01'::date)
            and coalesce(cutoff, '9999-12-31'::date) = coalesce(new.cutoff, '9999-12-31'::date)
          order by selected_at desc, id desc
          limit 1;
        if current_source is not null then
          select filed into current_filed from public.sec_fact_observations where source_id = current_source;
          if current_filed is not null and chosen.filed < current_filed then
            return null;
          end if;
        end if;
        return new;
      end;
      $fn$;
      create trigger sec_fact_selections_keep_accepted
        before insert on public.sec_fact_selections
        for each row execute function public.keep_accepted_sec_selection();
    $functions$;

    alter table public.sec_fact_observations enable row level security;
    alter table public.sec_fact_conflicts enable row level security;
    alter table public.sec_fact_decisions enable row level security;
    alter table public.sec_fact_selections enable row level security;
    revoke all on public.sec_fact_observations, public.sec_fact_conflicts, public.sec_fact_decisions, public.sec_fact_selections from anon, authenticated;
    grant select, insert on public.sec_fact_observations to service_role;
    grant select, insert on public.sec_fact_conflicts to service_role;
    grant select, insert on public.sec_fact_decisions to service_role;
    grant select, insert on public.sec_fact_selections to service_role;

    if (select count(*) from public.sec_fact_observations_legacy_v2) <> 0
       or (select count(*) from public.sec_fact_decisions_legacy_v2) <> 0
       or (select count(*) from public.sec_fact_selections_legacy_v2) <> 0 then
      raise exception 'legacy sec fact rows changed during reconciliation';
    end if;
  else
    lock table public.sec_fact_observations, public.sec_fact_decisions, public.sec_fact_selections, public.sec_fact_conflicts in access exclusive mode;
  end if;

  if (select coalesce(string_agg(column_name || ':' || udt_name || ':' || is_nullable, ',' order by column_name), '') from information_schema.columns where table_schema = 'public' and table_name = 'sec_fact_observations')
       is distinct from v4_observations
     or (select coalesce(string_agg(column_name || ':' || udt_name || ':' || is_nullable, ',' order by column_name), '') from information_schema.columns where table_schema = 'public' and table_name = 'sec_fact_decisions')
       is distinct from v4_decisions
     or (select coalesce(string_agg(column_name || ':' || udt_name || ':' || is_nullable, ',' order by column_name), '') from information_schema.columns where table_schema = 'public' and table_name = 'sec_fact_selections')
       is distinct from shared_selections
     or (select coalesce(string_agg(column_name || ':' || udt_name || ':' || is_nullable, ',' order by column_name), '') from information_schema.columns where table_schema = 'public' and table_name = 'sec_fact_conflicts')
       is distinct from v4_conflicts then
    raise exception 'post-check failed: sec fact columns are not the V4 shape';
  end if;
  if (select indexdef from pg_indexes where schemaname = 'public' and indexname = 'sec_fact_observations_lookup')
       is distinct from 'CREATE INDEX sec_fact_observations_lookup ON public.sec_fact_observations USING btree (cik, taxonomy, concept, period_end, filed)'
     or (select string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants where table_schema = 'public' and table_name = 'sec_fact_selections' and grantee = 'service_role')
       is distinct from 'INSERT,SELECT'
     or exists (
       select 1 from information_schema.role_table_grants
       where table_schema = 'public'
         and table_name in ('sec_fact_observations', 'sec_fact_conflicts', 'sec_fact_decisions', 'sec_fact_selections')
         and grantee = 'service_role'
         and privilege_type in ('DELETE', 'UPDATE', 'TRUNCATE')
     )
     or exists (
       select 1 from information_schema.role_table_grants
       where table_schema = 'public'
         and table_name in ('sec_fact_observations', 'sec_fact_conflicts', 'sec_fact_decisions', 'sec_fact_selections')
         and grantee in ('anon', 'authenticated', 'PUBLIC')
     ) then
    raise exception 'post-check failed: V4 index or grants are not in place';
  end if;
  if (select string_agg(tgname, ',' order by tgname) from pg_trigger where tgrelid = 'public.sec_fact_selections'::regclass and not tgisinternal)
       is distinct from 'sec_fact_selections_append_only,sec_fact_selections_keep_accepted'
     or (select pg_get_triggerdef(oid) from pg_trigger where tgname = 'sec_fact_selections_keep_accepted' and tgrelid = 'public.sec_fact_selections'::regclass)
       not like '%BEFORE INSERT ON%' then
    raise exception 'post-check failed: selection triggers are not append-only';
  end if;
end;
$reconcile$;
