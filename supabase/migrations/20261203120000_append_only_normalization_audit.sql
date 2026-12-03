-- Append-only fields for a normalization audit.
-- Existing decision rows stay in place. A later run writes a new version instead of deleting them.
-- This migration does not grant delete and does not remove any price or fact rows.

alter table public.normalization_decisions
  add column if not exists raw_bar_date date,
  add column if not exists validation_result text;

comment on column public.normalization_decisions.published_date is 'Corporate-action record date supplied by the provider.';
comment on column public.normalization_decisions.raw_bar_date is 'Price bar used as evidence for the decision.';
comment on column public.normalization_decisions.validation_result is 'accepted or rejected. This is not a score input.';
