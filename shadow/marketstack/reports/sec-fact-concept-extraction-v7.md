# Scoring concept extraction

The correct Supabase count is **1,120,520**. The file with 1,117,493 rows is an incomplete concept list, not a second reading of the same list.

Both counts use the same numeric extract: `us-gaap`, `ifrs-full`, and `dei` facts with a numeric value and an end date. That extract has 12,975,582 rows. The 3,027-row gap is the difference between two concept sets, and every gap row is in the full archive.

| Concept set | Facts |
| --- | ---: |
| First scoring file | 1,117,493 |
| Concepts `calculateMetrics` can select | 1,120,520 |
| Gap | 3,027 |

The gap is only two concepts:

| Namespace | Concept | Facts | Classification |
| --- | --- | ---: | --- |
| us-gaap | LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities | 2,946 | Different scoring inclusion rule |
| ifrs-full | Borrowings | 81 | Different scoring inclusion rule |

`calculateMetrics` uses those names only when `LongTermDebtNoncurrent` and a current-debt tag are not both present and `LongTermDebt` is also absent. They are in `DEBT_FALLBACKS` in `shadow/sec/metrics.ts`. The first scoring file copied a shorter name list and left them out. No row was dropped for a missing value, a duplicate identity, a unit, a dimension, or missing provenance.

None of the 3,027 rows carries a dimension or segment. Company-facts rows are not dimensional. The identity hash still ends with an empty dimension, which is the same rule as the full archive. Each row's CIK, accession, filing date, period, unit, frame, identity, and fingerprint is in `sec-fact-3027-reconciliation-v7.csv`.

## Deterministic procedure

1. Read each file in `shadow/sec/cache/companyfacts` in name order.
2. Keep numeric facts whose taxonomy is `us-gaap`, `ifrs-full`, or `dei` and whose `end` date is present.
3. Keep a fact when its concept is one of the names passed to `conceptFacts` by `calculateMetrics`, including `DEBT_FALLBACKS`.
4. Build the identity from CIK, taxonomy, concept, accession, filing date, form, fiscal year, fiscal period, period start, period end, unit, frame, and an empty dimension string.
5. The fingerprint is the SHA-256 of `identity|value`, with the value formatted as it was for the archive.

Repeating that procedure returns 1,120,520. Repeating it without the two fallback names returns 1,117,493. The approved mapping strings use these same tags, alone or added together. A plus sign in a mapping is not its own fact. `sec-debt-mapping-1` stays inactive.

The scoring-only Parquet file was built from the shorter list. It must not be used as the scoring set. The 65-part archive already contains the 3,027 rows.
