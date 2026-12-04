# SEC fact versioning — migration readiness

Recommendation: **NO-GO**.

Do not apply `supabase/migrations/20261203180000_sec_fact_versions.sql` to the hosted project. Do not change `scripts/ingest-sec.ts`. Do not point scoring or the site at the new tables.

## Why the hosted file is not ready

The hosted project already has empty `sec_fact_observations`, `sec_fact_decisions`, and `sec_fact_selections` tables. It has no `sec_fact_conflicts` table. The observation table has `frame` and does not have `fingerprint` or `dimensions`. The decision table does not have `previous_decision_id`. A read-only request for each of those columns returned HTTP 400. A one-row read of each existing table returned an empty array.

The migration creates tables with `CREATE TABLE IF NOT EXISTS`. On this hosted database that statement would leave the old columns in place and would still replace functions, triggers, grants, and row-level security. That is not an upgrade to the benchmarked schema.

The file now starts with a guard that raises if those columns are missing. The guard passed on the disposable PostgreSQL 17.6 database, which already had the full four-table shape. The guard was not executed on the host. Applying the revised file to the host would abort on the guard, which is the safe failure, and it would still leave the old empty tables behind. Cleaning up or altering those tables needs a separate, explicit decision. This validation did not alter them.

## What the proposal keeps unchanged

The SQL does not alter, update, or delete `sec_statement_facts`. It does not grant `UPDATE` or `DELETE`. It revokes all privileges on the four new tables from `anon` and `authenticated`, and it grants `SELECT` and `INSERT` to `service_role`. It enables row-level security and creates no policy. Existing policies on `sec_statement_facts` are outside the file.

Local role checks matched that text. The service role inserted a row and could not delete it (`42501`). The `anon` role could not read or write (`42501`). After a local `GRANT SELECT` that the migration does not contain, `anon` still received zero rows.

Ingestion, scoring, the debt specification, and the published site were not switched. The regression suite passed 182 tests. Headline sample 66, negative-equity Financial Health 40, 89 approved debt mappings, and the PayPal, Progressive, and Travelers rejections remain in place. `sec-debt-mapping-1` stays inactive.

## Rollback without destroying observations

The tables are empty on the host today, so there is no hosted observation to preserve. After a real load, stopping the feature means stopping reads and writes to the four tables and leaving the rows where they are. `sec_statement_facts` remains the table ingestion uses.

Dropping the four tables removes whatever observations they hold. That drop is only a rollback of an unused proposal. It is not the way to retire the feature after data has been stored, and it does not delete rows from `sec_statement_facts`.

## Backfill, when a later authorization exists

The backfill has to be resumable and must not delete observations already stored.

1. Read the company-facts cache in CIK and file order.
2. Insert observations in commits of 2,000 to 10,000 rows.
3. Use `ON CONFLICT (source_id) DO NOTHING` for the same fingerprint.
4. On `23505` with a different fingerprint, append `sec_fact_conflicts` and leave the stored observation.
5. Record the last committed file offset after each commit.
6. On restart, replay from that offset. A replay of a committed batch inserts nothing new.
7. Insert decisions only for observations that passed validation. A null value or missing accession becomes `invalid` or `missing-provenance` and is not selected.
8. Build selections after the accepted decisions for that batch, inside the same committed unit or the next one. The trigger rejects a selection that would move the pointer backward.
9. Watch transaction age, WAL growth, autovacuum, unique-violation count, and selection inserts that add zero rows.

Measured local facts for planning:

- 13,024,252 observations occupied 5,156,727,955 database bytes, with decisions present for only 218,905 observations.
- Recreating the lookup index took 295 seconds.
- The first million rows inserted at about 7,130 rows/second in one transaction.
- One 8,024,252-row transaction fell to 847 rows/second.
- A 100,000-row run of 10,000-row commits, while autovacuum was active, inserted at 278 rows/second.

Those rates are local PostgreSQL 17.6 with 128 MB of shared buffers. They are not a Supabase duration. The SQLite estimate of one to three hours does not transfer.

## Authorization still required

A later yes has to name the hosted upgrade separately from this proposal, because the hosted tables are already there and do not match the file. It also has to authorize the backfill window. This report does not authorize either step.
