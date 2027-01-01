# market_data_scoring_read credential activation

This step is not authorized by the installation preparation. Run it only after a separate explicit owner authorization that names credential activation.

The installation SQL creates `market_data_scoring_read` as `NOLOGIN` and does not set a password. The intended operating attributes after that later step are `LOGIN`, `NOINHERIT`, no superuser, and no bypass RLS.

## Safe owner-controlled method

1. Generate a new password locally in a password manager. Do not reuse the `canonical_scoring_read`, `sec_ticker_ingest`, `service_role`, or `postgres` password.
2. Open a local `psql` session as the production administrator. Do not paste the password into chat, tickets, SQL files, repository files, or application logs.
3. Set the password with the interactive prompt, which does not echo or store the password in SQL text:

```text
\password market_data_scoring_read
```

4. Enable login in a separate statement that contains no secret:

```sql
alter role market_data_scoring_read login;
```

5. Confirm the role can log in, then store the connection string only in the owner-controlled production secret store. The future C2 market-data reader requires a Postgres URL for `market_data_scoring_read` and the approved CA path. Do not use `SUPABASE_SERVICE_ROLE_KEY`, `sec_ticker_ingest`, `canonical_scoring_read`, or the `postgres` password for market-data scoring reads.

## Connection requirements

- Host: `aws-1-us-east-2.pooler.supabase.com`
- Port: `5432`
- Database: `postgres`
- Username: `market_data_scoring_read.egmjrygfanjnsfldzmsy`
- TLS: required, `rejectUnauthorized: true`, hostname verification, approved CA `prod-ca-2021.crt`
- Connection timeout: 5 seconds
- Statement and query timeout: 5 seconds
- Session: `default_transaction_read_only = on`

## Do not

- Generate, print, store, commit, or log the password in this repository.
- Put the password in `docs/m5-optimization-phase12/market-data-scoring-read-role-proposal.sql`.
- Use the Supabase SQL editor to set the role password with an inline secret. Editor history can retain the secret.
- Enable `LOGIN` before the password is set.
- Grant `market_data_scoring_read` to `authenticator`, `anon`, `authenticated`, `service_role`, `canonical_scoring_read`, or any other existing role.
- Expand `canonical_scoring_read` to the market tables.
