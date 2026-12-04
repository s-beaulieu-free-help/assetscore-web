# Hosted schema

The three versioning tables are empty. `sec_fact_conflicts` is not in the exposed schema. Nothing was altered.

The operator confirmed the database is PostgreSQL 17.12 on aarch64, compiled by GCC 15.2. `select version()` still cannot be run with these credentials. The OpenAPI document says `info.version` is `14.18`. That field is not the database version. It was not used as one.

| Table | Rows | Exposed columns that differ from the V4 target |
| --- | ---: | --- |
| `sec_fact_observations` | 0 | No `fingerprint`. No `dimensions`. Primary key `source_id`. `ingested_at` defaults to `now()`. |
| `sec_fact_decisions` | 0 | Has `previous_status`. Does not have `previous_decision_id`. Primary key `id`. Foreign key to `sec_fact_observations.source_id`. `decided_at` defaults to `now()`. |
| `sec_fact_selections` | 0 | Column list matches the V4 list. Primary key `id`. Foreign key to `sec_fact_observations.source_id`. `selected_at` defaults to `now()`. |
| `sec_fact_conflicts` | absent | The API returned `PGRST205`. |
| `sec_statement_facts` | 218,905 | Separate table. Primary key `ticker, concept, period_end, method`. |

Nullable columns are those missing from the OpenAPI `required` list. Required observation columns are `source_id`, `cik`, `taxonomy`, `concept`, `period_end`, and `ingested_at`. Value, unit, dates other than `period_end`, accession, form, frame, and ticker are nullable in that document.

## Not visible

The API does not expose indexes other than the primary-key note, check constraints, triggers, RLS enabled or forced state, policies, grants other than the requests below, or ownership. `pg_indexes` and `cron.job` are not in the exposed schema. Their absence from that schema does not prove they are absent from the database.

A unique selection index, or an `UPDATE` grant on selections, would block append-only history if either is present. Both belong to the first proposal. Neither can be seen from here.

## Reads that were made

The service role can `SELECT` the three empty tables and `sec_statement_facts`. The anonymous role receives HTTP 401 with SQLSTATE `42501`, permission denied for the table, on all four. That is a missing `SELECT` grant. It is not a row-level policy result. `OPTIONS` advertises `POST` for both roles, and that advertisement is not a grant.

No insert, update, or delete was sent.
