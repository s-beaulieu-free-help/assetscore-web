# Archive durability

The local archive is verified and is not a backup. No external copy was uploaded.

| Local check | Result |
| --- | --- |
| Rows | 12,975,582 |
| Bytes | 954,266,999 |
| SHA-256 | `ce10a68837e698e9e998fd47e691eaaded6616e08ce8a29b267a65d33bc0e1d7` |
| Conflicting fingerprints | 0 |
| Restored fingerprint | Matches the stored fingerprint |
| Truncation, bad checksum, duplicate checksum, rewrite | Passed on a 20-row fixture |

The project has no object-storage configuration. The environment has the Supabase URL and keys, the market-data keys, and a Vercel token. It has no `S3`, `R2`, or blob credential, and the repository does not name a storage bucket. Supabase Storage could be created on the same project later. It is not configured now, and a bucket on the same project is not an independent copy of the database disk. The local `F:` drive is the disk that holds the benchmark. It is not a second location.

## Procedure, not yet run

1. Give the archive the id that is the SHA-256 of the part bytes in name order.
2. Write a manifest with schema version `sec-fact-archive-1`, the id, the byte size, the row count, the creation time, and the extraction procedure `sec-fact-extract-1`.
3. Upload each part to a new object name that includes the archive id. Do not overwrite an id that already verified.
4. Download the object and compare its SHA-256, size, and row count with the manifest.
5. Mark the manifest complete only after that comparison. An interrupted upload stays incomplete and is discarded.
6. A second upload of the same checksum is the same archive, not a new id.
7. Keep the last verified archive and the new one. Do not delete the only verified copy.
8. Restore one known `source_id` and require the same fingerprint before the copy is accepted.

The scoring-only file with 1,117,493 rows is not part of this archive. The complete numeric history is the 65-part archive, which already includes the 3,027 debt-fallback rows.

No upload, overwrite, or delete was performed.
