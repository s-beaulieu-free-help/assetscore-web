# Scope B revised-v2 restore verifier v3

**Status:** Verification correction only. Not authorized for installation, rollback, production SQL, or deployment.

Historical restore verifiers remain unchanged:

- `sql/scope_b_restore_verify_v2.sql`
- `production/scope_b_production_restore_verify_v2.sql`
- `evidence/local-pg17-revised-v2.json`

## Correction

Restore verifier v2 could report holding `ENABLE ALWAYS` success when a required holding trigger was missing, did not return one `passed` boolean, and did not pin holding-guard function bodies. The candidate restore verifier also omitted the ledger identity written by the revised-v2 installer.

Restore verifier v3:

- checks each required holding and portfolio-parent trigger individually, including exact `pg_get_triggerdef` text and enablement
- pins `legacy_delete_guard`, `legacy_share_preserve`, `holding_gate`, `legacy_unresolved`, and `portfolio_parent_guard`
- requires the ledger identity written by the matching revised-v2 installer
- requires ordinary foreign-key triggers
- fails when any holding or portfolio is orphaned
- returns one explicit `passed` boolean

Candidate ledger identity: `scope_b_deletion_only_v2`  
Production ledger identity: `scope_b_production_deletion_v2`

## Remaining limitations

- Replica-mode `auth.users` deletion can skip cascades and is not blocked by the portfolio-parent guard.
- `supabase_admin` can disable or replace customer-owned guards.
- Platform maintenance that disables, drops, or fails to restore `ENABLE ALWAYS` customer guards remains unprotected.

O1 acceptance and installation authorization are not requested.
