# Hosted dependencies

The application and the GitHub workflows do not mention `sec_fact_observations`, `sec_fact_decisions`, `sec_fact_selections`, or `sec_fact_conflicts`. Replacing the empty versioning tables does not change a scored page, an ingestion job, or `sec_statement_facts` by any reference found in this repository.

The dependencies that are visible:

- `sec_fact_decisions.source_id` and `sec_fact_selections.source_id` reference `sec_fact_observations.source_id`.
- Those three tables are empty, so the foreign keys do not protect any stored observation.
- `sec_statement_facts` has 218,905 rows and its own primary key. The versioning proposal does not alter it. Ingestion still writes it.

The dependencies that are not visible, and therefore block a migration:

- Views that select from the three tables. None are in the exposed API. A view in an unexposed schema would not appear.
- Functions, triggers, and policies whose names are not published.
- `pg_cron` jobs. `cron.job` is not in the exposed schema, which does not prove there is no scheduler.
- Grants and ownership, beyond the anonymous `SELECT` denial and the service-role `SELECT` success.

The reconciliation SQL already aborts when a view or an outside foreign key depends on the legacy tables, when a row is present, or when the index and trigger names differ from the first proposal. That abort has not been run, because running it would change the database if the catalog matched. Until those catalog rows are read, the dependency set is incomplete.
