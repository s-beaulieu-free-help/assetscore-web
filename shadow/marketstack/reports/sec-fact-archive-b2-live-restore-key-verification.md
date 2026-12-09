# Live restore-key verification

UTC start: 2026-12-05T03:09:29Z
UTC completion: 2026-12-05T03:09:29Z

No Backblaze request was sent.

## Preflight

The V4 preflight passed. The script is `scripts/sec-fact-archive-b2-verify-v4-proposal.py`. Its independent review is present. Every HTTP path uses the redirect-rejecting transport. TLS verification was not weakened. No upload, hide, delete, configuration, or key-management operation is reachable. V4 was not modified.

## Stop condition

The restore key was not presented. `B2_APPLICATION_KEY_ID` and `B2_APPLICATION_KEY` are unset in the process, user, and machine environments. No restore-key variable was set. No earlier run had produced a credential to reuse, and none was switched in. No endpoint was contacted.

## Checks

| Check | Result |
| --- | --- |
| Authorization | UNKNOWN |
| Presented role | Restore key, not presented |
| Bucket restriction | UNKNOWN |
| Prefix restriction | UNKNOWN |
| Expiration | UNKNOWN |
| Capabilities | UNKNOWN |
| Unexpected capabilities | UNKNOWN |
| Key name | UNKNOWN |
| Key ID | UNKNOWN |

## Operations

None. No object was downloaded.

## Confirmation

No write operation occurred. No object was transferred. The local archive was not opened. No credential, token, or authorization header was printed or saved.
