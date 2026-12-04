# SEC fact versioning, version 3

The migration has not been applied. Ingestion still writes `sec_statement_facts`. Production scoring is unchanged.

Recommendation: the schema is sound enough to keep as the proposal, and it is not authorized to apply. Local SQLite handled 13,024,252 observations. Supabase Postgres was not measured.

## Identity and fingerprint

Observation identity is the SHA-256 of CIK, namespace, concept, accession, filing date, form, fiscal year, fiscal period, period start, period end, unit, frame, and dimensions. Ticker is stored and is not part of the identity. Value is not part of the identity.

Example for one revenue fact:

`0000320193|us-gaap|Revenues|0000320193-26-000001|2026-02-01|10-K|2025|FY|2025-01-01|2025-12-31|USD||`

The fingerprint is the SHA-256 of that identity plus the reported value. The same identity with a different value is a conflict. The stored row stays unchanged and the conflict is appended. A second copy of the same identity and fingerprint is a duplicate and adds nothing.

An amendment or a restatement is a new observation because the accession, form, or filing date differs. A different unit, duration, frame, or dimension string is also a new observation. Company Facts does not carry segment context, so dimensions stay empty until a source that has them is loaded.

## What changed in the proposal

`supabase/migrations/20261203180000_sec_fact_versions.sql` is still marked not applied. The revision:

- Adds `fingerprint`, `frame`, and `dimensions`.
- Rejects a `metric:` concept, so the 40 calculated net-margin rows cannot be inserted.
- Adds append-only `sec_fact_conflicts`.
- Makes selections append-only and removes the update grant.
- Keeps earlier selection rows when a later filing becomes the current pointer.
- Takes a transaction lock on the company, concept, and period while inserting a selection.

The old table is not altered. No delete grant was added.

## Benchmark

Engine: Python 3.11 `sqlite3`, WAL, synchronous NORMAL, on this machine. This is not Supabase and not Postgres. Logical payload size is estimated at 180 bytes a row. Database bytes, index bytes, elapsed time, and query times were measured.

Batch size on 218,905 rows, including identity hashing:

- 400 rows: 20,952 rows/second.
- 2,000 rows: 27,431 rows/second.
- 10,000 rows: 29,609 rows/second.

| Scale | Insert rows/second | Duplicate probe rows/second | Database bytes | Lookup index bytes |
| --- | ---: | ---: | ---: | ---: |
| 218,905 | 32,081 | 60,688 | 121,835,520 | 13,012,992 |
| 1,000,000 | 23,108 | 49,101 | 556,556,288 | 59,437,056 |
| 5,000,000 | 21,438 | 43,877 | 1,940,361,216 | 297,148,416 |
| 13,024,252 | 15,417 | 41,559 | 5,050,363,904 | 785,235,968 |

The duplicate probe reinserted 100,000 existing identities with `insert or ignore`. It did not rewrite stored values.

Indexed current-selection and historical as-of lookups stayed at about 0.03 milliseconds median and under 0.08 milliseconds at the 95th percentile, including at 13,024,252 rows. Samples were 22 at the smallest scale and 200 at the two largest.

Decision-history lookups were measured against every row at 218,905 and 1,000,000. At 5 million and 13 million, only 200,000 decision rows were loaded, so those two decision timings are not a 13-million-decision result.

The lookup index on CIK, namespace, concept, period end, and filing date is the useful one. A ticker index is not useful because selection is by CIK. Partitioning is not justified by these local lookup times. Postgres under concurrent hosted load was not measured.

## Historical selection

`selectHistorical` uses the filing date, not the latest pointer. A cutoff before an amendment returns the original observation. The selection table appends a new pointer and keeps the earlier one. An older filing that arrives later does not become the latest pointer.

## The 40 missing rows

All 40 remain calculated `metric:net_margin` rows with null values. The store refuses a `metric:` concept. No accession was copied from a nearby net-income fact. Recovered rows remain 0.

## Coexistence and backfill

Do not dual-write. Keep reading production data from the current source. Keep the old ingestion on `sec_statement_facts` until a later authorization. The new tables, once created, are filled by a separate backfill that only inserts.

The old key, ticker plus concept plus period end plus method, collapses an amendment into the original row. Those rows cannot be assumed to be one SEC observation. Reconciliation has to match CIK, concept, period, unit, and accession from cached Company Facts. A collapsed row with no accession stays out of the observation table.

A failed batch does not publish its partial rows. An empty SEC response does not clear stored observations. A company checkpoint still does not mean every metric exists.

Measured local insert time for 13,024,252 observations was 845 seconds. That includes hashing and excludes a decision row for every observation, network transfer, and Postgres. A hosted backfill from the cache is an estimate of roughly one to three hours if batches of 10,000 stay near one or two seconds each. That estimate is not a measurement.

## Rollback

Stop the new backfill. Leave `sec_statement_facts` in place. Dropping the four new tables removes only the proposed copy. It does not delete the 218,905 existing rows. There is no broad delete grant.

## Go / no-go

No-go for applying the migration or switching ingestion.

The identity, conflict, and append-only selection rules are ready to review. The local scale test did not show a lookup problem at 13 million rows. Applying it still needs an explicit authorization, a hosted storage check for at least 5 GB plus decisions, and a backfill that stays off the production read path.
