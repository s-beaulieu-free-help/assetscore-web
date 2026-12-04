# SEC fact versioning V4 — PostgreSQL benchmark

Recommendation: **NO-GO**. The migration was not applied to the hosted project, and ingestion still writes `sec_statement_facts`.

The proposed schema works on a disposable PostgreSQL 17.6 database. Current-fact and historical-cutoff lookups stay under 1 ms at 13,024,252 observations. The hosted project already contains an older, empty copy of three of the four tables, and the current migration file would not upgrade that copy. A hosted load test was not run.

## Environment

| Item | Result |
| --- | --- |
| PostgreSQL | 17.6, x86_64-windows, compiled by msvc-19.44.35213, 64-bit |
| Encoding | UTF8 |
| Cluster | Disposable local database `sec_fact_bench` on `127.0.0.1:54329`, trust authentication |
| Memory settings | `shared_buffers` 128 MB, `work_mem` 4 MB, `maintenance_work_mem` 64 MB |
| Connections | `max_connections` 100 |
| Durability | `synchronous_commit` on |
| Statement timeout | Disabled locally (`0`). A one-millisecond local timeout cancelled `count(*)` with SQLSTATE `57014`. |
| Hosted major version | Unverified. PostgREST did not return it. |

Supabase was inspected with read-only REST requests. No hosted SQL was executed.

## Measured ingestion

Rates include SHA-256 calculation in Python and the primary key plus lookup index. The four batch sizes below are the size of each `executemany` call. Each 218,905-row run was still one commit.

| Scale | Operation | Rows | Seconds | Rows/second |
| --- | --- | ---: | ---: | ---: |
| 218,905 | chunk 400, one commit | 218,905 | 27.404 | 7,987.9 |
| 218,905 | chunk 2,000, one commit | 218,905 | 29.310 | 7,468.7 |
| 218,905 | chunk 10,000, one commit | 218,905 | 27.519 | 7,954.7 |
| 218,905 | chunk 25,000, one commit | 218,905 | 29.326 | 7,464.7 |
| 218,905 | tranche, one commit | 218,905 | 30.477 | 7,182.6 |
| 1,000,000 | tranche, one commit | 781,095 | 109.557 | 7,129.6 |
| 5,000,000 | tranche, one commit | 4,000,000 | 1,523.470 | 2,625.6 |
| 13,024,252 | tranche, one commit | 8,024,252 | 9,470.369 | 847.3 |
| 13,024,252 | duplicate `ON CONFLICT DO NOTHING` | 100,000 | 14.072 | 7,106.1 |
| 13,024,252 | conflicting insert, one commit per row | 1,000 | 0.680 | 1,470.1 |
| 218,905 | accepted decision insert | 218,905 | 22.738 | 9,627.4 |
| 13,024,252 | 10,000-row commits while autovacuum ran | 100,000 | 360.305 | 277.5 |
| 13,024,252 | observation, decision, and selection | 200 | 0.582 | 343.7 |

The first million rows stayed near 7,100 rows/second. A single 4,000,000-row transaction fell to 2,625.6 rows/second. A single 8,024,252-row transaction fell to 847.3 rows/second and took 2.63 hours. That last figure is a measured oversized transaction, and it is the wrong shape for a backfill.

After the load committed, autovacuum was active. One hundred thousand additional rows, committed every 10,000, inserted at 277.5 rows/second. That sample includes vacuum competition.

Duplicate ingestion of an existing identity did not add a row. All 1,000 conflicting payloads at each scale raised SQLSTATE `23505`, and the stored value stayed unchanged. The database does not write `sec_fact_conflicts` by itself. The application has to record the conflict after the unique violation.

Decision throughput was measured for 218,905 decisions. It was not measured for 13 million decisions. At 5 million and 13 million observations, decision-history timing is an index probe against keys that usually have no decision row.

## Measured storage

These sizes are PostgreSQL measurements. They are not the SQLite file size from V3.

| Scale | Observations table | Observation indexes | Observation total | Database |
| --- | ---: | ---: | ---: | ---: |
| 218,905 | 55,902,208 | 43,622,400 | 99,573,760 | 179,899,539 |
| 1,000,000 | 254,943,232 | 160,800,768 | 415,842,304 | 496,209,043 |
| 5,000,000 | 1,272,987,648 | 695,238,656 | 1,968,586,752 | 2,048,986,259 |
| 13,024,252 | 3,314,958,336 | 1,760,460,800 | 5,076,303,872 | 5,156,727,955 |

At 13,024,252 observations the database is 4.80 GiB. The observation relation is 4.73 GiB, about 390 bytes per observation including its indexes. Decisions exist only for the first 218,905 observations and occupy 72,040,448 bytes. Selection and conflict relations were empty during the scale measurement, apart from their empty indexes.

Dropping and recreating the lookup index after the 13,024,252-row load took 295.046 seconds.

An amendment is a new observation. One original and one amendment were stored together. Bulk growth from repeated filing versions and from 13 million decision rows was not measured. A linear extension of the 218,905-decision relation would be about 4.3 GB for 13 million decisions. That extension is an estimate.

## Measured queries

Fifty indexed lookups were timed from the client after `ANALYZE`. Server time is the `EXPLAIN ANALYZE` execution time of one example.

