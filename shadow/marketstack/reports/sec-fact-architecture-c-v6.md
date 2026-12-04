# Architecture C validation

Architecture C is the selected design: scoring observations, decisions, selections, and conflicts stay in Supabase, and the complete numeric company-facts extract stays in a Parquet archive. The full 13,024,252-observation database remains rejected.

This validation does not authorize a migration, a backfill, an ingestion change, or a production write.

| Decision | Result |
| --- | --- |
| Architecture C design | GO |
| Archive durability and recovery | NO-GO for a production archive. Local recovery checks passed. |
| Historical reconstruction | GO on disposable PostgreSQL 17.6 |
| PostgreSQL compatibility | NO-GO. The hosted major version was not established. |
| Hosted schema reconciliation | NO-GO. The catalog is only partly visible. |
| Migration readiness | NO-GO |

## Storage

The steady estimate is 1.85 GB at load and 2.11 GB after five years. The backfill peak, with a 1 GB WAL allowance and one extra copy of the new tables, is 3.72 GB. Both are under the 5.60 GB ceiling, which leaves 30% of the 8 GB disk free.

| Piece | Bytes | What it is |
| --- | ---: | --- |
| Disk quota | 8,000,000,000 | Operator report. Not remeasured. |
| Database already used | 1,040,000,000 | Operator report of 1.04 GB. Not remeasured. |
| Scoring observations | 436,731,416 | Estimate from the measured 389.758 bytes per synthetic observation |
| One decision per scoring observation | 368,757,053 | Estimate from the measured 329.095 bytes per decision |
| Year 0 | 1,845,488,469 | Sum of the three lines above |
| Year 5 | 2,111,692,485 | Year 0 plus five years at the 2025 filing rate |
| Backfill peak | 3,724,718,762 | Year 0, plus 1 GB of WAL, plus a second copy of the new tables |

The 1.85 GB figure is the steady database after the scoring load. It is not the space required while the load is running. WAL is outside `pg_database_size`. During the V4 multi-million-row transaction the WAL directory reached about 1 GB. Small commits are how the load stays inside that allowance. The local batch test did not produce a separate WAL measurement; the cluster already had 922,746,880 bytes of WAL from earlier work, and `max_wal_size` is 1024 MB.

## Assumptions

- The 8 GB quota and the 1.04 GB usage are operator figures. The API cannot read disk bytes.
- Byte densities come from short synthetic rows. TOAST was 0 bytes on that load. Longer accession and dimension strings can make production rows larger. At 1.5 times the density, year 0 is 2.25 GB. At 2 times, year 0 is 2.65 GB. Both stay under the ceiling.
- Supabase stores 1,120,520 scoring and approved-debt facts, not 12,975,582 numeric facts.
- The initial decision estimate is one row per scoring observation. Later status changes append more rows. Five years of new filings are included. Five years of repeated re-decisions of the old rows are not.
- Selection history is a pointer log. The budget does not add one selection per fact. An upper bound of that size is 369 MB and the peak would still be 4.09 GB.
- The archive is not a table in the database. A 13-million-row pointer table, extrapolated at 354.5 bytes from the earlier identity sample, is about 4.60 GB and is not part of this design. A scoring row connects to the archive by `source_id` and `fingerprint`. The archive catalog is one manifest row per part.
- Approved mappings that name `LongTermDebtNoncurrent+LongTermDebtCurrent` store the two concepts. They do not store a calculated sum as a fact.
- `sec-debt-mapping-1` stays inactive. The 89 mappings are not turned on.
- No price-bar growth is added on top of the reported 1.04 GB. Those rows are already inside it.

## What Supabase holds

The score reads revenue, income, diluted earnings per share, shares, current assets and liabilities, equity, and debt. Debt is `LongTermDebtNoncurrent` plus a current-debt tag when both exist, otherwise `LongTermDebt`, otherwise one of `DebtAndCapitalLeaseObligations`, `LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities`, or `Borrowings`.

The earlier 1,117,493 count left out the last two fallback concepts. This recount puts 2,946 facts on `LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities` and 81 facts on IFRS `Borrowings`, for 1,120,520 facts in Supabase. Every one of those facts is also in the full archive. The other 11,855,062 numeric facts are archive-only.

The separate scoring Parquet file has 1,117,493 rows. It is short by those 3,027 facts. The 65-part archive is the complete numeric extract. The scoring file must be rebuilt before anyone uses it as the scoring set.

## Indexes and constraints

The unapplied schema, not the hosted catalog, defines these objects:

- `sec_fact_observations` primary key on `source_id`, and the lookup index on `(cik, taxonomy, concept, period_end, filed)`.
- A check that `concept` does not begin with `metric:`.
- `sec_fact_decisions` primary key, the index on `(source_id, decided_at, id)`, and the status check.
- `sec_fact_selections` primary key, the lookup index, and the scope check.
- `sec_fact_conflicts` primary key and the index on `(source_id, detected_at)`.
- Triggers that reject updates and deletes. A selection insert is kept only for an accepted observation that has a value, an accession, and a filing date, and a historical row cannot use a filing after its cutoff.
- Row-level security is on and no policy is created. `service_role` receives `SELECT` and `INSERT` only.

The hosted project does not yet show `fingerprint`, `dimensions`, or `sec_fact_conflicts`. Its indexes, triggers, grants, policies, and owner were not readable.

## Archive reference

Each archived row carries `source_id`, `fingerprint`, CIK, accession, filing date, form, and period. The manifest carries the archive id `ce10a68837e698e9e998fd47e691eaaded6616e08ce8a29b267a65d33bc0e1d7`, schema version `sec-fact-archive-1`, 65 parts, 12,975,582 rows, and 954,266,999 bytes. That manifest was written beside the local benchmark copy after the checksum and the row count matched. It is not an external upload.

A database row and an archived row are the same observation when both fingerprints match. Facts that are not scoring-relevant are reconstructed from the archive alone.
