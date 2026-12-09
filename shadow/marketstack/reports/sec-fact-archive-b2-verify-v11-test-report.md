# V11 synthetic test report

V11 is a proposal. The suite that was executed is `python scripts/sec-fact-archive-b2-verify-v11-tests-proposal.py`. It reported 16 tests, 0 failures, and exit code 0. No credential was read and no socket was opened.

A `fileId` must contain at least one non-whitespace character. Spaces, tabs, and newlines alone fail. A value such as `  id-part-0000.parquet  ` is kept exactly. It is not the same identity as `id-part-0000.parquet`. Two copies of that exact spaced value fail as a duplicate `fileId`.

After each page, identity and duplicates are checked on the accumulated list before the 65-object limit. A second page that repeats a `fileId` and also makes 66 entries fails with `a duplicate fileId was listed`, not with the object limit. The same name on a later page still fails as a duplicate name.

The seven-page listing of the 65 manifest parts still passes when every name and `fileId` is unique. Names and sizes do not prove the archive SHA-256. 1,827 days remains a fixed day floor, not five calendar years. The listing key is still exactly `listFiles`, `readFiles`, and `readFileRetentions`.

No account, bucket, key, or object was created. Live verification is not authorized. External archive durability remains NO-GO.
