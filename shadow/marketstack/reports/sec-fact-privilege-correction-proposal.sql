-- PROPOSAL ONLY. NOT APPLIED. NOT AUTHORIZED.
-- This file is not in supabase/migrations. Do not run it.
-- The first statement aborts so a full-script run cannot change grants.
-- It does not change sec_statement_facts. Ingestion still needs UPDATE on that table.

do $$
begin
  raise exception 'sec fact privilege correction is a proposal and has not been authorized';
end
$$;

-- The statements below are the proposal. They are not reached while the abort above remains.
-- Run them only after section 1 of sec-fact-privilege-trace.sql names the grantor,
-- and section 8 shows privilege_source = direct grant with inherited_from null
-- for every TRUNCATE and for UPDATE on sec_fact_selections.
-- If inherited_from is not null, revoking the direct grant leaves the inherited privilege in place.

-- revoke update, delete, truncate, references, trigger
--   on public.sec_fact_observations, public.sec_fact_decisions, public.sec_fact_selections
--   from service_role;
-- revoke all
--   on public.sec_fact_observations, public.sec_fact_decisions, public.sec_fact_selections
--   from anon, authenticated, public;
-- grant select, insert
--   on public.sec_fact_observations, public.sec_fact_decisions, public.sec_fact_selections
--   to service_role;

-- sec_statement_facts is not part of this proposal.
-- The ingestion upsert needs SELECT, INSERT, and UPDATE for service_role.
-- TRUNCATE on that table is not used by scripts/ingest-sec.ts.
-- Do not revoke it until its grantor is known and no scheduled job depends on it.
-- Do not test the upsert from the SQL editor as postgres. The table owner bypasses the missing UPDATE.
-- A later approved test would be:
-- begin;
-- set local role service_role;
-- insert into public.sec_statement_facts (...)
-- values (...)
-- on conflict (ticker, concept, period_end, method)
-- do update set retrieved_at = excluded.retrieved_at;
-- rollback;
