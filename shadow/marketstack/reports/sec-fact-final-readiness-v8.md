# Final readiness

Architecture C stays the design. The migration is not ready to run, and the archive is not durable yet.

| Decision | Result | Where it was checked |
| --- | --- | --- |
| Scoring extraction integrity | GO | Measured earlier. 1,120,520 is the scoring set. The 3,027-row gap is the two debt fallbacks. The 1,117,493-row file stays unused. |
| Storage capacity | GO | Estimates from the measured row density. Year 0 is 1.85 GB. Backfill peak is 3.72 GB. Twice that density peaks at 5.34 GB, under the 5.60 GB ceiling on the 8 GB disk. Not a hosted byte measurement. |
| PostgreSQL 17.12 behavior | GO on Windows x64 | Disposable 17.12 passed the reconciliation, the abort cases, and the history checks. The hosted build is 17.12 on aarch64 Linux with GCC 15.2. That binary was not run. |
| Hosted schema understanding | NO-GO | No catalog session. Columns, indexes, constraints, triggers, ownership, RLS, and policies on the host are UNKNOWN. |
| Hosted permissions and RLS | NO-GO | The missing permission is a database login that can read `pg_catalog`. No grant was changed. Anonymous HTTP denials are not RLS proof. |
| Application dependency safety | GO | `src/` and the three scheduled workflows do not reference `sec_fact_*`. Ingest still writes only `sec_statement_facts`. Unexposed database objects remain UNKNOWN and are a schema blocker, not an application reference. |
| Archive provider selection | GO as a choice only | Backblaze B2. No account was opened. |
| Archive durability and recovery | NO-GO | The download-and-verify procedure is written. No external copy exists. |
| Migration readiness | NO-GO | The reconciliation file is prepared and passed on disposable Windows 17.12. It was not applied. The hosted catalog and the external archive are still open. |

## Status of the work

| Item | State |
| --- | --- |
| Reconciliation behavior and abort cases | Verified on disposable PostgreSQL 17.12, Windows x64 |
| History, privileges, and RLS of the migrated shape | Verified on that same disposable database |
| Linux aarch64 PostgreSQL 17.12 | Not tested. Docker and an ARM64 emulator are absent. |
| Hosted indexes, triggers, grants, policies, and ownership | Not tested. No catalog session. |
| `supabase/migrations/20261203175900_sec_fact_hosted_reconcile.sql` | Prepared and unapplied |
| External archive | Not uploaded |

The headline sample is 66. Negative-equity Financial Health is 40. `sec-debt-mapping-1` is inactive with 89 approved mappings. Scoring and the production data source were not changed.

No migration was applied, no grant was changed, no production row was written, and no archive was uploaded.
