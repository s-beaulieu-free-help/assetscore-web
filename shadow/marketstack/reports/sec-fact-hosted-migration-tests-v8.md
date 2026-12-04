# Migration tests on PostgreSQL 17.12

The unapplied file `supabase/migrations/20261203175900_sec_fact_hosted_reconcile.sql` was applied only to disposable databases on PostgreSQL 17.12, Windows x64, compiled by `msvc-19.44.35229`. The hosted database was not used. Linux aarch64 was not available, so this is not an exact hosted-binary test.

| Case | Result |
| --- | --- |
| Empty legacy tables become the V4 shape | Passed. `fingerprint` is `text` and not null. `dimensions` is nullable. `sec_fact_conflicts` exists. The renamed legacy tables stayed empty. |
| Same file run again on the V4 shape | Passed. No second rewrite. |
| `20261203180000_sec_fact_versions.sql` after reconciliation | Passed. The rows already inserted by the behavior check were still there. |
| One existing observation | Aborted. The row remained. `fingerprint` stayed absent. `sec_fact_conflicts` stayed absent. |
| Unexpected column | Aborted. The column remained. |
| Extra index | Aborted. The index remained. |
| View on the legacy table | Aborted. The view remained. |
| Database with no fact tables | Aborted. No observation table was created. |
| Duplicate identity | One row |
| Conflicting value | `23505`. Stored value stayed 100. |
| Historical cutoff and later amendment | The cutoff selection stayed on the original filing. The current selection moved to the amendment. |
| Rejected, pending, missing provenance, null value | No selection row |
| Delete decision, update selection | `P0001` |
| Concurrent duplicate insert | One row |
| `service_role` delete | `42501` |
| `anon` select | `42501` |

The headline check returned 66 and the negative-equity Financial Health check returned 40. The debt specification stayed inactive with 89 approved mappings. Ingest still names `sec_statement_facts` and does not name `sec_fact_observations`.
