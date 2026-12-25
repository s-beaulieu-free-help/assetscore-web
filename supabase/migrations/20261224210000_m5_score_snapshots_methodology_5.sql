-- Methodology 5: permit score_snapshots methodology_version '5'.
-- Versions 1-4 remain valid. This file does not delete, rewrite, or reset rows,
-- and it does not change ownership, grants, row level security, or policies.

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
  check (methodology_version in ('1', '2', '3', '4', '5'));
