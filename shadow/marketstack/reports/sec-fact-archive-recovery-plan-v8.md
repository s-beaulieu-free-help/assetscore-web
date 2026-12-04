# Archive recovery plan

This procedure is not a completed upload. The archive is durable only after an independent copy has been downloaded and its checksum and row count match. The local 65-part directory does not meet that test.

## Create

1. Read `shadow/sec/cache/companyfacts` in file-name order.
2. Keep numeric `us-gaap`, `ifrs-full`, and `dei` facts that have an end date. The scoring subset is the 1,120,520 facts named by `calculateMetrics`, including the two debt fallbacks. Do not rebuild that subset from the 1,117,493-row file.
3. Write zstd Parquet parts of 200,000 rows. The columns are the identity fields, the value, `source_id`, and `fingerprint`.
4. Schema version is `sec-fact-archive-1`. Extraction procedure is `sec-fact-extract-1`.

## Record

Write a manifest beside the parts, and later next to the uploaded copy:

- Archive id: SHA-256 of the part bytes in name order. The current local id is `ce10a68837e698e9e998fd47e691eaaded6616e08ce8a29b267a65d33bc0e1d7`.
- Schema version, extraction procedure, and creation time.
- Part count, exact row count, and total bytes. The measured local copy is 65 parts, 12,975,582 rows, and 954,266,999 bytes.
- SHA-256 of each part.

The manifest stays `complete: false` until the download check passes.

## Upload

1. Create a new object prefix from the archive id. Do not overwrite an id whose download check already passed.
2. Upload one part at a time. Enable object lock in compliance mode for a retention period that covers the keep window, and keep bucket versioning on.
3. If an upload stops, delete the incomplete multipart upload. Do not mark the part present.
4. A second upload with the same part checksum is the same part. It does not create a new archive id.

## Verify

1. From a machine that is not the one that wrote the parts, download every part and the manifest.
2. Recompute each part SHA-256 and the archive id.
3. Read the Parquet metadata and sum the row counts.
4. Compare bytes, row count, and archive id with the manifest.
5. Read one known `source_id` and recompute its fingerprint. It must match the stored fingerprint.
6. Only then set `complete: true` on the downloaded manifest and store that manifest as the verified record.

A checksum mismatch, a short row count, or a fingerprint mismatch means the copy is corrupt. Discard it and keep the previous verified archive id.

## Retain

Keep the last verified archive and the new one. Do not delete the only verified copy. A new extract gets a new archive id. The scoring observations in Supabase point at a part by archive id, `source_id`, and fingerprint. They do not replace the archive.
