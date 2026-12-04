# PostgreSQL 17.12 validation

The migration SQL was applied to a new disposable database on PostgreSQL 17.12. The hosted database was not used.

`select version()` returned `PostgreSQL 17.12 on x86_64-windows, compiled by msvc-19.44.35229, 64-bit`. The hosted build is PostgreSQL 17.12 on aarch64 Linux, compiled by GCC 15.2. The version number matches. The processor, operating system, and compiler do not. No SQL behavior differed from the earlier PostgreSQL 17.6 run.

| Check | 17.12 result | 17.6 result |
| --- | --- | --- |
| Duplicate identity | 1 row | 1 row |
| Conflicting value | `23505`, stored value stays 100 | `23505` |
| Amendment | Original value remains 100. Current selection is the later filing. | Same |
| Filing-date cutoff | Historical observation and historical selection are the original | Same |
| Rejected, pending, missing provenance, null value | 0 selection rows | 0 selection rows |
| Decision delete, selection update, observation update | `P0001` | `P0001` for the first two. Observation immutability was the same rule. |
| Uncommitted insert | Absent after rollback | Same |
| Two concurrent inserts of one identity | 1 row, outcomes inserted and duplicate | Same |
| `service_role` delete | `42501` | `42501` |
| `anon` select | `42501` | `42501` |
| RLS | Enabled, not forced, 0 policies, on all four tables | Same target |

The lookup index is `(cik, taxonomy, concept, period_end, filed)`. Selections have no unique index. The migration notices about missing triggers are the `DROP TRIGGER IF EXISTS` statements on a new database. They are not errors.

PostgreSQL 17.6 was `msvc-19.44.35213`. PostgreSQL 17.12 is `msvc-19.44.35229`. The checks above did not change between those builds.
