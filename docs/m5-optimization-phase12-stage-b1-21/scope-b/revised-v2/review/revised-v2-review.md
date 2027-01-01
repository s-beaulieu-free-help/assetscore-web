# Scope B revised-v2 review candidate

**Status:** Prepared for review. Not authorized for installation, rollback, production SQL, or deployment.

**Decision implemented:** Retain Scope B. Add an `ENABLE ALWAYS` portfolio-parent deletion and truncation guard. Do not install the frozen artifacts.

Frozen candidate, manifest, Stage 5 evidence, installer, verifier v2, and rollback remain unchanged.

## What changed

Revised-v2 keeps the existing holding `ENABLE ALWAYS` guards, K1 replica-mode rejection, and protected deletion RPCs. It adds:

- `portfolio_guard.portfolio_parent_guard()` as `SECURITY DEFINER` with `search_path = ''`
- `zz_portfolios_parent_delete` `BEFORE DELETE` `ENABLE ALWAYS`
- `zz_portfolios_parent_truncate` `BEFORE TRUNCATE` `ENABLE ALWAYS`

The parent guard:

- refuses replica-mode portfolio deletion and truncation
- refuses origin-mode portfolio deletion while unresolved holdings exist
- refuses every portfolio truncation
- locks the portfolio's holdings before the unresolved check

Origin-mode application deletion remains possible:

- the deployed app still deletes portfolios with `DELETE FROM portfolios`
- resolved portfolios delete and cascade holdings
- `delete_portfolios` and `delete_own_account` still work in origin mode when holdings are resolved
- unresolved holdings continue to raise `LSD01` with the existing application message

## Interactions

**Cascades.** In origin mode, portfolio deletion still cascades to holdings. The holding `ENABLE ALWAYS` delete guard then runs. In replica mode, foreign-key cascades still skip. The parent `ALWAYS` guard now refuses the portfolio delete itself, so holdings are not orphaned by `DELETE FROM portfolios`.

**Locking.** Portfolio `DELETE` already locks the parent row. The parent guard then locks that portfolio's holdings `FOR UPDATE`. A concurrent holding write waits or is waited on. After the wait, the unresolved check sees the committed holding state.

**Rollback.** Revised rollback drops the parent triggers before dropping `portfolio_guard`. It remains prohibited while unresolved holdings exist. Freeze columns remain.

**Restore.** `ENABLE ALWAYS` must survive restore. After any restore or replica-mode maintenance, run verifier v3 and the restore verifier, then count orphaned holdings and portfolios. Replica restore that issues `DELETE` or `TRUNCATE` against `public.portfolios` will be refused while the guards remain enabled.

## What remains unprotected

- Replica-mode `auth.users` deletion. Cascades skip, so the portfolio-parent guard never fires. Portfolios and holdings can remain after the user row is gone.
- `supabase_admin` superuser bypass, including disabling or replacing customer-owned guards and changing foreign-key trigger modes.
- `postgres` can disable or replace the guards it owns.
- Platform maintenance that disables, drops, or fails to restore `ENABLE ALWAYS` customer guards.
- Direct privileged replica-mode writes other than portfolio parent deletion and the already protected holding-row events.

Foreign-key trigger modes are unchanged. No Supabase-managed role was modified.

## Local validation

Throwaway PostgreSQL 17.12 cluster, synthetic data, 20/20 checks passed. Evidence: `evidence/local-pg17-revised-v2.json`.

Covered: origin-mode valid deletion, replica-mode portfolio deletion rejection, unresolved holding protection, truncation rejection, concurrent deletion/write safety, restore verification, residual replica `auth.users` deletion, and rollback cleanup.

This is local evidence only. It is not production installation evidence.

## Proposed release and install sequence

1. Owner review of this revised-v2 candidate. Do not install frozen v1 artifacts.
2. Separate authorization is still required before any production install.
3. Confirm the compatible application remains deployed.
4. Operator hostname preflight for `egmjrygfanjnsfldzmsy`.
5. Read-only production catalog confirmation of current baseline assumptions.
6. Install `scope_b_production_install_v2.sql` only after that authorization.
7. Run `scope_b_production_verify_v3.sql` and `scope_b_production_restore_verify_v2.sql`.
8. Confirm origin-mode application portfolio deletion still works for resolved holdings.
9. Rollback only with separate authorization, using `scope_b_production_rollback_v2.sql`.

O1 acceptance and installation authorization are not requested.
