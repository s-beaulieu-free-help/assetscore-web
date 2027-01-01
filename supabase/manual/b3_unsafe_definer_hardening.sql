-- Stage B3 local draft only. Do not apply to production.
-- Hardens the two SECURITY DEFINER functions that Stage B2 classified UNSAFE.
-- Bodies follow the Stage B2 production definitions (lockdown md5
-- handle_new_user a013b14af11ed2bc7797af999026d0c8,
-- complete_portfolio a8a973bf1130a731852bb09dc0ba0333).
-- search_path is pinned to empty, remaining built-ins are schema-qualified,
-- and complete_portfolio rechecks user_id on UPDATE.
-- This file is not a supabase/migrations entry and is not authorized for apply.
-- PUBLIC EXECUTE on handle_new_user is left unchanged: the trigger-firing role
-- was not confirmed in Stage B2.

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  insert into public.profiles (id, display_name)
  values (
    new.id,
    new.raw_user_meta_data operator(pg_catalog.->>) 'display_name'
  );
  return new;
end;
$function$;

create or replace function public.complete_portfolio(p_portfolio_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_total numeric;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  perform 1
  from public.portfolios
  where id = p_portfolio_id
    and user_id = auth.uid()
  for update;

  if not found then
    raise exception 'Portfolio not found or access denied';
  end if;

  select coalesce(pg_catalog.sum(allocation), 0)
  into v_total
  from public.portfolio_stocks
  where portfolio_id = p_portfolio_id;

  if pg_catalog.abs(v_total - 100) > 0.0001 then
    raise exception
      'Portfolio allocation must total 100%%. Current total: %',
      v_total;
  end if;

  update public.portfolios
  set status = 'complete'
  where id = p_portfolio_id
    and user_id = auth.uid();
end;
$function$;

revoke all on function public.complete_portfolio(uuid) from public;
grant execute on function public.complete_portfolio(uuid) to authenticated;
