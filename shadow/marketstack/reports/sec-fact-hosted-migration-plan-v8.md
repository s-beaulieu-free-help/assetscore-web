# Hosted migration plan

Do not run this plan. The catalog on Supabase was not readable, so the file cannot be specialized beyond an exact allowlist that aborts on anything else.

The hosted-specific migration is the existing unapplied file `supabase/migrations/20261203175900_sec_fact_hosted_reconcile.sql`. A second migration was not added. Two files that both rewrite the same tables would be a second apply, and there is no catalog reading that would justify different DDL.

`20261203180000_sec_fact_versions.sql` stays behind it. On a database the reconciliation has already upgraded, its guard sees `fingerprint` and does not recreate the tables.

## What the file does

It runs as one transaction.

It aborts when `sec_statement_facts` is missing, when any versioning table contains a row, when the column signature is neither the empty legacy shape nor the finished V4 shape, when a view or an outside foreign key depends on the legacy tables, when a policy exists, or when the index, constraint, trigger, or grant list differs from the first proposal. An unexpected `UPDATE` grant, a unique selection index, or an extra index is a refusal, not a repair.

On the empty legacy path it renames the tables, indexes, constraints, and sequences to `*_legacy_v2`, revokes their grants, and creates `sec_fact_observations`, `sec_fact_decisions`, `sec_fact_selections`, and `sec_fact_conflicts`. Identity stays the filing hash. The fingerprint stays the hash of that identity and the value. Decisions and selections are append-only. A historical selection cannot use a filing after its cutoff. `service_role` receives `SELECT` and `INSERT` only. `anon` and `authenticated` receive nothing. RLS is enabled and no policy is created. `DELETE` is not granted. Post-checks require the lookup index to include `filed` and the selection trigger to be `BEFORE INSERT`.

If the tables are already V4, the file checks those conditions and changes nothing.

## What is still blocked

Indexes, triggers, checks, policies, ownership, and grants on the host are UNKNOWN. The file will refuse a surprise. That refusal has not been seen on the host, so readiness does not follow from a disposable pass.

Linux aarch64 PostgreSQL 17.12 was not available. Docker and an ARM64 emulator are not installed. The disposable proof is Windows x64 PostgreSQL 17.12.
