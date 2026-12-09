# B2 Compliance retention research

Research only. No account was opened, no bucket or key was created, and no archive object was uploaded. Pages were read on 2026-12-05.

## Executive verdict

**NOT READY.**

No official page establishes that 1,825 days, 1,826 days, 1,827 days, or `unit: "years"` with `duration: 5` is five calendar years. 1,827 days is not approved as that guarantee.

## Five calendar years

Default retention accepts both units. The Native API guide says the period is a positive integer `duration` and a `unit` of `"days"` or `"years"`, and `mode` is `"compliance"` or `"governance"`.

Source: https://www.backblaze.com/docs/cloud-storage-enable-object-lock-with-the-native-api (updated 2023-06-28)

The product page states a separate limit: "The number of days that Object Lock is supported is between one and 3,000 days." It does not say that a year unit is converted to days, and it does not say whether `duration: 5` with `unit: "years"` counts as 1,825 days, 1,826 days, or a civil date five years later.

Source: https://www.backblaze.com/docs/cloud-storage-object-lock (updated 2023-11-22)

Retention from a bucket default uses the upload time. The same Native API guide says: "If you customize the upload timestamp, then the Object Lock retention calculation (for retention set via the bucket default retention) will be based on the customized upload timestamp. Otherwise, this calculation will be based on the current date and time." It does not mention object creation as a third clock. It does not say how a year is added, and it does not mention February 29.

An object uploaded immediately before a leap day and one uploaded immediately after it are therefore **UNKNOWN** relative to each other. Nothing on these pages says that either object remains protected for five complete calendar years.

Civil arithmetic, which is not a Backblaze rule: the span from a date to the same date five years later is 1,826 days when that span contains one 29 February and 1,827 days when it contains two. From 2026-12-05 to 2031-12-05 contains only 2028-02-29, so it is 1,826 days. From 2027-03-01 to 2032-03-01 contains 2028-02-29 and 2032-02-29, so it is 1,827 days. 1,825 days is five blocks of 365 and is short of every span that includes a leap day. 1,826 days is short of a span that includes two. 1,827 days is the smallest whole number that covers both of those spans if, and only if, one configured day is one civil day. The documentation does not say that a configured day is 24 hours or 86,400,000 milliseconds.

| Setting | What the documentation establishes |
| --- | --- |
| 1,825 days | A positive day count inside 1–3,000. Not five calendar years. |
| 1,826 days | A positive day count inside 1–3,000. Not a guarantee for every start date. |
| 1,827 days | A positive day count inside 1–3,000. Not documented as five calendar years. |
| `duration: 5`, `unit: "years"` | An accepted API shape. The example on the guide uses `duration: 2` and `unit: "years"`. The leap-day rule is UNKNOWN. |

## Compliance and irreversibility

Object Lock can be enabled at bucket creation or later. Default retention is narrower. The product page says: "You must enable Object Lock when you create a bucket to configure default bucket retention settings." After enablement, `fileLockEnabled: false` is not accepted. The `b2_update_bucket` description says: "Once Object Lock is enabled on a bucket, it cannot be disabled."

`b2_create_bucket` takes `bucketType` `"allPrivate"` and `fileLockEnabled`. The default of that flag is `false`. Setting `true` requires `writeBucketRetentions`. The create schema retrieved here does not include `defaultRetention`. That object is a `b2_update_bucket` parameter. The update description says that if `defaultRetention` is specified, the existing default is replaced. If it is omitted, the setting is unchanged. Replacing it requires `writeBucketRetentions` and an Object Lock bucket.

Default retention and object retention are different. The product page says files uploaded or copied after the default is saved receive that default, and "Existing files in the bucket are not affected by updated default bucket retention settings." A later change, including `mode: null`, changes the default for later uploads. It does not remove a retention value already stored on a file. `mode: null` is the documented way to disable the default, not a way to unlock existing compliance objects.

Compliance on a file "cannot be removed by any user, but their retention dates can be extended." Governance can be modified or overridden with `bypassGovernance`. Shortening governance uses `b2_update_file_retention` with `bypassGovernance: true`. The guide does not offer that bypass for compliance. The FAQ says a date set on an existing file can extend a lock and cannot shorten it.

The FAQ answer to locking a file for too long is: "you need to close your Backblaze B2 account." The cancellation page then requires every file to be deleted before the B2 product is disabled. Compliance retention makes that delete fail until the retain-until time. The cancellation page does not say that locked objects can be deleted or that support will close an account that still holds them. Whether account closure succeeds while compliance objects remain is **UNKNOWN**. The documented user procedure cannot delete those objects early.

There is no extra Object Lock charge. The product page says normal storage charges still apply to the locked file. The pricing page says there is no minimum storage duration fee. The bytes can still remain stored, and undeletable, for the whole retention period.

## API operations and fields

Create the private bucket with Object Lock already on:

- `b2_create_bucket`
- `bucketName`: `assetscore-sec-fact-archive-1`
- `bucketType`: `"allPrivate"`
- `fileLockEnabled`: `true`
- Source: https://www.backblaze.com/apidocs/b2-create-bucket (retrieved 2026-12-05)

