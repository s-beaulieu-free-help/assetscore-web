-- Free accounts get 10 distinct stock evaluations each calendar month.
-- The application fallback matches this number.

update public.plan_limits
set stock_evaluations_per_month = 10
where id = 'free';

insert into public.plan_limits (id, stock_evaluations_per_month)
values ('free', 10)
on conflict (id) do update set stock_evaluations_per_month = excluded.stock_evaluations_per_month;

create or replace function public.record_stock_evaluation(p_ticker text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
  symbol text := upper(btrim(coalesce(p_ticker, '')));
  period date := (date_trunc('month', timezone('utc', now())))::date;
  used integer;
  month_limit integer;
begin
  if uid is null then
    return jsonb_build_object('allowed', true, 'unlimited', false);
  end if;

  if public.has_pro_access(uid) then
    return jsonb_build_object('allowed', true, 'unlimited', true);
  end if;

  if symbol = '' then
    return jsonb_build_object('allowed', false, 'unlimited', false);
  end if;

  perform pg_advisory_xact_lock(hashtext(uid::text));

  select stock_evaluations_per_month
  into month_limit
  from public.plan_limits
  where id = 'free';
  month_limit := coalesce(month_limit, 10);

  if exists (
    select 1 from public.stock_evaluations
    where user_id = uid and ticker = symbol and period_start = period
  ) then
    return jsonb_build_object('allowed', true, 'unlimited', false, 'repeat', true, 'limit', month_limit);
  end if;

  select count(*) into used
  from public.stock_evaluations
  where user_id = uid and period_start = period;

  if used >= month_limit then
    return jsonb_build_object('allowed', false, 'unlimited', false, 'used', used, 'limit', month_limit);
  end if;

  insert into public.stock_evaluations (user_id, ticker, period_start)
  values (uid, symbol, period);

  return jsonb_build_object('allowed', true, 'unlimited', false, 'used', used + 1, 'limit', month_limit);
end;
$$;

revoke all on function public.record_stock_evaluation(text) from public, anon;
grant execute on function public.record_stock_evaluation(text) to authenticated;
