-- NOT APPLIED.
-- Proposal only. Do not run this file until there is an explicit authorization.
-- Version sec-fact-selection-2. It adds four tables. It does not alter, update, or delete public.sec_statement_facts.
-- Rollback drops the new tables only: sec_fact_conflicts, sec_fact_selections, sec_fact_decisions, sec_fact_observations.
-- That rollback removes the proposed copy. It is not a way to erase SEC observations from sec_statement_facts.
-- Once any of these tables contains observations, stopping the feature means leaving the tables in place. Dropping them destroys stored observations.
-- The current table holds 218,905 collapsed rows and stays unchanged.
-- The 515 cached company-facts files contain 13,024,252 raw fact rows.
-- Identity does not include ticker or value. A different value for the same identity is a conflict, not an update.
-- Selections are append-only. A current pointer is the latest inserted row, and earlier selection rows remain.

do $$
begin
  if to_regclass('public.sec_fact_observations') is not null
     and not exists (
       select 1 from information_schema.columns
       where table_schema = 'public' and table_name = 'sec_fact_observations' and column_name = 'fingerprint'
     ) then
    raise exception 'sec_fact_observations already exists without the proposed fingerprint column; this file is not an upgrade';
  end if;
  if to_regclass('public.sec_fact_observations') is not null
     and not exists (
       select 1 from information_schema.columns
       where table_schema = 'public' and table_name = 'sec_fact_observations' and column_name = 'dimensions'
     ) then
    raise exception 'sec_fact_observations already exists without the proposed dimensions column; this file is not an upgrade';
  end if;
  if to_regclass('public.sec_fact_decisions') is not null
     and not exists (
       select 1 from information_schema.columns
       where table_schema = 'public' and table_name = 'sec_fact_decisions' and column_name = 'previous_decision_id'
     ) then
    raise exception 'sec_fact_decisions already exists without previous_decision_id; this file is not an upgrade';
  end if;
end $$;

create table if not exists public.sec_fact_observations (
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

create index if not exists sec_fact_observations_lookup
  on public.sec_fact_observations (cik, taxonomy, concept, period_end, filed);

create or replace function public.reject_sec_observation_change()
returns trigger
language plpgsql
as $$
begin
  raise exception 'sec_fact_observations are immutable';
end;
$$;

drop trigger if exists sec_fact_observations_immutable on public.sec_fact_observations;
create trigger sec_fact_observations_immutable
  before update or delete on public.sec_fact_observations
  for each row execute function public.reject_sec_observation_change();

create table if not exists public.sec_fact_conflicts (
  id bigint generated always as identity primary key,
  source_id text not null references public.sec_fact_observations (source_id),
  stored_fingerprint text not null,
  incoming_fingerprint text not null,
  detected_at timestamptz not null default now()
);

create index if not exists sec_fact_conflicts_source
  on public.sec_fact_conflicts (source_id, detected_at);

create or replace function public.reject_sec_conflict_change()
returns trigger
language plpgsql
as $$
begin
  raise exception 'sec_fact_conflicts are append-only';
end;
$$;

drop trigger if exists sec_fact_conflicts_append_only on public.sec_fact_conflicts;
create trigger sec_fact_conflicts_append_only
  before update or delete on public.sec_fact_conflicts
  for each row execute function public.reject_sec_conflict_change();

create table if not exists public.sec_fact_decisions (
  id bigint generated always as identity primary key,
  source_id text not null references public.sec_fact_observations (source_id),
  decided_at timestamptz not null default now(),
  rule_version text not null,
  status text not null check (status in ('accepted', 'rejected', 'pending', 'superseded', 'missing-provenance', 'invalid')),
  reason text not null,
  previous_decision_id bigint,
  previous_status text
);

create index if not exists sec_fact_decisions_source
  on public.sec_fact_decisions (source_id, decided_at desc, id desc);

create or replace function public.reject_sec_decision_change()
returns trigger
language plpgsql
as $$
begin
  raise exception 'sec_fact_decisions are append-only';
end;
$$;

drop trigger if exists sec_fact_decisions_append_only on public.sec_fact_decisions;
create trigger sec_fact_decisions_append_only
  before update or delete on public.sec_fact_decisions
  for each row execute function public.reject_sec_decision_change();

create table if not exists public.sec_fact_selections (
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

create index if not exists sec_fact_selections_lookup
  on public.sec_fact_selections (selection_scope, cik, taxonomy, concept, period_end, selected_at desc);

create or replace function public.reject_sec_selection_change()
returns trigger
language plpgsql
as $$
begin
  raise exception 'sec_fact_selections are append-only';
end;
$$;

drop trigger if exists sec_fact_selections_append_only on public.sec_fact_selections;
create trigger sec_fact_selections_append_only
  before update or delete on public.sec_fact_selections
  for each row execute function public.reject_sec_selection_change();

create or replace function public.keep_accepted_sec_selection()
returns trigger
language plpgsql
as $$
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
$$;

drop trigger if exists sec_fact_selections_keep_accepted on public.sec_fact_selections;
create trigger sec_fact_selections_keep_accepted
  before insert on public.sec_fact_selections
  for each row execute function public.keep_accepted_sec_selection();

alter table public.sec_fact_observations enable row level security;
alter table public.sec_fact_conflicts enable row level security;
alter table public.sec_fact_decisions enable row level security;
alter table public.sec_fact_selections enable row level security;

revoke all on public.sec_fact_observations, public.sec_fact_conflicts, public.sec_fact_decisions, public.sec_fact_selections from anon, authenticated;
grant select, insert on public.sec_fact_observations to service_role;
grant select, insert on public.sec_fact_conflicts to service_role;
grant select, insert on public.sec_fact_decisions to service_role;
grant select, insert on public.sec_fact_selections to service_role;
