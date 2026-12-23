-- X5.35: enable only the DD metric authorization for one restricted insert run.
update public.sec_ticker_metric_authz set enabled = (ticker = 'DD') where enabled is distinct from (ticker = 'DD');
select ticker, enabled, manifest_hash from public.sec_ticker_metric_authz order by ticker;
