-- X5.35: enable only the MRNA metric authorization for one restricted insert run.
update public.sec_ticker_metric_authz set enabled = (ticker = 'MRNA') where enabled is distinct from (ticker = 'MRNA');
select ticker, enabled, manifest_hash from public.sec_ticker_metric_authz order by ticker;
