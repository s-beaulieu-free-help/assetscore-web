-- Disable the completed AVGO raw-fact ingest authorization (X5.24) and nothing else.
-- One transaction: the block raises, and the update is rolled back, unless AVGO is the
-- only enabled raw-ingest authorization and still has the exact X5.24 scope.
-- The AVGO row and its approved keys are kept, so a future separately reviewed
-- authorization can re-enable it through the established process.
do $$
declare
  avgo public.sec_ticker_ingest_authz%rowtype;
  others_before text;
  others_after text;
begin
  lock table public.sec_ticker_ingest_authz in share row exclusive mode;

  if (select count(*) from public.sec_ticker_ingest_authz where enabled) <> 1 then
    raise exception 'expected exactly one enabled raw-ingest authorization';
  end if;

  select * into avgo from public.sec_ticker_ingest_authz where ticker = 'AVGO' for update;
  if not found or not avgo.enabled then
    raise exception 'the AVGO raw-ingest authorization is not the enabled row';
  end if;

  if avgo.cik <> '0001730168'
     or avgo.filing_cutoff <> date '2026-12-16'
     or avgo.period_min <> date '2024-11-03'
     or avgo.period_max <> date '2026-11-01'
     or avgo.manifest_hash <> 'a7af75b056fa1b9b255f9fe449939fa5fc789982ba0dee89dfb3151e33b14445' then
    raise exception 'the AVGO raw-ingest authorization does not match the X5.24 scope';
  end if;

  if (select count(*) from public.sec_ticker_ingest_keys where ticker = 'AVGO') <> 56 then
    raise exception 'the AVGO approved key set is not the 56 X5.24 keys';
  end if;

  select coalesce(string_agg(a::text, '|' order by a.ticker), '') into others_before
  from public.sec_ticker_ingest_authz as a where a.ticker <> 'AVGO';

  update public.sec_ticker_ingest_authz set enabled = false where ticker = 'AVGO' and enabled;

  select coalesce(string_agg(a::text, '|' order by a.ticker), '') into others_after
  from public.sec_ticker_ingest_authz as a where a.ticker <> 'AVGO';
  if others_after is distinct from others_before then
    raise exception 'another raw-ingest authorization changed';
  end if;

  if exists (select 1 from public.sec_ticker_ingest_authz where enabled) then
    raise exception 'a raw-ingest authorization is still enabled';
  end if;
end
$$;

select ticker, enabled, cik, filing_cutoff, period_min, period_max, manifest_hash
from public.sec_ticker_ingest_authz
order by ticker;
