# X5.35 production migration baseline

Production has no Supabase migration history: the `supabase_migrations` schema does not exist. This document records the object-level baseline that the X5.35 release builds on. It is evidence that production objects match the repository. It is not a migration record, and none was created.

## What cannot be established

The following cannot be established for any migration below: when it was applied, by whom, by which tool, in which order, or whether it was applied from the file rather than by equivalent SQL.

`public.x528_migration_ledger` has two rows, X5.27 and X5.28, both stamped `2026-12-20 02:55:32.731039+00`. The X5.28 migration writes those rows itself. They are not migration-tool records and do not date X5.27.

No migration-history table, record or timestamp may be created to fill this gap.

## Baseline files

SHA-256 of the repository files, with LF line endings as stored in git.

| Version | File | SHA-256 | Baseline |
|---|---|---|---|
| 20261126090000 | `20261126090000_score_snapshots.sql` | `5CCD8BA48CA3FB64F3E33A4F6C28371B721EB4DF8CAB1AF2670A6DE949A5B16C` | prerequisite object only |
| 20261202210000 | `20261202210000_validated_market_data.sql` | `F03048764454D81D12D3333AB335DFF9D9B972D7F2AD997E29D2AF1F0C109F63` | prerequisite object only |
| 20261219010000 | `20261219010000_sec_ticker_ingest_identity.sql` | `2624D1EF937797ABD49CD1D330BDAA54C0EE01D72F643DD5B94B64C825D49F7C` | exact |
| 20261219200000 | `20261219200000_x527_distributed_coordination.sql` (X5.27) | `729AA606B4E86433DBCBB3C1317F6E220E4F7A92FE2879F9A83FF3F4F1B40E1E` | exact |
| 20261219210000 | `20261219210000_x528_billing_period.sql` (X5.28) | `E270ADD6CDA0D10C4869AEA5296B87338F60BD09BF072D6E57E00CE73D5424FF` | exact |
| 20261220100000 | `20261220100000_x532_portfolio_history_job.sql` (X5.32) | `DB51C7A7BE202A01A42B5B7E0E59C6A8122AB4839813C4F596E494B3EA2D10AA` | exact |

The X5.32 file is restored byte-for-byte from branch `cursor/x5-32-release`, commit `9c3d6c22f4179be397757b3e18a7f7fc43a34769`, blob `cbf58b00d91658140816b53352f55881682bef0d`. Its SHA-256 equals the SHA-256 recorded when X5.32 was applied to production.

## Production comparison

Recorded from the read-only `x535_migration_state_evidence.sql` run in production as `postgres`. The body md5 is `md5(regexp_replace(btrim(prosrc), '\s+', ' ', 'g'))`.

- **20261219010000.** All 6 objects match: role `sec_ticker_ingest` (login, connection limit 2, no other attributes); `upsert_sec_ticker_facts(text,jsonb)` md5 `349a71353c0e3f991c622ce6650e4e82` and `sec_ticker_ingest_approved_ticker()` md5 `2bc96347e645bb942b1987608b755e09`, both SECURITY DEFINER, `search_path ""`, owner `postgres`, EXECUTE held only by `sec_ticker_ingest`; the `sec_ticker_ingest` SELECT grant on `sec_statement_facts`; policy `sec_statement_facts_ticker_ingest_select`. Tables `sec_ticker_ingest_authz` and `sec_ticker_ingest_keys` are owned by `postgres`, have row level security on, and have postgres-only ACLs.
- **X5.27.** All 10 functions match by body md5, SECURITY DEFINER and `search_path ""`, owned by `postgres`; none is executable by PUBLIC, `anon` or `authenticated`. Its 5 tables are present.
- **X5.28.** All 9 functions match on the same terms. Its 4 tables are present.
- **X5.32.** `portfolio_history_job_holdings()` `bc6be72c1e4c35dd22c37e0cc91077bd`, `portfolio_history_job_portfolios()` `08f38e27e4814418ab6c0a3c8227947a` and `publish_portfolio_history_snapshot(jsonb,jsonb)` `a24fc1ba64c4d63b0192190ee95a7339` match: SECURITY DEFINER, `search_path=pg_catalog`, owner `postgres`, EXECUTE held only by `service_role`.

The per-function md5 values for X5.27 and X5.28 are pinned in `x535_migration_precheck.sql` (`baseline_functions`). For those functions the recorded ACL comparison is "EXECUTE held by `service_role` or the owner only"; individual grantee lists were not recorded separately.

## Confirmed prerequisite objects

- `public.sec_statement_facts` and `public.score_snapshots` exist. Their definitions are not pinned, so 20261126090000 and 20261202210000 are prerequisites by object presence only, not exact matches.
- Roles `anon`, `authenticated`, `service_role` and `sec_ticker_ingest` exist.
- `public.on_demand_cache_state` (X5.27) exists.

## How the precheck reports this

`x535_migration_precheck.sql` keeps four states apart:

| State | Meaning |
|---|---|
| BASELINE | No history exists, and every pinned object of the migration matches the repository. |
| MATCH | One object matches the repository. |
| UNVERIFIED | History is absent, or the migration has no pinned objects to compare. Not a blocker under this baseline. |
| NO-GO | A required object is missing or differs from the repository. |

MATCH and BASELINE compare objects only. They do not show that a file was executed, when, or in which order.

## Platform roles

Unauthorized direct or indirect writes to `sec_statement_facts` remain prohibited. The two identified Supabase platform roles, `supabase_read_only_user` and `supabase_etl_admin`, retain broad read access through `pg_read_all_data`, including the authorization configuration (`sec_ticker_ingest_authz`, `sec_ticker_ingest_keys`, `sec_ticker_metric_authz`, `sec_ticker_metric_keys`). Both roles have BYPASSRLS, so row level security hides nothing from them. The authorization configuration is not confidential from every database role. No role's memberships, attributes or ACLs are changed by the release.

## Deployment method

`supabase db push` is unsafe for this project and must not be used:

- With no migration history, it would treat every migration as unapplied, including the hosted reconcile migrations that production already contains.
- In the main checkout, the untracked file `supabase/migrations/20261219010000_sec_ticker_ingest_identity.revoke.sql` (SHA-256 `7375CE15992DEADB13BD954741499750DAA8DEF9EB177820345DA67C26EBB95D`) matches the migration file-name pattern. If pushed, it would disable every `sec_ticker_ingest_authz` row, revoke the ingest role's EXECUTE and SELECT, drop its read policy and set `sec_ticker_ingest` to NOLOGIN. It is a manual revocation script and belongs in `supabase/manual`.

The X5.35 migrations are applied individually, in version order, after the read-only precheck and with separate authorization.
