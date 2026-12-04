# SEC fact versioning tests, version 3

Run on 2026-12-03 with `npx tsx --test` across the existing suite, `shadow/sec/fact-integrity.test.ts`, and `shadow/sec/fact-integrity-v3.test.ts`.

Result: 179 tests, 179 passed, 0 failed.

The headline sample is still 66. The negative-equity Financial Health sample is still 40. `sec-debt-mapping-1` is still inactive, with 89 approved mappings. PayPal, Progressive, and Travelers stay rejected. The readiness file still records 518 companies and 437 verified annual growth inputs.

The migration file was read and not executed. The scale test used a local SQLite file and did not connect to Supabase.

| Check | Result |
| --- | --- |
| Immutable insert | A second copy of the same identity does not change the stored row |
| Duplicate ingestion | Same fingerprint returns duplicate and adds no conflict |
| Conflicting payload | Same accession and concept with a different value keeps the original and logs a conflict |
| Amendment and restatement | Separate accessions remain, and a cutoff before the amendment returns the original |
| Append-only decisions | A later status points at the earlier decision id, and the earlier row remains |
| Rejected, pending, null, and missing provenance | None of those observations become the selection |
| Calculated metric | A `metric:` concept is refused, and all 40 repair rows stay missing provenance |
| Selection history | The original pointer remains after the amendment pointer is appended |
| Older filing arrives later | The later selection call keeps the newer filing |
| Atomic batch and lock | A failed batch leaves the previous fact in place, and a held lock rejects the other job |
| Old table key | Ticker, concept, and period end collide for an amendment; the new identity does not |
| Frozen debt specification | 89 approved mappings, 3 rejected, specification inactive |
