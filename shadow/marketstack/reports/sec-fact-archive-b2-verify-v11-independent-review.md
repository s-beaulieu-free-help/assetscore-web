# Independent review — B2 verifier V11

Static reading of the V11 proposal and its tests, plus one local run of those tests. V4–V11 were not modified. No credential was read, no socket was opened, and Backblaze was not contacted.

Executed:

`python scripts/sec-fact-archive-b2-verify-v11-tests-proposal.py`

16 tests, 0 failures, exit code 0. This run does not prove live B2 behavior.

## Verdict

**PASS WITH WARNINGS.**

No blocking defect. A whitespace-only `fileId` fails. A `fileId` with surrounding whitespace is compared as written. A duplicate that also makes the list longer than 65 entries is reported as a duplicate before the object limit. V11 can be used for a future read-only listing. This review does not authorize that listing. External archive durability remains NO-GO.

## File ID

`_file_id` at `scripts/sec-fact-archive-b2-verify-v11-proposal.py:347-357` rejects a missing key, `None`, a non-string, `""`, and a string whose `strip()` is empty. The return value on success is the original string. Nothing assigns `file_id.strip()` back.

`scripts/sec-fact-archive-b2-verify-v11-tests-proposal.py:414-433` drives `verify`, which calls `list_file_versions`. `"   "`, `"\t\t"`, and `"\n"` fail with `fileId is whitespace`. `"  id-part-0000.parquet  "` and `"id-part-0000.parquet"` together pass, so they were not folded into one identity. Two copies of the spaced value then fail as `a duplicate fileId was listed`. Missing, null, integer, and list IDs still fail in the earlier test at lines 397–411.

## Duplicates and the 65-object limit

`collected` grows across pages at line 487. `scan_listing_identity` at lines 360–381 walks that whole list each time. `seen_ids` and `seen_names` are new sets, but they are filled from every page already collected, so page 2 still sees page 1. A duplicate `fileId` fails at lines 372–373. A duplicate basename fails at lines 378–379. The second entry is not stored in place of the first.

That scan is raised at lines 488–490. The `len(collected) > max_objects` check is line 491, after it. `verify_paginated_archive` at lines 507–510 turns a `fileId` or `a duplicate` error into the returned failure. The test at lines 435–444 adds a copy of `files[9]` onto `files[10:]`, which is 66 entries, and expects `a duplicate fileId was listed`. The object-limit text is not that result.

`scan_listing_identity` skips `action == "hide"` at lines 367–368, so a hide marker's `fileId` is not entered in `seen_ids` during that pass. `evaluate_archive_objects` still fails the hide itself before accepting the inventory. A hide is not silently kept. Its id is just not part of the pre-limit duplicate set. That was not given its own test.

## Pagination, key, inventory, retention

Both continuation fields are required at lines 406–417. Both null is the only return of a list, at line 493. A short page with a token is followed. A null pair before all 65 names are present cannot pass the missing-name check in `evaluate_archive_objects`. A token that never clears raises the page limit at line 499.

The listing key at lines 397–403 must equal `listFiles`, `readFiles`, and `readFileRetentions` before `transport.request`. The upload set is rejected. The list call is only `b2_list_file_versions`.

Manifest names and `bytes` are still required for all 65 parts. Each expected part is then checked once for `contentLength` and `evaluate_object_retention` at lines 304–334: readable object retention, mode exactly `compliance`, and a positive timestamp at or above the caller-supplied minimum. Bucket default retention is not read there. Lines 4–6 and line 23 call 1,827 days a fixed day floor, not five calendar years. The pass text does not mention SHA-256.

## Transport

Every list body sets the exact archive prefix at line 465. `RejectRedirectHandler` at lines 60–78 rejects 301, 302, 303, 307, and 308 before a second request and does not read `Location`. The redirect tests call `list_file_versions` and check that the single URL is the list endpoint and that the synthetic token is absent from the exception. `build_opener` still installs the default HTTPS handler. This run did not assert the certificate flags. List JSON errors do not include the body. Import does not open a socket.

## Untested, and not treated as proven

- A hide marker whose `fileId` repeats an upload id. The hide fails on its own. The pre-limit scan does not record it.
- Whether a live continuation pair repeats a version already returned.
- Whether a locked upload always has non-null `fileRetention`.

The 16 tests do call the real lister and the real identity scan. The whitespace and over-65 cases are not only helper checks.

## Before durability can be GO

Still required, and not done:

- A live listing with the restore key until both continuation fields are null.
- One `upload` version per manifest name, with that part's byte count, a unique `fileId`, mode `compliance`, and a `retainUntilTimestamp` at or after the operator's minimum.
- A second machine downloads by those file ids and recomputes SHA-256 `ce10a68837e698e9e998fd47e691eaaded6616e08ce8a29b267a65d33bc0e1d7` and 12,975,582 rows.

Filenames and sizes are not that evidence.

## Files inspected

- `scripts/sec-fact-archive-b2-verify-v11-proposal.py`
- `scripts/sec-fact-archive-b2-verify-v11-tests-proposal.py`
- `shadow/marketstack/reports/sec-fact-archive-b2-verify-v11-test-report.md`
- `shadow/marketstack/reports/sec-fact-archive-b2-verify-v11-review-checklist.md`
- `shadow/marketstack/reports/sec-fact-archive-b2-verify-v10-independent-review.md` for the two findings this version addresses
