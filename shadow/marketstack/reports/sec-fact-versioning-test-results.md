# SEC fact versioning tests

Run on 2026-12-03 with `npx tsx --test` across the existing suite and `shadow/sec/fact-integrity.test.ts`.

Result: 164 tests, 164 passed, 0 failed.

The headline sample is still 66. The negative-equity Financial Health sample is still 40. `sec-debt-mapping-1` is still inactive, with 89 approved mappings. PayPal, Progressive, and Travelers stay rejected. The readiness audit still records 518 companies, 89 eligible debt mappings, and 437 verified annual growth inputs.

The migration file was read and not executed.

| Scenario | Result |
| --- | --- |
| Original filing, then an amendment | Both remain. The current selection is the amendment. A cutoff before the amendment returns the original. |
| Original filing, then a restatement | The original value stays on its own source identity. |
| Newer rejected value | The accepted selection stays on the earlier filing. |
| Newer missing provenance | The incomplete observation is stored and is not selected. |
| Newer pending value | The pending observation is stored and is not selected. |
| Multiple accessions for one period | Both source identities remain. |
| Different units | No selection is returned until the unit is named. |
| Different period durations | No selection is returned until the period start is named. |
| Duplicate ingestion | The second insert adds no row and the same decision is not repeated. |
| Older accepted filing arrives later | The newer filing date remains the selection. |
| Empty or failed ingestion | Stored observations stay in place. |
| Null incoming value | The row is stored as invalid and does not replace the accepted selection. |
| Rejected observation, then a separate accepted observation | The rejected row remains, and the accepted row becomes the selection. |
| Several fiscal periods | A query for one period end does not return the other period. |
| Company checkpoint | Stored observations with a missing required metric are not marked complete. |
| Same historical input | The selected growth value is the value passed to the unchanged score function, and the headline remains 66. |
