-- NOT APPLIED.
-- Proposal only. Do not run this file until there is an explicit authorization.
-- It adds three tables. It does not alter, update, or delete public.sec_statement_facts.
-- Rollback: drop public.sec_fact_selections, public.sec_fact_decisions, and public.sec_fact_observations.
-- That rollback does not touch the existing fact table.
-- Storage: public.sec_statement_facts holds 218,905 collapsed rows and stays unchanged.
-- The 515 cached company-facts files contain 13,024,252 raw fact rows.
-- Keeping every accession would add about 13 million observation rows, several gigabytes with indexes.
-- Decisions add one row per validation. A revision adds another row. Selections store one pointer per metric and cutoff.

create table if not exists public.sec_fact_observations (
  source_id text primary key,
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
  ingested_at timestamptz not null default now()
);

create index if not exists sec_fact_observations_lookup
  on public.sec_fact_observations (cik, taxonomy, concept, period_end);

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

create table if not exists public.sec_fact_decisions (
  id bigint generated always as identity primary key,
  source_id text not null references public.sec_fact_observations (source_id),
  decided_at timestamptz not null default now(),
  rule_version text not null,
  status text not null check (status in ('accepted', 'rejected', 'pending', 'superseded', 'missing-provenance', 'invalid')),
  reason text not null,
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

create unique index if not exists sec_fact_selections_key
  on public.sec_fact_selections (
    selection_scope,
    cik,
    taxonomy,
    concept,
    unit,
    period_end,
    rule_version,
    coalesce(period_start, '0001-01-01'::date),
    coalesce(cutoff, '9999-12-31'::date)
  );

create or replace function public.keep_accepted_sec_selection()
returns trigger
language plpgsql
as $$
declare
  chosen public.sec_fact_observations;
  current_row public.sec_fact_observations;
  latest_status text;
begin
  select * into chosen from public.sec_fact_observations where source_id = new.source_id;
  if not found or chosen.value is null or chosen.accession is null or chosen.filed is null then
    if tg_op = 'UPDATE' then
      return old;
    end if;
    return null;
  end if;
  select status into latest_status
    from public.sec_fact_decisions
    where source_id = new.source_id
    order by decided_at desc, id desc
    limit 1;
  if latest_status is distinct from 'accepted' then
    if tg_op = 'UPDATE' then
      return old;
    end if;
    return null;
  end if;
  if new.selection_scope = 'historical' and (new.cutoff is null or chosen.filed > new.cutoff) then
    if tg_op = 'UPDATE' then
      return old;
    end if;
    return null;
  end if;
  if tg_op = 'UPDATE' then
    select * into current_row from public.sec_fact_observations where source_id = old.source_id;
    if current_row.filed is not null and chosen.filed < current_row.filed then
      return old;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists sec_fact_selections_keep_accepted on public.sec_fact_selections;
create trigger sec_fact_selections_keep_accepted
  before insert or update on public.sec_fact_selections
  for each row execute function public.keep_accepted_sec_selection();

alter table public.sec_fact_observations enable row level security;
alter table public.sec_fact_decisions enable row level security;
alter table public.sec_fact_selections enable row level security;

revoke all on public.sec_fact_observations, public.sec_fact_decisions, public.sec_fact_selections from anon, authenticated;
grant select, insert on public.sec_fact_observations to service_role;
grant select, insert on public.sec_fact_decisions to service_role;
grant select, insert, update on public.sec_fact_selections to service_role;
