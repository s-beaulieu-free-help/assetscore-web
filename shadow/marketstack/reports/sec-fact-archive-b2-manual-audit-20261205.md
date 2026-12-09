# B2 manual evidence audit

Audit time: 2026-12-05T02:28Z. Evidence review only. No credential search was run. No CLI was installed. No bucket, key, retention, or lifecycle setting was changed. No object was uploaded, downloaded, hidden, or deleted. The local archive was not opened or modified.

The message listed the console fields to review. It did not include the values copied from the Backblaze console. Intended names from the preparation plan are not treated as stored configuration.

## Status

| Item | Status |
| --- | --- |
| Bucket identity | UNKNOWN |
| Privacy | UNKNOWN |
| Object Lock | UNKNOWN |
| Versioning | UNKNOWN |
| Compliance retention | UNKNOWN |
| Lifecycle configuration | UNKNOWN |
| Upload-key scope | UNKNOWN |
| Restore-key scope | UNKNOWN |
| External archive upload | NOT AUTHORIZED |
| External archive durability | NO-GO |

## Bucket

| Field | Supplied value | Evidence source | Result |
| --- | --- | --- | --- |
| Bucket name | Not supplied | 2026-12-05 evidence request; no console value | UNKNOWN |
| Bucket ID | Not supplied | Same | UNKNOWN |
| Private or public | Not supplied | Same | UNKNOWN |
| Object Lock enabled | Not supplied | Same | UNKNOWN |
| Versioning | Not supplied | Same | UNKNOWN |
| Default retention mode | Not supplied | Same | UNKNOWN |
| Default retention duration and unit | Not supplied | Same | UNKNOWN |
| Lifecycle rules | Not supplied | Same | UNKNOWN |

Versioning and Object Lock are separate settings. Neither was read back, so neither passes.

Compliance retention is not established. A file is not treated as protected.

## Retention arithmetic

No duration was supplied, so the calendar-year requirement is UNKNOWN for this bucket.

The rule for a later day count, without changing any setting:

- 1,825 days is five blocks of 365 days. It does not cover five calendar years when 29 February falls in the interval.
- A five-calendar-year span is 1,826 days with one leap day, or 1,827 days with two.
- 1,827 days is the smallest day count that reaches five calendar years from every start date.
- A console unit of years would be recorded exactly as shown. Leap-year behavior would stay UNKNOWN until Backblaze documents the calculation or a retain-until timestamp is read from an uploaded object. No object was uploaded.

## Upload key

| Field | Supplied value | Evidence source | Result |
| --- | --- | --- | --- |
| Key name | Not supplied | No console value | UNKNOWN |
| Key ID | Not supplied | No console value | UNKNOWN |
| Bucket restriction | Not supplied | No console value | UNKNOWN |
| Capabilities | Not supplied | No console value | UNKNOWN |
| Expiration | Not supplied | No console value | UNKNOWN |

`writeFiles` was not shown on a key, so it is UNKNOWN whether this upload key has it.

Official capability list, application-key capabilities page updated 2025-10-08: `writeFiles` includes `b2_hide_file` as well as upload. A key that has `writeFiles` can hide a file name. That is a documentation fact. It is not evidence that this account's key has `writeFiles`. Such a key is not strictly append-only.

`deleteFiles`, `bypassGovernance`, `writeBucketRetentions`, and `writeBuckets` were not shown, so their absence is UNKNOWN. `writeBucketRetentions` is what changes default retention. `writeBuckets` is what changes lifecycle rules, and Backblaze does not allow `writeBuckets` on a bucket-restricted key. That restriction was not verified for a key in this account.

## Restore key

| Field | Supplied value | Evidence source | Result |
| --- | --- | --- | --- |
| Key name | Not supplied | No console value | UNKNOWN |
| Key ID | Not supplied | No console value | UNKNOWN |
| Bucket restriction | Not supplied | No console value | UNKNOWN |
| Capabilities | Not supplied | No console value | UNKNOWN |
| Expiration | Not supplied | No console value | UNKNOWN |

Write, hide, and delete are not ruled out. `writeFiles` is the capability that includes hide. It was not shown, and it was not shown to be absent.

## What is still needed

Paste the non-secret console values only:

- Bucket name, bucket ID, private or public, Object Lock enabled, versioning, retention mode, retention duration, and retention unit.
- Every lifecycle rule, including hide and delete intervals. An empty rule list should be stated explicitly.
- For each key: name, key ID if you want it recorded, bucket restriction, full capability list, and expiration.

Do not send the application-key secrets. `listKeys` is not requested. It enumerates keys across the account and is not required to inspect one bucket.
