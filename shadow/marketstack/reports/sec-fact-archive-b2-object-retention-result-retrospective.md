# B2 Object Retention Verification — Retrospective Evidence Note

## Evidence classification

RETROSPECTIVE NOTE — created 2026-12-09.

This note consolidates evidence from:
- The PowerShell PSReadLine command history.
- The recorded verification output in the ChatGPT conversation history.

It is not a contemporaneous execution log or a raw Backblaze API response.

## Invocation evidence

The PowerShell command history contains these invocations:

- Line 103: python scripts/sec-fact-archive-b2-verify-object-retention-proposal.py
- Line 174: python scripts/sec-fact-archive-b2-verify-object-retention-proposal.py

The history also contains a `$LASTEXITCODE` command at line 105, following the earlier invocation. The actual exit-code value was not preserved in the history excerpt reviewed.

Command history establishes that the command was entered. By itself, it does not establish successful completion or prove the output.

## Recorded verification result

The verification session recorded this output:

    LIMITATION — b2_list_file_versions does not provide an atomic snapshot.
    Concurrent bucket changes during pagination can affect completeness.
    This result is not a point-in-time snapshot.

    NO OBJECTS FOUND — per-object retention has not been verified.

## Interpretation

- The verifier reported no objects in the listing it completed.
- The listing was not an atomic snapshot. Concurrent bucket changes could affect completeness.
- Because no objects were found, no per-object retention settings were verified.
- This result does not establish that archive objects exist in Backblaze.
- This result does not establish external durability or successful archive upload.
- Bucket-level default retention is not proof of per-object retention.

## Scope and limitations

This note records a previously completed read-only verification as represented in the recorded session.

The exact execution timestamp, raw API response, contemporaneous saved output, and verified process exit code were not located.

The result is therefore attributed to the recorded verification session and corroborated by command history. It is not represented as independently preserved provider-side evidence.

## Security and operational conclusion

EXTERNAL DURABILITY: NO-GO.

LIVE UPLOAD: NOT AUTHORIZED.

PER-OBJECT RETENTION: NOT VERIFIED.

No upload, download, delete, hide, retention change, lifecycle change, or Object Lock change is documented by this verification result.

## Provenance

Command history: PSReadLine ConsoleHost_history.txt, lines 103 and 174.

Recorded result: ChatGPT conversation history.

Note created: 2026-12-09.

Classification: retrospective evidence; not a substitute for raw execution logs or provider-side records.
