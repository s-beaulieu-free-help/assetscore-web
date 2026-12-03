-- Run this as the database owner. It removes only the ingestion test ticker.
-- It does not grant delete to the application role, and it has no other ticker predicate.

delete from public.raw_price_bars
where ticker = 'ZZTEST';

delete from public.latest_prices
where ticker = 'ZZTEST';