| Scale | Query | Median ms | p95 ms | p99 ms | Server example ms |
| --- | --- | ---: | ---: | ---: | ---: |
| 13,024,252 | latest observation by company, concept, and period | 0.2053 | 0.4321 | 0.6182 | 0.016 |
| 13,024,252 | observation filed on or before a cutoff | 0.1068 | 0.2013 | 0.2420 | 0.018 |
| 13,024,252 | count for one company, taxonomy, and concept | 0.5138 | 1.0649 | 3.7714 | 0.321 |
| 13,024,252 | decision index probe | 0.1768 | 0.3154 | 0.5006 | 0.012 |
| 218,905 | decision history where the decision exists | 0.1157 | 0.2036 | 1.6903 | 0.014 |

At 13,024,252 rows the latest-observation plan is a backward index scan on `sec_fact_observations_lookup` with four shared buffer hits. The company-concept count is an index-only scan, 629 rows in the example, 467 buffer hits. The timed lookup is the latest observation by `filed`. Eligibility is enforced when a row is inserted into `sec_fact_selections`, and that rule was tested separately.

## Schema checks on PostgreSQL

| Check | Result |
| --- | --- |
| Python SHA-256 and `pgcrypto` digest | Identical |
| Numeric `12345678901234567890.123456789` | Stored and read back unchanged |
| Second insert of the same identity | One row |
| Same identity, different value | `23505`; stored value unchanged |
| `metric:net_margin` | `23514` |
| Update or delete of an observation, decision, or selection | `P0001` |
| Null value, missing accession, or pending decision | Selection insert adds zero rows |
| Accepted observation | One selection row |
| Service role insert | Allowed |
| Service role delete | `42501` |
| `anon` read or write | `42501` |
| `anon` select after an extra local grant that the migration does not contain | Zero rows, because row level security is on and no policy exists |

`dimensions` is text. Null accession and null value are allowed on the observation and are rejected by the selection trigger. Identity treats a missing accession as an empty string in the application hash. The database unique key is the resulting `source_id`.

## Historical reconstruction

For CIK `0000000007`, concept `Revenues`, period end `2025-12-31`:

- A cutoff of `2026-03-01` returned the original 10-K filed `2026-02-01`.
- A cutoff of `2026-05-01` returned the 10-K/A filed `2026-04-01`.
- The historical selection row still points at the original after the current selection points at the amendment.
- A later rejected observation inserted zero selection rows.

The append-only selection table is enough at this scale. The indexed observation lookup does not need another history table or a cache.

## Hosted Supabase, read-only

| Request | HTTP status |
| --- | ---: |
| Anonymous read of `sec_statement_facts` | 401 |
| Service-role read of `sec_statement_facts` | 200 |
| `sec_fact_observations` | 200, empty |
| `sec_fact_decisions` | 200, empty |
| `sec_fact_selections` | 200, empty |
| `sec_fact_conflicts` | 404 |
| Columns `value`, `accession`, `filed`, `frame`, `ticker` | 200 |
| Columns `fingerprint`, `dimensions`, `previous_decision_id` | 400 |

The anonymous 401 does not identify a row-level policy. The hosted publishable key may be rejected before policy evaluation. Service-role access to the existing fact table remains available. No DELETE grant was tested on the host, and no hosted write was attempted.

`scripts/ingest-sec.ts` still upserts `sec_statement_facts` on `ticker, concept, period_end, method`.

## Estimates, kept separate from measurements

A 10,000-row batch plan for 13,024,252 observations is 1,303 commits. The last commit contains 4,252 rows.

If the measured first-million rate of 7,130 rows/second had continued, the insert would take about 1,827 seconds. It did not continue once the transaction became multi-million rows.

If the vacuum-contended sample of 277.5 rows/second applied to the whole load, the insert would take about 46,934 seconds. That sample covered 100,000 rows, with autovacuum running.

The SQLite timing of one to three hours is not a PostgreSQL or Supabase estimate. This local run's wall clock was 11,770 seconds, and 9,470 of those seconds were the single 8,024,252-row transaction.

## Tests

182 tests passed and none failed. The fixed headline sample remains 66. Negative-equity Financial Health remains 40. `sec-debt-mapping-1` remains inactive, with 89 approved mappings, and PayPal, Progressive, and Travelers remain rejected. The readiness counts remain 518 companies, 89 debt-eligible companies, and 437 verified annual growth results.

Database constraints, roles, concurrency, numeric precision, and rollback were executed on the disposable PostgreSQL cluster. The Node tests cover identity, fingerprint, amendments, decisions, and the migration text.

## Unverified on Supabase

- Hosted PostgreSQL major version.
- Hosted statement timeout, connection limit, and storage quota.
- A hosted bulk load.
- Hosted row-level security with a JWT that the API accepts as anonymous.
- Whether the hosted service role can delete the already-created empty tables. Local service-role delete was denied. No hosted delete was issued.
- Decision and selection storage at 13 million rows.
- Insert rate for 13 million rows when every commit is 10,000 rows and autovacuum is quiet.

## Revision

The migration file now aborts if `sec_fact_observations` exists without `fingerprint` or `dimensions`, or if `sec_fact_decisions` exists without `previous_decision_id`. That guard passed on the disposable database, where the full shape already existed. It was not sent to the hosted project. `CREATE TABLE IF NOT EXISTS` remains unable to add columns to the hosted tables, so the guard is there to stop that file from being used as an upgrade.
