-- X5.35 score snapshot publication path.
-- Ranking publication already writes score_snapshots with the service role.
-- This file restores that authorized path: public read, service-role write,
-- and methodology 4. It does not grant table access to anon or authenticated
-- beyond SELECT, and it does not grant owner or ingest-role writes.

create table if not exists public.score_snapshots (
  symbol text not null,
  as_of date not null,
  methodology_version text not null,
  company_name text,
  industry_group text not null check (industry_group in ('general', 'bank', 'insurance', 'reit')),
  sector text,
  industry text,
  score integer not null check (score between 0 and 100),
  value_score integer check (value_score between 0 and 100),
  growth_score integer check (growth_score between 0 and 100),
  quality_score integer check (quality_score between 0 and 100),
  health_score integer check (health_score between 0 and 100),
  momentum_score integer check (momentum_score between 0 and 100),
  statement_date date,
  primary key (symbol, as_of, methodology_version)
);

alter table public.score_snapshots enable row level security;

do $$
declare
  constraint_row record;
begin
  for constraint_row in
    select con.conname
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_namespace nsp on nsp.oid = rel.relnamespace
    where nsp.nspname = 'public'
      and rel.relname = 'score_snapshots'
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) ilike '%methodology_version%'
  loop
    execute format('alter table public.score_snapshots drop constraint %I', constraint_row.conname);
  end loop;
end $$;

alter table public.score_snapshots
  add constraint score_snapshots_methodology_version_check
  check (methodology_version in ('1', '2', '3', '4'));

revoke all on public.score_snapshots from anon, authenticated;
grant select on public.score_snapshots to anon, authenticated;

do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'service_role') then
    grant select, insert, update on public.score_snapshots to service_role;
  end if;
end
$$;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'score_snapshots' and policyname = 'assetscore_score_snapshots_read'
  ) then
    create policy assetscore_score_snapshots_read
    on public.score_snapshots
    for select
    to anon, authenticated
    using (true);
  end if;
end
$$;

notify pgrst, 'reload schema';
