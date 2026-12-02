-- Daily holding snapshots. A row is the shares and close recorded that day.
-- Later edits to the portfolio do not update these rows.

create table if not exists public.portfolio_history_days (
  portfolio_id uuid not null references public.portfolios (id) on delete cascade,
  snapshot_date date not null,
  currency text not null default 'USD',
  primary key (portfolio_id, snapshot_date)
);

alter table public.portfolio_history_days enable row level security;
revoke all on public.portfolio_history_days from anon, authenticated;
grant select on public.portfolio_history_days to authenticated;
grant select, insert on public.portfolio_history_days to service_role;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'portfolio_history_days' and policyname = 'portfolio_history_days_owner_read'
  ) then
    create policy portfolio_history_days_owner_read
    on public.portfolio_history_days
    for select
    to authenticated
    using (
      exists (
        select 1 from public.portfolios
        where portfolios.id = portfolio_history_days.portfolio_id
          and portfolios.user_id = auth.uid()
      )
    );
  end if;
end;
$$;

create table if not exists public.portfolio_holding_history (
  portfolio_id uuid not null references public.portfolios (id) on delete cascade,
  snapshot_date date not null,
  ticker text not null,
  shares numeric not null check (shares > 0),
  close_price numeric check (close_price is null or close_price > 0),
  price_date date,
  market_value numeric check (market_value is null or market_value >= 0),
  allocation_percent numeric check (allocation_percent is null or (allocation_percent >= 0 and allocation_percent <= 100)),
  currency text not null default 'USD',
  primary key (portfolio_id, snapshot_date, ticker)
);

create index if not exists portfolio_holding_history_portfolio_date
  on public.portfolio_holding_history (portfolio_id, snapshot_date);

alter table public.portfolio_holding_history enable row level security;
revoke all on public.portfolio_holding_history from anon, authenticated;
grant select on public.portfolio_holding_history to authenticated;
grant select, insert on public.portfolio_holding_history to service_role;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'portfolio_holding_history' and policyname = 'portfolio_holding_history_owner_read'
  ) then
    create policy portfolio_holding_history_owner_read
    on public.portfolio_holding_history
    for select
    to authenticated
    using (
      exists (
        select 1 from public.portfolios
        where portfolios.id = portfolio_holding_history.portfolio_id
          and portfolios.user_id = auth.uid()
      )
    );
  end if;
end;
$$;
