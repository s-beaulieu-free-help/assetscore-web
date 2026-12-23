-- X5.35 score_snapshots service_role privileges.
-- The ranking publisher upserts snapshots as service_role, which needs SELECT,
-- INSERT and UPDATE. The default privileges of postgres in schema public also
-- give service_role TRUNCATE, REFERENCES, TRIGGER and MAINTAIN on new tables.
-- This revokes those four on public.score_snapshots only. It does not touch
-- anon, authenticated, other tables, default privileges or role memberships.
-- MAINTAIN exists from PostgreSQL 17. Rerunning is a no-op.

do $$
declare
  excess text;
begin
  if pg_catalog.to_regclass('public.score_snapshots') is null then
    raise exception 'public.score_snapshots does not exist';
  end if;
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'service_role') then
    raise exception 'role service_role does not exist';
  end if;

  revoke truncate, references, trigger on table public.score_snapshots from service_role;
  if pg_catalog.current_setting('server_version_num')::integer >= 170000 then
    execute 'revoke maintain on table public.score_snapshots from service_role';
  end if;

  if not (
    pg_catalog.has_table_privilege('service_role', 'public.score_snapshots', 'SELECT')
    and pg_catalog.has_table_privilege('service_role', 'public.score_snapshots', 'INSERT')
    and pg_catalog.has_table_privilege('service_role', 'public.score_snapshots', 'UPDATE')
  ) then
    raise exception 'service_role must keep SELECT, INSERT and UPDATE on public.score_snapshots';
  end if;

  select pg_catalog.string_agg(p.privilege, ', ' order by p.privilege) into excess
  from (values ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) as p(privilege)
  where pg_catalog.has_table_privilege('service_role', 'public.score_snapshots', p.privilege);
  if pg_catalog.current_setting('server_version_num')::integer >= 170000 then
    if pg_catalog.has_table_privilege('service_role', 'public.score_snapshots', 'MAINTAIN') then
      excess := pg_catalog.concat_ws(', ', excess, 'MAINTAIN');
    end if;
  end if;
  if excess is not null then
    raise exception 'service_role still holds % on public.score_snapshots', excess;
  end if;
end
$$;
