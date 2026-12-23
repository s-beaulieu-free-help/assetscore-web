-- X5.35: enable only the CPT metric authorization for one restricted insert run.
update public.sec_ticker_metric_authz set enabled = (ticker = 'CPT') where enabled is distinct from (ticker = 'CPT');
select ticker, enabled, manifest_hash from public.sec_ticker_metric_authz order by ticker;
