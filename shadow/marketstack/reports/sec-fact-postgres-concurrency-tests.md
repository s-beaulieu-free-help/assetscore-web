# SEC fact versioning — PostgreSQL concurrency

These checks ran on disposable PostgreSQL 17.6 after the 13,024,252-row load. Two Python threads used separate connections. No deadlock or serialization failure was observed.

The selection trigger takes `pg_advisory_xact_lock(hashtext(cik || taxonomy || concept || period_end))` for the duration of the inserting transaction. Two selections for the same company, concept, and period wait on that one lock. Different concepts use different lock keys.

## Results

| Case | Measured result |
| --- | --- |
| Two workers insert the same observation | Outcomes were one insert and one unique violation. One row remains. |
| Two workers insert the same identity with different values | One insert succeeded. The other raised `23505`. The stored fingerprint is the first writer's fingerprint. |
| Newer accepted filing arrives while an older selection is open | The older transaction inserted its observation and decision, then waited. The newer transaction committed its selection. The older selection insert added zero rows. The latest pointer is the newer filing. One selection row exists. |
| Rejected decision follows an accepted decision for the same observation | The selection insert added zero rows. The latest decision is `rejected`, so the observation is not selectable. |
| Amendment during a selection update | Covered by the newer-filing case. The amendment has its own `source_id`. The older pointer was not installed after the newer commit. |
| Duplicate decision creation | Two identical accepted decisions were stored. The table is append-only and has no unique rule for a repeated status. The application deduplicates an unchanged latest decision. The database does not. |
| Concurrent selections for different concepts | Both inserts committed. Two selection rows exist. |
| Concurrent selections for the same concept | Both attempts finished. The latest row is the newer filing. The earlier selection row remains when it committed first. |
| Worker failure inside a transaction | Rollback left no row for the uncommitted identity. |
| Restart after a partial batch | The failed transaction rolled back. Replaying both rows with `ON CONFLICT DO NOTHING` stored both rows once. |

`parallelSelections` in the raw output is 4 because four selection threads completed. The inserted counts are the two different-concept rows and the same-concept history above.

## Retry rules

- `23505` on `sec_fact_observations`: roll back that statement, read the stored fingerprint, and stop. The same fingerprint is a duplicate. A different fingerprint is a conflict and must be appended to `sec_fact_conflicts` by the application. Do not update the observation.
- Selection insert with zero rows: the trigger cancelled it. Read the current pointer again. Do not force the cancelled row in.
- `P0001`: the table refused an update or delete. Do not retry that statement.
- `40P01` or `40001`, if a later workload produces a deadlock or serialization failure: roll back the transaction and retry the whole batch. Neither code appeared in this run.
- A lost connection: retry only the uncommitted batch. Committed observations stay. The retry uses `ON CONFLICT DO NOTHING` for the same fingerprint.

The conflict log is not filled by the unique constraint. A worker that only catches `23505` and continues will preserve the observation and will lose the record of the conflicting payload unless it writes `sec_fact_conflicts`.
