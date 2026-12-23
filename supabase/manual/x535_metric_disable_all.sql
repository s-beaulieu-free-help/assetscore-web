-- X5.35: close every metric authorization after the approved inserts.
update public.sec_ticker_metric_authz set enabled = false where enabled;
select ticker, enabled, manifest_hash from public.sec_ticker_metric_authz order by ticker;
