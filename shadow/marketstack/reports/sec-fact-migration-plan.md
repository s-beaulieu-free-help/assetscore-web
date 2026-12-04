# SEC fact migration plan

The migration file remains unapplied. This plan does not authorize running it.

## Schema

Create, in one migration:

- `sec_fact_observations`, immutable, keyed by the source identity.
- `sec_fact_conflicts`, append-only.
- `sec_fact_decisions`, append-only, with a pointer to the previous decision.
- `sec_fact_selections`, append-only. The latest row is the current pointer. Earlier rows stay.

`sec_statement_facts` is not changed. Production reads stay on the current source. The old ingestion script keeps writing the old table until a separate authorization.

Service role receives select and insert on the new tables. It does not receive update or delete. Anonymous and authenticated roles receive nothing. Row-level security stays enabled.

## Backfill

1. Stop any new writer aimed at the new tables. The old writer can keep running because it does not touch the new tables.
2. Read the cached Company Facts files. Do not start a fresh SEC crawl for the first load.
3. Skip every `metric:` row. The 40 null net-margin rows stay in the old table and are not copied.
4. Insert observations in batches of 10,000. That batch was the fastest of 400, 2,000, and 10,000 in the local test.
5. On a unique-identity conflict with a different fingerprint, insert a conflict row and leave the observation.
6. On the same fingerprint, do nothing.
7. Insert an accepted decision only when the accession, filing date, and value are present. Otherwise insert missing-provenance or invalid, and do not insert a selection.
8. Record a selection only after the decision commits in the same transaction.
9. Checkpoint by CIK and file offset. A checkpoint means that slice was stored, not that every metric for the company exists.
10. If a batch fails, roll it back and retry that batch. Do not delete earlier batches.
11. Compare counts with the old table only as a report. Do not update the old rows.

SEC requests, when a later incremental run is authorized, stay on the existing client: one request at a time, a pause between calls, and three retries for rate limits. An empty response does not delete observations.

## Measured time and an estimate

The local SQLite load of 13,024,252 observations took 845 seconds, about 15,417 rows a second. Hosted Postgres was not timed.

Estimate, not a measurement: a cached backfill to Supabase is on the order of one to three hours if each 10,000-row batch takes one to two seconds. Index build and one decision per row are extra. Plan for at least 6 GB of database growth before decisions. The measured SQLite file at that scale was 5.05 GB, including a 785 MB lookup index.

## Reconciliation

Match old rows to Company Facts by CIK, concept, period end, unit, and accession. Where the old row has an accession, store that filing as an observation. Where several filings share the old key, store each accession separately. Where the accession is missing, leave the row out of observations.

## Monitoring

Alert when conflict rows increase, when a batch rolls back, when the checkpoint stops advancing, and when a selection insert is rejected. Do not alert merely because a company lacks a metric.

## Rollback

Stop the backfill. Production reads never moved, so they need no redirect. Drop `sec_fact_conflicts`, `sec_fact_selections`, `sec_fact_decisions`, and `sec_fact_observations` only if the proposed copy must be removed. That drop does not delete `sec_statement_facts`.

## Cutover, later

A cutover is a separate decision. It requires the hosted load to finish, a count reconciliation, and an explicit switch of the shadow reader. It does not belong in this migration.
