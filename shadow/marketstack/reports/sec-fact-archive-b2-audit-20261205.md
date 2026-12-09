# B2 bucket and application-key audit

Audit time: 2026-12-05T02:24Z. This is a read-only attempt. No bucket setting was changed. No object was uploaded, downloaded, hidden, or deleted. `F:\sec-fact-archive-bench\parts` was not opened or modified.

## Status

| Item | Status |
| --- | --- |
| Bucket identity verified | UNKNOWN |
| Privacy and Object Lock | UNKNOWN |
| Versioning | UNKNOWN |
| Five-calendar-year Compliance retention | UNKNOWN |
| Lifecycle configuration | UNKNOWN |
| Upload-key scope | UNKNOWN |
| Restore-key scope | UNKNOWN |
| External archive upload | NOT AUTHORIZED |
| External archive durability | NO-GO |

## Method

No approved local credential was available, so the stored B2 configuration was not read.

Checked without printing values:

- Process, user, and machine environment: `B2_APPLICATION_KEY_ID`, `B2_APPLICATION_KEY`, `B2_ACCOUNT_ID`, `AWS_ACCESS_KEY_ID`, and `AWS_SECRET_ACCESS_KEY` were unset.
- The B2 CLI and AWS CLI were not installed.
- These files were absent: `%USERPROFILE%\.b2_account_info`, `%USERPROFILE%\.aws\credentials`, `%USERPROFILE%\.aws\config`, and the Roaming and Local `b2\account_info` paths.
- Windows Credential Manager had no Backblaze target.

The earlier preparation report and the intended bucket name are not evidence of the live settings. Bucket ID, privacy, Object Lock, versioning, retention, lifecycle, and both key capability lists are UNKNOWN.

## Retention period

The live retention period was not read, so it is UNKNOWN whether the bucket has 1,825 days, another day count, or a period whose unit is years.

1,825 days is five periods of 365 days. It is not five calendar years whenever 29 February falls inside the interval. A five-calendar-year span contains one or two 29 February dates, so its length is 1,826 or 1,827 days. The longest span is 1,827 days. A setting of 1,825 days would not meet the calendar-year requirement. That comparison is arithmetic. It is not a read-back of this bucket.

The Object Lock page, updated 2023-11-22, says retention can be from 1 to 3,000 days. The Native API also accepts a unit of years. That page does not define whether a duration of 5 years adds calendar years, including leap days, or 1,825 days. If the account is later found to use unit `years` and duration `5`, the calendar-year result stays UNKNOWN until Backblaze's calculation is documented or the resulting retain-until timestamp is read from an object. No object was uploaded to measure that timestamp.

## Key design, not an account read-back

`assetscore-sec-archive-upload` and `assetscore-sec-archive-restore` were not found, because no key list could be read. Their existence, key IDs, bucket restrictions, capabilities, and expirations are UNKNOWN.

From the application-key capabilities page updated 2025-10-08, `writeFiles` includes `b2_hide_file`. An upload key that has `writeFiles` can hide a file name. It must not be described as strictly append-only. Whether this account's upload key has `writeFiles` is UNKNOWN.

## Risk checks

| Question | Result |
| --- | --- |
| Can the upload key hide an object name? | UNKNOWN. The capability exists on any key that has `writeFiles`. This key was not read. |
| Can either key delete an object version? | UNKNOWN. |
| Can either key bypass Compliance retention? | UNKNOWN. `bypassGovernance` does not bypass Compliance on the documented product. This account's keys were not read. |
| Can either key change bucket retention defaults? | UNKNOWN. That action requires `writeBucketRetentions`. |
| Can either key change lifecycle rules? | UNKNOWN. That action requires `writeBuckets`, which a bucket-restricted key is not allowed to hold. |
| Can the restore key write or hide files? | UNKNOWN. |
| Can a lifecycle rule hide or delete a locked version after retention expires? | The lifecycle page, updated 2026-02-05, says a locked version is not deleted while Object Lock applies. After retention expires, a hide or delete rule can act. This bucket's rules were not read. |
| Are all 65 parts protected by default retention if uploaded now? | UNKNOWN. Default retention applies only to uploads after it is saved, and only when a mode and period are set. No parts were uploaded. |
| Can a new version obscure the intended archive version? | Product behavior: a later upload of the same name becomes the version returned by name, while older versions remain. Whether versioning is on for this bucket was not read. B2's versioning page says buckets are versioned by default. |
| Can exact versions be retrieved by version id? | The download-by-id API exists. No version was stored or retrieved. |

## What to collect

Place a read-only application key in the user environment as `B2_APPLICATION_KEY_ID` and `B2_APPLICATION_KEY`, outside the repository. Do not paste either value into chat. The narrowest key that can answer this audit is restricted to `assetscore-sec-fact-archive-1` and has only `listBuckets`, `readBucketRetentions`, and `listKeys`. `listKeys` returns key names, key IDs, bucket restrictions, capabilities, and expiration. It does not return the secret.

If that key is not available, copy these non-secret fields from the B2 console:

- Bucket name and bucket ID.
- Bucket type, `allPrivate` or `allPublic`.
- `fileLockConfiguration.isFileLockEnabled`.
- `defaultRetention.mode`.
- `defaultRetention.period.duration` and `period.unit`.
- Every lifecycle rule: `fileNamePrefix`, `daysFromUploadingToHiding`, `daysFromHidingToDeleting`, and `daysFromStartingToCancelingUnfinishedLargeFiles`.
- For each of `assetscore-sec-archive-upload` and `assetscore-sec-archive-restore`: key name, application key ID, bucket ID, name prefix, capabilities, and expiration. Omit the secret.

A successful read-back still does not authorize an upload.
