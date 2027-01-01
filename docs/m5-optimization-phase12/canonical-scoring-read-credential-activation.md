# canonical_scoring_read credential activation

This step is not authorized by the installation preparation. Run it only after a separate explicit owner authorization that names credential activation.

The installation SQL creates `canonical_scoring_read` as `NOLOGIN` and does not set a password.

## Safe owner-controlled method

1. Generate a new password locally in a password manager. Do not reuse the `sec_ticker_ingest` password or the `postgres` password.
2. Open a local `psql` session as the production administrator. Do not paste the password into chat, tickets, SQL files, repository files, or application logs.
3. Set the password with the interactive prompt, which does not echo or store the password in SQL text:

```text
\password canonical_scoring_read
```

4. Enable login in a separate statement that contains no secret:

```sql
alter role canonical_scoring_read login;
```

5. Confirm the role can log in, then store the connection string only in the owner-controlled production secret store. The scoring adapter requires a Postgres URL in `ASSETSCORE_EVIDENCE_DATABASE_URL` and the approved CA path in `ASSETSCORE_EVIDENCE_DATABASE_SSL_CA`. Do not use `SUPABASE_SERVICE_ROLE_KEY`, `sec_ticker_ingest`, or the `postgres` password for scoring reads.

## Do not

- Generate, print, store, commit, or log the password in this repository.
- Put the password in `docs/m5-optimization-phase12/canonical-scoring-read-role-proposal.sql`.
- Use the Supabase SQL editor to set the role password with an inline secret. Editor history can retain the secret.
- Enable `LOGIN` before the password is set.
- Grant `canonical_scoring_read` to `authenticator`, `anon`, `authenticated`, `service_role`, or any other existing role.
