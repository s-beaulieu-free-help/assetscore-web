-- Official financial releases cached for the Markets page.
-- The service role writes. Visitors can read the cache and cannot change it.

create table if not exists public.market_news (
  url text primary key,
  title text not null,
  publisher text not null,
  published_at timestamptz not null,
  description text,
  category text not null check (category in ('Markets', 'Economy', 'Stocks', 'Technology', 'Earnings', 'Commodities')),
  tickers text[] not null default '{}',
  source_id text not null,
  fetched_at timestamptz not null default now()
);

create index if not exists market_news_published_at_idx on public.market_news (published_at desc);

alter table public.market_news enable row level security;
grant select on public.market_news to anon, authenticated;
grant select, insert, update, delete on public.market_news to service_role;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public'
      and tablename = 'market_news'
      and policyname = 'market_news_public_read'
  ) then
    create policy market_news_public_read
    on public.market_news
    for select
    to anon, authenticated
    using (true);
  end if;
end $$;
