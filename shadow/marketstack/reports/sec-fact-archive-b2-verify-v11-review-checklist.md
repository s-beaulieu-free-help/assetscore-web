# V11 review checklist

Proposal only. The checks below are the local synthetic run, not a Backblaze account.

| Check | Result |
| --- | --- |
| Whitespace-only `fileId`, including tabs and newlines, fails | Pass |
| A `fileId` with surrounding whitespace is not trimmed | Pass |
| Duplicate `fileId` across pages fails | Pass |
| Duplicate filename across pages fails | Pass |
| A duplicate that also exceeds 65 objects is reported as a duplicate | Pass |
| Seven pages and 65 unique manifest parts pass | Pass |
| Listing key is exactly `listFiles`, `readFiles`, `readFileRetentions` | Pass |
| Continuation, retention, prefix, and redirect cases from V10 | Pass |
| Names and sizes treated as the archive SHA-256 | No |
| 1,827 days called five calendar years | No |
| Credentials read or network used | No |

Executed: `python scripts/sec-fact-archive-b2-verify-v11-tests-proposal.py` — 16 tests, 0 failures, exit code 0.

V11 is not authorized for live verification. External archive durability remains NO-GO.
