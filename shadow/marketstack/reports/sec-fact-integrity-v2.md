# SEC fact integrity, version 2

This is a proposal. The migration has not been applied. Production scoring still uses the current source. No stored SEC fact was updated or deleted.

## Existing architecture

`public.sec_statement_facts` identifies a row by ticker, concept, period end, and method. That key is not a historical SEC fact. Two filings can share a concept and a period end and still be different observations.

`scripts/ingest-sec.ts` reads cached company facts, keeps the latest annual or discrete-quarter fact for each concept and period, and upserts on that key. Calculated metrics are stored as `metric:` concepts. A metric with a null accepted value is stored as `unsupported`.

The `keep_newer_sec_fact` trigger blocks two replacements: a null value does not replace a valid value, and an older filing date does not replace a newer one. Any other update, including a newer rejected or unsupported row, replaces the stored row. The replaced value is not archived.

The table has no CIK, taxonomy, period start, fiscal period, or frame column. Company-facts extraction now retains `frame` on the in-memory fact. The database table still does not.

The company checkpoint at `shadow/sec/cache/ingest-sec.json` is a set of tickers. A ticker in that set means ingestion was attempted. It does not mean every metric is present. The 40 rows below were written for companies that are already checkpointed.

The shadow audit selects facts with `calculateMetrics` from company facts, using filings on or before 2026-12-02. That calculation was not changed. Production pages were not pointed at this store.

## Proposed architecture

Three new tables, in `supabase/migrations/20261203180000_sec_fact_versions.sql`:

- `sec_fact_observations` stores the raw observation. Updates and deletes raise an exception. Service role may select and insert only.
- `sec_fact_decisions` appends a validation decision. Updates and deletes raise an exception. A revision is a new row and keeps `previous_status`.
- `sec_fact_selections` stores the chosen pointer for a current or historical query. The trigger refuses a rejected, pending, missing-provenance, or invalid observation, a null value, a missing accession or filing date, a historical row filed after the cutoff, and an older filing that would replace a newer accepted selection.

`sec_statement_facts` is not altered. Existing rows stay where they are. No `DELETE` grant is added. Row-level security is enabled on the new tables, and anonymous and authenticated roles have no privileges.

The executable rules live in `shadow/sec/fact-integrity.ts`, version `sec-fact-selection-1`. Ingestion was not switched to the new tables.

## Source identity

The source identity is a SHA-256 of CIK, taxonomy, concept, unit, period start, period end, accession, form, filing date, frame, fiscal year, fiscal period, and value.

A new accession is a new observation. An amendment is a new observation. A restated value is a new observation. The same identity ingested again does not create a second row and does not change the stored value.

## Selection

`selectCurrent` and `selectHistorical` are separate. Historical selection requires a cutoff and ignores filings after that date.

An observation is eligible only when its latest decision is `accepted`, the value is finite, and both the accession and the filing date are present. Rejected, pending, superseded, missing-provenance, and invalid observations are stored and are not selected. A newer filing does not win when its decision is not accepted.

If the query does not name a unit and more than one unit matches, nothing is selected. If the query does not name a period start and more than one duration matches, nothing is selected. Among eligible rows, the latest filing date wins. An amendment is preferred only when the filing date is the same. The accession and then the source identity break the remaining ties.

## Provenance repair

All 40 rows with a null accession and a null filing date are `metric:net_margin` rows. Each value is null, the status is `unsupported`, and the limitation is that revenue or net income is missing for the period. They are calculated rows, not company-facts observations.

Company facts were searched for that exact concept and period. None of the 40 is a source fact. Nearby net-income facts exist for some of these periods, under a different concept. Those accessions were not copied. Recovered rows: 0. All 40 stay `missing-provenance` and are excluded from automatic selection. The detail is in `sec-fact-provenance-repair.csv`.

## Migration and rollback

Apply only the new migration, after authorization. It creates tables, indexes, triggers, and grants.

Rollback drops `sec_fact_selections`, `sec_fact_decisions`, and `sec_fact_observations`, in that order. The rollback does not touch `sec_statement_facts`.

The 515 cached company-facts files contain 13,024,252 raw fact rows. The current table holds 218,905 collapsed rows. A full raw copy is about 13 million observation rows, several gigabytes with indexes. Decisions and selections are additional and much smaller.

Production queries were not redirected.

## Remaining limitations

- The new tables are empty because the migration has not been applied and no backfill was run.
- `scripts/ingest-sec.ts` still upserts the old key. A later run can still replace a row in `sec_statement_facts`.
- The 40 calculated rows remain in the old table with null provenance.
- The live checkpoint is still a ticker set. The new `coverageCheckpoint` helper is not wired into that file.
- Frame is now kept on the extracted fact. Facts already stored in `sec_statement_facts` do not gain a frame column until a later authorized backfill.
- This proposal does not make SEC fundamentals a production source.
