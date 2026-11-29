-- Allocation input and strategy are stored beside the existing percentage.
-- Existing rows stay percentage targets. New amount and share fields start empty.

alter table public.portfolios
  add column if not exists input_mode text not null default 'percent',
  add column if not exists allocation_strategy text not null default 'fixed',
  add column if not exists base_value numeric;

alter table public.portfolio_stocks
  add column if not exists amount numeric,
  add column if not exists shares numeric;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'portfolios_input_mode_check') then
    alter table public.portfolios
      add constraint portfolios_input_mode_check check (input_mode in ('percent', 'dollar'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'portfolios_allocation_strategy_check') then
    alter table public.portfolios
      add constraint portfolios_allocation_strategy_check check (allocation_strategy in ('fixed', 'market'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'portfolios_base_value_positive') then
    alter table public.portfolios
      add constraint portfolios_base_value_positive check (base_value is null or base_value > 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'portfolio_stocks_amount_positive') then
    alter table public.portfolio_stocks
      add constraint portfolio_stocks_amount_positive check (amount is null or amount > 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'portfolio_stocks_shares_positive') then
    alter table public.portfolio_stocks
      add constraint portfolio_stocks_shares_positive check (shares is null or shares > 0);
  end if;
end $$;
