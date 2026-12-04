# Historical reconstruction

The rules were exercised on a disposable PostgreSQL 17.6 database after applying `20261203180000_sec_fact_versions.sql`. That database is not the hosted project. The hosted version is still unknown, so this is a demonstration of the rules, not a production proof.

An amendment is a new observation. The filing date and accession are part of the identity, so the original row is not updated. An attempt to change the original value raised `P0001`. After the amendment, the original value was still 100.

| Case | Stored result |
| --- | --- |
| Original filing, accepted, filed 2024-02-15, value 100 | Row kept. Current and historical selections can point at it. |
| Later amendment, accepted, filed 2025-02-20, value 140 | New row. The current selection moves to it. |
| Historical cutoff 2024-12-31 | Returns the original. The amendment is refused because its filing date is after the cutoff. A direct query for filings on or before the cutoff returns 100 and does not return 140. |
| Rejected observation | The decision is stored. The selection insert is skipped. |
| Missing accession and filing date | The decision is `missing-provenance`. The selection insert is skipped. |
| Same identity, different value | Insert fails with `23505`. The original fingerprint stays. A conflict row records the stored fingerprint and the incoming fingerprint. |

The current selection before the amendment and the historical selection at the 2024 cutoff are the original identity `2f58fc7029457f48d96eb5802d4cc99c58a95cefa8a491624bb551d960ae9f78`. The current selection after the amendment is `693b5226eb076d061e3bf2c2f0621c4d94a07ba9f1a31739edf2645149cbf72e`.

A score computed from the cutoff selection therefore uses the value that was known on that date. The later filing remains available for a current score and does not replace the historical one.

Archive reconstruction uses the same identity and fingerprint. The first archived row was read back and its fingerprint matched. A non-scoring fact is read from the archive. A scoring fact can be read from either store, and the two copies agree when the fingerprints agree.

The headline sample remains 66 and the negative-equity Financial Health sample remains 40. Those checks passed in `shadow/sec/fact-integrity-v5.test.ts` during this validation. Scoring code was not changed.
