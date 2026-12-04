# Hosted and application dependencies

## Application code

Production code does not read or write the four `sec_fact_*` tables.

| Location | Relation | Role |
| --- | --- | --- |
| `scripts/ingest-sec.ts` | `sec_statement_facts` | Reads one row to confirm the table, then upserts on `ticker, concept, period_end, method` |
| `src/` | none | No reference to either the versioned tables or `sec_statement_facts` |
| `.github/workflows/publish-portfolio-history.yml` | none | Weekday 22:30 UTC. No SEC fact table. |
| `.github/workflows/publish-financial-news.yml` | none | Every three hours. No SEC fact table. |
| `.github/workflows/publish-rankings.yml` | none | Daily 07:00 UTC. No SEC fact table. |

The validation scripts under `scripts/sec-fact-*.py` talk to disposable Postgres or, in the earlier read-only probes, to PostgREST. They are not the ingestion path. Scoring does not import the versioned tables.

Replacing the empty versioning tables does not change a page, a score, or the SEC ingest. `sec_statement_facts` stays the table ingest writes. It has 218,905 rows from the earlier count and must not be altered.

## Database objects

Views, materialized views, functions, triggers, foreign keys from other tables, and scheduled jobs inside the hosted database were not listed. That needs `pg_depend`, `pg_rewrite`, `pg_proc`, and `cron.job`. No session could read them. Their absence from the repository and from the exposed API is not a catalog proof.

The reconciliation file aborts if a view or an outside foreign key depends on the legacy tables, if any of those tables has a row, or if the index, constraint, trigger, or grant list differs from the first proposal. That abort has not been executed on the host.

If the hosted catalog matches that allowlist and the tables stay empty, the file renames them to `*_legacy_v2` and creates the four V4 tables. Scoring and ingest continue to use their current paths. If the catalog differs, the transaction raises and the empty legacy tables stay as they are.