Set the default, in a later `b2_update_bucket`, only after that create:

- `defaultRetention.mode`: `"compliance"`
- `defaultRetention.period.duration`: a positive integer
- `defaultRetention.period.unit`: `"days"` or `"years"`
- Source: https://www.backblaze.com/apidocs/b2-update-bucket and the Native API guide above

Read the default back with `b2_list_buckets` and `readBucketRetentions`. The response field is `fileLockConfiguration`. When the key may read it, `isClientAuthorizedToRead` is `true` and `value` contains `isFileLockEnabled` plus `defaultRetention.mode`, `period.duration`, and `period.unit`. Without the capability, `value` is `null`.

Read one object's retention from a response that includes `fileRetention` when the key has `readFileRetentions`. The Native API guide names `b2_upload_file`, `b2_list_file_names`, `b2_list_file_versions`, and `b2_get_file_info` as calls whose responses include that field. List calls must be API `v2` or later. The upload response schema says `fileRetention` is omitted when the action is `"hide"` or `"folder"`, and otherwise contains `isClientAuthorizedToRead` and `value.mode` plus `value.retainUntilTimestamp`. The timestamp is milliseconds since midnight, 1970-01-01 UTC. The schema's example value is `mode: null`, so a field that is present can still say that no retention was stored. A non-null `mode` and a millisecond timestamp are the read-back that matters.

Source: https://www.backblaze.com/apidocs/b2-upload-file (retrieved 2026-12-05)

This resolves the earlier UNKNOWN about whether an upload response can carry retention. The upload schema includes `fileRetention` when `readFileRetentions` is present. It does not promise that a default-retention upload fills `mode` and `retainUntilTimestamp` with non-null values. That still has to be read.

V6 can check the bucket default on the bucket key: `readBucketRetentions` is part of that key, and `evaluate_retention` requires `mode` `"compliance"`. A `unit` of `"years"` is UNKNOWN in V6. A day count below 1,827 fails V6. V6 never reads `fileRetention` or `retainUntilTimestamp`. The upload key's `readFileRetentions` capability does not make V6 perform that read. A separate read-only check of each uploaded file's `fileRetention.value` is required. V6 is not that check.

Do not set a custom upload timestamp. The default-retention clock uses that timestamp when it is present.

## Recommended configuration

Use a private bucket, enable Object Lock in the create call, and leave lifecycle with no hide or delete rule. Set the default to Compliance. Do not use Governance.

Set the default period to 1,827 days. That is inside the documented 1–3,000 day range, and it is the smallest day count that covers a five-calendar-year span containing two leap days under ordinary civil arithmetic. It is not five calendar years until a file's `retainUntilTimestamp` says so.

After each upload, read `fileRetention.value` on the upload response. Accept the object only when `mode` is `"compliance"` and `retainUntilTimestamp` is at or after the upload instant plus five calendar years, computed as a civil date in UTC and then converted to milliseconds. If the timestamp is earlier, compliance can be extended with `b2_update_file_retention`. That call needs `writeFileRetentions`, which the V6 upload key does not have and should not have for ordinary uploads. Extension is a separate explicit step. If the timestamp is later than five calendar years, it cannot be shortened.

Do not configure `unit: "years"` as a substitute. Its leap-day behavior is undocumented. Do not start with 1,825 days and plan to notice later. A short compliance lock can be extended, but only after the timestamp is read. A long one cannot be reduced. The published remedy for a lock that is too long is closing the B2 account, and the published cancellation steps require deleting the files first. Those two instructions conflict for a compliance-locked object. An overly long period is a durable loss of the ability to delete the archive, not a harmless margin.

## Cost

Pricing page, retrieved 2026-12-05: https://www.backblaze.com/cloud-storage/pricing

The page says storage is "$6.95/TB/30-days", billed on byte-hours, and "First 10GB storage is always free." It also says there is no minimum file size or minimum storage duration fee, egress is free up to 3 times average monthly storage and then $0.01/GB, and Class A, B, and C calls are free for pay-as-you-go. Class D is $0.004 per 10,000 calls after 2,500 free calls per day. The page does not assign `b2_upload_file` to a class. Object Lock has no extra fee on the product page.

The archive is 954,266,999 bytes, about 0.954 GB. One copy, with no other B2 data and no routine downloads, is inside the stated 10 GB allowance. The storage estimate at these published rates is $0 for the month. The page does not define whether TB is 10^12 or 2^40 bytes. At $6.95 per 10^12 bytes per 30 days, this archive would be about $0.0066 per 30 days if it were not inside the free allowance. No B2 Overdrive plan and no annual commitment are part of this estimate. Support and migration add-ons are excluded. If the account later stores other data, these locked bytes remain in the byte-hour total for the whole retention period.

## Unresolved

- How `unit: "years"` uses leap days.
- Whether one configured day is 24 hours.
- Whether a default-retention upload always returns a non-null `retainUntilTimestamp`.
- Whether Backblaze will close an account that still contains compliance-locked objects.
- Which API class an upload call uses.

No bucket was created and no upload was authorized. External archive durability remains NO-GO.
