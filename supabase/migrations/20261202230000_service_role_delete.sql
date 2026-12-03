-- The service role can insert and update, and it also needs delete for test cleanup
-- and for replacing a ticker's normalization audit on a later run.

grant delete on public.raw_price_bars, public.normalized_price_bars, public.corporate_actions, public.normalization_decisions, public.latest_prices, public.sec_statement_facts, public.ingestion_runs to service_role;

delete from public.raw_price_bars where ticker = 'ZZTEST';
delete from public.latest_prices where ticker = 'ZZTEST';
