# Hosted migration plan

This plan is not an execution. The migration files stay unapplied.

The hosted tables are the empty first proposal: observations without `fingerprint` or `dimensions`, decisions without `previous_decision_id`, selections with the V4 column list, and no `sec_fact_conflicts`. `sec_statement_facts` has 218,905 rows and is out of scope. PostgreSQL 17.12 is the operator-confirmed version. The OpenAPI `14.18` string is not `select version()`.

## Steps the SQL already contains

`supabase/migrations/20261203175900_sec_fact_hosted_reconcile.sql` is one transaction. It aborts when:

- `sec_statement_facts` is missing.
- Any versioning table has a row.
- The column signatures are neither the empty legacy shape nor the finished V4 shape.
- An outside foreign key or a view depends on the legacy tables.
- A policy exists.
- The index, constraint, or trigger names differ from the first proposal.
- A grant to `anon`, `authenticated`, or `PUBLIC` is present, or `service_role` has `UPDATE`, `DELETE`, or `TRUNCATE`.

On the legacy path it renames the empty tables, indexes, and constraints to `*_legacy_v2`, revokes their grants, and creates the four V4 tables. It does not use `CREATE TABLE IF NOT EXISTS`. It grants `SELECT` and `INSERT` to `service_role` only, enables RLS, and adds no policy. Post-checks require the lookup index to include `filed`, the selection triggers to be append-only, and `keep_accepted` to be `BEFORE INSERT`.

If the tables are already the V4 shape, the file changes nothing and checks those same conditions. A later run of `20261203180000_sec_fact_versions.sql` then sees `fingerprint` and does not recreate the tables.

## What the plan preserves

- Observation identity remains the hash of the filing fields, not the value. The fingerprint is the hash of that identity and the value. A second value for the same identity is a conflict.
- Decisions and selections are append-only. A historical selection cannot use a filing after its cutoff. An amendment is a new row.
- Rejected, pending, null, and missing-provenance rows are not selectable.
- `sec_statement_facts` is not altered. Ingestion continues to write it.
- Anonymous `SELECT` stays denied. `DELETE` is not granted.

## Blockers

The plan cannot be authorized yet.

- Indexes, check constraints, triggers, policies, ownership, and every grant except anonymous `SELECT` and service-role `SELECT` are unread. The unique selection index and an `UPDATE` grant are the two legacy objects most likely to be present and most able to break append-only history. The SQL aborts if they are present. That abort has not been observed on the host.
- Views, functions, and scheduled jobs outside the exposed schema are unread.
- The disposable proof is Windows x64 PostgreSQL. The host is aarch64 Linux, GCC 15.2. The SQL behavior can match. The binary and the operating system do not.
- No external archive has been verified, so a backfill of scoring rows would have nowhere durable to put the other 11.9 million facts.

Rollback while the new tables are empty is to drop them and rename the `*_legacy_v2` tables back. After any observation is stored, both copies stay. Dropping either one destroys observations.
