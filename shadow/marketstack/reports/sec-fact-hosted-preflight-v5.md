# SEC fact versioning V5 — hosted preflight

Recommendation: **NO-GO** for applying the migration.

The migration file is prepared and the offline tests passed. It has not been applied to the hosted project, and it was not run on a disposable Supabase project.

| Milestone | State |
| --- | --- |
| Migration prepared | Yes. `supabase/migrations/20261203175900_sec_fact_hosted_reconcile.sql` |
| Migration tested offline | Yes, on disposable PostgreSQL 17.6 |
| Migration tested on disposable Supabase | No |
| Migration applied to production | No |

## Hosted facts verified by read-only API calls

Exact row counts use `Prefer: count=exact`. Each of the three tables returned `*/0`.

| Object | Rows | API result |
| --- | ---: | --- |
| `sec_fact_observations` | 0 | Present. Primary key `source_id`. |
| `sec_fact_decisions` | 0 | Present. Primary key `id`. Foreign key to `sec_fact_observations.source_id`. |
| `sec_fact_selections` | 0 | Present. Primary key `id`. Foreign key to `sec_fact_observations.source_id`. |
| `sec_fact_conflicts` | absent | HTTP 404 |

The observation columns visible to the API are `source_id`, `cik`, `ticker`, `taxonomy`, `concept`, `value`, `unit`, `period_start`, `period_end`, `filed`, `accession`, `form`, `fiscal_year`, `fiscal_period`, `frame`, and `ingested_at`. `fingerprint` and `dimensions` are absent. Decisions have `previous_status` and do not have `previous_decision_id`. Selection columns match the V4 column list. `ingested_at`, `decided_at`, and `selected_at` default to `now()`.

That column list is the same as the first, three-table proposal. The API does not expose indexes, triggers, check constraints, policies, grants, or ownership. Those items are **UNKNOWN** on the host. The reconciliation file treats the first proposal's indexes, triggers, and service-role grants as the only acceptable legacy catalog, and it raises if the live catalog differs.

The published OpenAPI document says `info.version` is `14.18`. That is the only version string the API returned. `select version()` was not run, because the available credentials have no SQL channel. The hosted major version is therefore **UNKNOWN**. Extensions, statement timeout, and `pg_cron` are **UNKNOWN**.

The disk quota is now reported as 8 GB, with 1.04 GB used before the resize. The API cannot read disk bytes, so that usage figure was not remeasured here. Resizing the disk does not change the stored data. A full copy of the 13,024,252-observation benchmark does not fit inside 8 GB with a 30% reserve. The storage comparison is in `sec-fact-storage-architecture-v5.md`.

An anonymous request for `sec_statement_facts` returned HTTP 401 with `UNAUTHORIZED_INVALID_API_KEY_TYPE`. That is a rejected key type, not a row-level policy result. The service role can read the empty fact-version tables.

## Why this is not a GO

The columns and the zero row counts are known. The indexes, triggers, grants, policies, and database version are not. A unique selection index or an `UPDATE` grant from the first proposal would block append-only history if it is present, and the API cannot show whether it is present. The new migration refuses that unknown catalog instead of guessing. Until that catalog has been read, the hosted starting state is not fully known.

Local PostgreSQL does not prove hosted timeouts or role behavior. The 8 GB quota still does not make the migration safe to run: the hosted indexes, triggers, and grants remain unread, and the full observation load leaves too little free space.

## What was not changed

Ingestion still upserts `sec_statement_facts`. Scoring, the published data source, and `sec-debt-mapping-1` were not changed. The headline sample remains 66, negative-equity Financial Health remains 40, and the frozen specification remains inactive with 89 approved mappings. PayPal, Progressive, and Travelers remain rejected.

The earlier file `20261203180000_sec_fact_versions.sql` still aborts when `fingerprint` is missing. The new file is ordered first so a later directory run can reconcile the legacy tables before that guard. Neither file was executed on the host.
