-- DRAFT ONLY. Do not apply.
-- Rollback for the Phase 11 additive evidence proposal.
-- Use only with separate authorization and after an evidence-retention review.
-- Do not drop these tables merely to disable the feature if evidence must be retained.

drop function if exists public.insert_sec_companyfacts_evidence(jsonb, jsonb);
drop function if exists public.insert_sec_filing_evidence(jsonb, jsonb);
drop table if exists public.sec_canonical_snapshot_integrity;
drop table if exists public.sec_canonical_derived_metrics;
drop table if exists public.sec_filing_evidence_observations;
drop table if exists public.sec_filing_evidence_documents;
drop table if exists public.sec_filing_evidence_raw_documents;
drop table if exists public.sec_companyfacts_observations;
drop table if exists public.sec_companyfacts_raw;
drop function if exists public.reject_sec_canonical_evidence_change();
