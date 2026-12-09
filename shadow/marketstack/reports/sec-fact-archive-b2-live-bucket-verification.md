# Live bucket verification

UTC start: 2026-12-05T03:09:29Z
UTC completion: 2026-12-05T03:09:29Z

No Backblaze request was sent.

## Preflight

| Check | Result |
| --- | --- |
| Script | `scripts/sec-fact-archive-b2-verify-v4-proposal.py` |
| Independent review present | Yes |
| Redirect-rejecting transport on every HTTP call | Yes |
| No `urlopen` and no second HTTP client | Yes |
| TLS verification left at the standard-library default | Yes |
| Upload, hide, delete, configuration, and key-management operations unreachable | Yes |
| Versioning request fixed to the Backblaze S3 host and `versioning=` | Yes |
| V4 modified | No |

Preflight passed. The live call then stopped.

## Stop condition

The bucket verification key was not presented. `B2_APPLICATION_KEY_ID` and `B2_APPLICATION_KEY` are unset in the process, user, and machine environments. No other bucket-key variable was set. No endpoint was contacted.

`b2_get_bucket_retention` is not an operation in V4. It was not added and was not called. Retention would have been read from `b2_list_buckets` only after authorization.

## Checks

| Check | Result |
| --- | --- |
| Authorization | UNKNOWN |
| Presented role | Bucket verification key, not presented |
| Bucket restriction | UNKNOWN |
| Capabilities | UNKNOWN |
| Prefix restriction | UNKNOWN |
| Expiration | UNKNOWN |
| Unexpected capabilities | UNKNOWN |
| Bucket name and ID | UNKNOWN |
| Privacy | UNKNOWN |
| Object Lock | UNKNOWN |
| Default retention mode | UNKNOWN |
| Default retention duration | UNKNOWN |
| Versioning | UNKNOWN |
| Key name | UNKNOWN |
| Key ID | UNKNOWN |

## Operations

None.

## Confirmation

No write operation occurred. No object was transferred. The local archive was not opened. No credential, token, or authorization header was printed or saved.
