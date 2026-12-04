# Architecture C tests

No hosted SQL was applied. Ingestion, scoring, and the debt specification were not changed. `sec-debt-mapping-1` is inactive, with 89 approved mappings. PayPal, Progressive, and Travelers remain rejected. The headline check returned 66 and the negative-equity Financial Health check returned 40.

## Batch measurements

The batch database was disposable PostgreSQL 17.6. Each size was one commit. The table held only these rows, so the rates are not the rates of a 13-million-row table. The V4 measurement still stands for that case: one transaction of 8,024,252 rows fell to 847 rows per second, and a 10,000-row commit while autovacuum was active inserted at 278 rows per second.

| Operation | Rows | Seconds | Rows per second |
| --- | ---: | ---: | ---: |
| Observation insert | 2,000 | 0.127 | 15,748 |
| Observation insert | 5,000 | 0.265 | 18,868 |
| Observation insert | 10,000 | 0.484 | 20,661 |
| Decision insert | 2,000 | 0.124 | 16,129 |
| Decision insert | 5,000 | 0.325 | 15,385 |
| Decision insert | 10,000 | 0.669 | 14,948 |
| Selection insert | 2,000 | 1.683 | 1,188 |
| Idempotent observation retry | 10,000 | 0.340 | 29,412 |

An uncommitted 5,000-row insert was rolled back. The committed count stayed 17,000. The retry used `ON CONFLICT (source_id) DO NOTHING` and the count stayed 17,000.

At the conservative 2,000 rows per second, 1,120,520 scoring observations take about 9 minutes and the matching decisions take about the same. If the load slows to the 278 rows per second seen under autovacuum, each of those passes takes about 67 minutes. Selection inserts are slower because each one takes the advisory lock and reads the current pointer. They should be committed in their own batches of 2,000 to 10,000, not inside the observation transaction.

## Restart

1. Write the archive part.
2. Verify its checksum and row count. Delete it if either check fails.
3. Insert observations in a batch of 2,000 to 10,000 rows and commit.
4. Insert the decisions for that batch and commit.
5. Record the last committed `source_id` and the part name.
6. On restart, skip parts whose checksum is already in the manifest and insert observations with `ON CONFLICT DO NOTHING`.

A batch that rolls back is retried. A batch that commits is not repeated as a new observation. One batch is never large enough to hold the whole scoring set open in a single transaction.

The archive read of the cached company-facts files was measured at 337.6 seconds when the parts were written. This validation reread the finished parts and confirmed 12,975,582 rows. A separate pass found 12,975,582 distinct identities and 0 conflicting fingerprints in 131.4 seconds. There is no measured external upload time, because no upload was performed.

## Concept map

`shadow/marketstack/reports/sec-fact-concept-inclusion-v6.csv` has one row per taxonomy and concept in the numeric extract. `supabase=yes` means the concept is used by the score or named by an approved mapping. `archive=yes` on every row. Combined approved strings, still inactive:

| Approved concept string | Companies |
| --- | ---: |
| LongTermDebtNoncurrent+LongTermDebtCurrent | 27 |
| LongTermDebt | 25 |
| LongTermDebtNoncurrent+DebtCurrent | 18 |
| DebtAndCapitalLeaseObligations | 9 |
| LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities | 7 |
| LongTermDebtNoncurrent+ShortTermBorrowings | 2 |
| Borrowings | 1 |

The plus sign is the mapping's way of naming two stored concepts. It is not an observation.

## Decisions

1. Architecture C design: **GO**. The steady and peak estimates fit the 8 GB disk with a 30% reserve, under the assumptions in the architecture report.
2. Archive durability and recovery: **NO-GO**. Truncation, a bad checksum, a duplicate checksum, and a rewrite were tested locally. The durable copy does not exist until an external upload passes the same checks.
3. Historical reconstruction: **GO** on disposable PostgreSQL 17.6. The original filing survives the amendment, and the cutoff does not see the later value.
4. PostgreSQL compatibility: **NO-GO**. Production `version()` is unknown.
5. Hosted schema reconciliation: **NO-GO**. Columns and empty counts are known. Indexes, triggers, grants, policies, and ownership are not.
6. Migration readiness: **NO-GO**. Do not apply either migration.
