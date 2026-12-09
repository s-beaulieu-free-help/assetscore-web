# Bucket retention read-back

`.env.local` is ignored by Git (`.gitignore` pattern `.env*`). Both `B2_APPLICATION_KEY_ID` and `B2_APPLICATION_KEY` were present. Their values were not printed.

## Verdict

**NOT VERIFIED.**

Authorization succeeded. The key is restricted to one bucket, and that bucket is `cf197e4966354449ac280b14`. Its capability set is broader than `listBuckets` and `readBucketRetentions`, so `b2_list_buckets` was not called. No retention field was read.

| Check | Result | Observed |
| --- | --- | --- |
| `isFileLockEnabled` is true | UNKNOWN | Not read |
| `defaultRetention.mode` is `compliance` | UNKNOWN | Not read |
| `defaultRetention.period.duration` is 1827 | UNKNOWN | Not read |
| `defaultRetention.period.unit` is `days` | UNKNOWN | Not read |
| Bucket ID matches | Permitted by the key. Not returned by a bucket read | |
| Bucket name is AssetScore | UNKNOWN | Not read |

The console values, including 1,827 days, were not treated as observations. A day count would not establish Compliance mode.

## Permission scope

Capabilities on the authorized key:

- `listAllBucketNames`
- `listBuckets`
- `listFiles`
- `readBucketEncryption`
- `readBucketLifecycleRules`
- `readBucketLogging`
- `readBucketNotifications`
- `readBucketReplications`
- `readBucketRetentions`
- `readBuckets`
- `readFileLegalHolds`
- `readFileRetentions`
- `readFiles`
- `shareFiles`

Bucket scope: one bucket, and the target ID is allowed. `namePrefix` is empty. No secret, key ID, or token is included here.

## Operations

| Operation | Outcome |
| --- | --- |
| `b2_authorize_account` | HTTP 200 |
| `b2_list_buckets` | Not sent |

No S3 endpoint was contacted. No bucket, key, or file was created or changed.

## Unknowns

Object Lock, retention mode, duration, unit, bucket name, and lifecycle were not returned. A key limited to `listBuckets` and `readBucketRetentions` on this bucket ID is what this read was written to accept. No upload is authorized. External archive durability remains NO-GO.
