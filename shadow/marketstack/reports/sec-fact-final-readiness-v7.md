# Final readiness

Architecture C remains the design. The migration is not ready to run.

| Decision | Result | Evidence |
| --- | --- | --- |
| PostgreSQL 17.12 compatibility | GO | The V4 SQL and the behavior checks passed on disposable PostgreSQL 17.12. The host is the same version number on aarch64 Linux with GCC 15.2. That binary was not the one under test. No behavior differed from PostgreSQL 17.6. |
| Scoring-concept extraction | GO | The 3,027-row gap is exactly two debt-fallback concepts omitted from the first scoring file. The deterministic count is 1,120,520. All 3,027 identities are unique and have no dimensions. |
| Archive durability and recovery | NO-GO | The local checksum, row count, and recovery fixture passed. No external store is configured, and nothing was uploaded. |
| Storage capacity | GO | At the corrected count, year 0 is 1.85 GB and the backfill peak is 3.72 GB. Twice the measured density peaks at 5.34 GB, under the 5.60 GB ceiling. These are local densities, not hosted measurements. |
| Hosted schema reconciliation | NO-GO | The three tables are empty and have the legacy columns. Indexes, triggers, checks, policies, ownership, and unexposed dependencies were not readable. |
| Permissions and security | NO-GO | Anonymous `SELECT` is denied with `42501`. That is a missing grant, not a proof of RLS. Service-role `UPDATE` and `DELETE`, and whether RLS is enabled, were not visible without a write or SQL. |
| Migration readiness | NO-GO | The plan is written and unapplied. The unread catalog and the missing external archive are blockers. |

The headline sample is 66. Negative-equity Financial Health is 40. `sec-debt-mapping-1` is inactive, with 89 approved mappings. Ingestion still writes `sec_statement_facts`. Scoring and the production data source were not changed.

No migration was applied, no archive was uploaded, and no production row was written.
