# Archive integrity

The local 65-part archive was verified. It has not been uploaded anywhere, so it is not yet a durable external copy.

| Check | Result | Basis |
| --- | --- | --- |
| Archive id | `ce10a68837e698e9e998fd47e691eaaded6616e08ce8a29b267a65d33bc0e1d7` | SHA-256 of the part bytes in name order. Same value recorded in V5. |
| Schema version | `sec-fact-archive-1` | Written in the manifest. Not a column inside the Parquet rows. |
| Verification time | 2026-12-04T11:42:05Z | Time of this check. The parts do not carry their own extraction timestamp. |
| Parts | 65 | Counted |
| Rows | 12,975,582 | Sum of Parquet metadata. Matches the company-facts extract. |
| Bytes | 954,266,999 | Sum of part sizes |
| Provenance columns | Present | `cik`, `accession`, `filed`, `form`, `fiscal_year`, `fiscal_period`, `source_id`, `fingerprint` |
| Restored fingerprint | Matches | First row of `part-0000.parquet`. Recomputed SHA-256 of `source_id|value` equals the stored fingerprint. |
| Incomplete file | Rejected | A truncated Parquet file could not be read. |
| Bad upload | Rejected | A changed trailer no longer matched the checksum. |
| Duplicate upload | Accepted as the same object | A second copy with the same checksum was not treated as a new archive. |
| Recovery | 20 of 20 rows | The incomplete file was removed and rewritten, then the manifest was marked complete. |

The manifest at `F:\sec-fact-archive-bench\manifest.json` was written only after the checksum and the row count matched. Until that check, the copy is not complete. The manifest says the copy is local.

The scoring-only file beside it has 1,117,493 rows and 84,287,811 bytes. The scoring set used for Architecture C has 1,120,520 facts. The difference is 2,946 `LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities` facts and 81 IFRS `Borrowings` facts. Those rows are in the full archive. They are not in the scoring-only file.

A fresh pass over the 515 cache files found 12,975,582 numeric facts, 12,975,582 distinct identities, and 0 conflicting fingerprints. It took 131.4 seconds. The same pass counted 1,120,520 scoring facts.

An external copy still has to be uploaded, checksummed, and counted before this archive can be called durable. A failed upload is discarded. A completed part is kept. A retry of the same checksum does not create a second archive id.
