# SEC fact reconciliation — offline tests

These tests ran on disposable PostgreSQL 17.6. They did not connect to Supabase. The hosted OpenAPI document reports version `14.18`, and `select version()` was not available, so this run does not prove the hosted major version.

The legacy starting point is the three-table SQL from the first proposal, including its unique selection index, `BEFORE INSERT OR UPDATE` trigger, and `UPDATE` grant. Each database also had an empty `sec_statement_facts` stub so the reconciliation could see that the current fact table was present. The stub was not modified.

## Results

| Case | Result |
| --- | --- |
| Legacy empty tables become the V4 shape | Passed. `fingerprint`, `dimensions`, `previous_decision_id`, and `sec_fact_conflicts` exist. The renamed legacy tables remain and contain zero rows. |
| Run the file again on that V4 database | Passed. No second copy and no row loss. |
| Run `20261203180000_sec_fact_versions.sql` after the reconciliation | Passed. Existing observation rows remained. |
| One legacy row | Aborted. The row remains, `fingerprint` is absent, and `sec_fact_conflicts` is absent. |
| Unexpected observation column | Aborted. The column remains and `sec_fact_conflicts` is absent. |
| Unexpected observation index | Aborted. The index remains. |
| View over observations | Aborted. The view remains and `sec_fact_conflicts` is absent. |
| Database with no fact-version tables | Aborted. No `sec_fact_observations` table is created. |
| Duplicate observation | One row. |
| Same identity, different fingerprint | `23505`. Stored value remains `100`. |
| Historical cutoff `2026-03-01` | Returns the original filing. The historical selection still points at it after the current selection points at the amendment. |
| Rejected, pending, missing-provenance, and null value | Zero selection rows. |
| Delete a decision or update a selection | `P0001`. |
| Two connections insert the same observation | One row. Outcomes were one insert and one unique violation. |
| Service role delete | `42501`. |
| `anon` select | `42501`. |

A failed run leaves the legacy objects in place because the work is one `DO` block and the exception rolls it back.

## Not covered offline

- The actual hosted catalog. The tests use the first proposal as the legacy shape. If the host differs, the file aborts; that abort was not executed on the host.
- Hosted statement timeout, storage, and connection limits.
- A disposable Supabase project.
- PostgreSQL 14, which is the version suggested by the OpenAPI document but not confirmed.
