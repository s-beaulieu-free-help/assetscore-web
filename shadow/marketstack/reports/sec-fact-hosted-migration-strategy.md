# SEC fact tables — migration strategy

Recommended strategy: **rename the empty legacy tables aside, then create the V4 tables under the original names.**

The three hosted tables have exactly zero rows. Their visible columns match the first proposal and do not match V4. No application code reads them. The recommendation assumes the catalog checks in the migration also match that first proposal. If they do not, the migration raises and leaves the database unchanged.

## A. Upgrade the empty tables in place

Add `fingerprint`, `dimensions`, and `previous_decision_id`, create `sec_fact_conflicts`, and replace triggers.

The first proposal also created a unique selection index and a `BEFORE INSERT OR UPDATE` trigger, and it granted `UPDATE` on selections. Those objects contradict append-only history. An in-place upgrade has to drop them by name. If the hosted names differ, the upgrade would either miss them or change an unexpected object. Adding columns also leaves the old lookup index, which does not include `filed`.

Data-loss risk is low while the tables are empty. Rollback is a set of column and index drops, which is easy to get wrong once any row exists. This strategy is weaker than a rename because the old and new definitions occupy the same names during the change.

## B. Rename, then create the V4 names

This is the prepared migration.

1. Compare columns, indexes, constraints, triggers, policies, grants, views, and outside foreign keys with the recognized legacy shape.
2. Raise if any legacy table has a row, or if any object is unexpected.
3. Rename constraints, indexes, sequences, and the three tables to `*_legacy_v2`.
4. Revoke access to the renamed tables.
5. Create the four V4 tables, indexes, triggers, and grants under the original names.
6. Assert the V4 shape before the statement commits.

The whole check and rename is one `DO` block. A raise rolls the renames back.

Data-loss risk for the current empty tables is limited to an operator later dropping the renamed copies. The migration itself does not delete rows. If a row appears before the authorized run, the file raises and does nothing. Downtime is an exclusive lock on three unused tables. Existing application code does not reference them, so the rename does not change scoring or ingestion.

Rollback while the new tables are empty is to drop those four tables and rename the `*_legacy_v2` objects back. After any observation is stored, both copies stay. Dropping either copy would destroy stored observations. That limitation is stated in the migration file.

If the hosted indexes or grants are not the recognized set, this strategy does not adapt. It aborts. That is intentional.

## C. Create under temporary names, then swap

Build `sec_fact_*_v4`, validate, then rename the old tables out and the new tables in. The validation and the swap are the same catalog work as strategy B, with two extra renames. The hosted tables are empty and unused, so a temporary side-by-side copy does not add a safety check beyond the assertions already at the end of the `DO` block.

## V4 shape that the file preserves

Observation identity remains the `source_id` primary key. `fingerprint` is required and is not part of that key. A second insert of the same identity conflicts. Decisions and selections are append-only. A selection insert takes the advisory lock, accepts only an accepted observation with a value, accession, and filing date, and refuses an older filing than the current pointer. Historical rows keep their own selection scope and cutoff. `anon` receives no privileges. `service_role` receives `SELECT` and `INSERT` only.
