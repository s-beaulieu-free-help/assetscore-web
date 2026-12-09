# Live upload-key verification

UTC start: 2026-12-05T03:09:29Z
UTC completion: 2026-12-05T03:09:29Z

No Backblaze request was sent.

## Preflight

The V4 preflight passed. The script is `scripts/sec-fact-archive-b2-verify-v4-proposal.py`. Its independent review is present. Every HTTP path uses the redirect-rejecting transport. TLS verification was not weakened. No upload, hide, delete, configuration, or key-management operation is reachable. V4 was not modified.

## Stop condition

The upload key was not presented. `B2_APPLICATION_KEY_ID` and `B2_APPLICATION_KEY` are unset in the process, user, and machine environments. No upload-key variable was set. The bucket run had already stopped for the same reason, so this run did not reuse or switch to another credential. No endpoint was contacted.

## Checks

| Check | Result |
| --- | --- |
| Authorization | UNKNOWN |
| Presented role | Upload key, not presented |
| Bucket restriction | UNKNOWN |
| Prefix restriction | UNKNOWN |
| Expiration | UNKNOWN |
| Capabilities | UNKNOWN |
| `writeFiles` includes hide | Not observed. `writeFiles` includes `b2_hide_file` when that capability is present. It was not present because no key was authorized. |
| Unexpected capabilities | UNKNOWN |
| Key name | UNKNOWN |
| Key ID | UNKNOWN |

## Operations

None. No file was uploaded, hidden, or modified.

## Confirmation

No write operation occurred. No object was transferred. The local archive was not opened. No credential, token, or authorization header was printed or saved.
