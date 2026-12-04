# Hosted compatibility and schema

PostgreSQL compatibility is a blocker. The hosted major version was not established.

`select version()` was not run. The available key has no SQL channel. `POST /rest/v1/rpc/version` returned 404 `PGRST202` because there is no such function. The OpenAPI document returned `info.version` `14.18` and `info.title` `standard public schema`. That string is the only version text in the response. It is not a `version()` result, so it is not used as the production version. The local checks ran on PostgreSQL 17.6. PostgreSQL 14.18 binaries are present on disk and were not used, because matching them to production would assume the unverified string.

## What the API showed

| Object | Result |
| --- | --- |
| `sec_fact_observations` | Present, `*/0`. Columns are the first proposal: no `fingerprint`, no `dimensions`. |
| `sec_fact_decisions` | Present, `*/0`. |
| `sec_fact_selections` | Present, `*/0`. |
| `sec_fact_conflicts` | HTTP 404 |
| `sec_statement_facts` | `*/218905` |
| `raw_price_bars` | `*/1215510` |
| `normalized_price_bars` | `*/1215510` |
| `latest_prices` | `*/517` |
| `corporate_actions` | `*/1475` |
| `ingestion_runs` | `*/4` |
| `normalization_decisions` | `*/2950` |

The API does not expose indexes, check constraints, triggers, policies, grants, or ownership. Those remain unknown. The reconciliation file aborts unless they match the first proposal's allowlist. That abort has not been run on the host.

The server header was `cloudflare`. Extensions, statement timeout, and `pg_cron` were not visible.

## Reconciliation

The hosted tables are still the empty three-table shape. The V4 file is not an upgrade of that shape. `20261203175900_sec_fact_hosted_reconcile.sql` is prepared and was tested earlier on disposable PostgreSQL 17.6. It was not applied here, and it was not run on a database whose version is known to match production.

No migration was executed against Supabase.
