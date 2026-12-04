# Hosted security audit

The hosted privilege catalog was not read. This workspace has no database login. `DATABASE_URL`, `SUPABASE_DB_URL`, `POSTGRES_URL`, `DIRECT_URL`, `SUPABASE_ACCESS_TOKEN`, and `PGPASSWORD` are unset. The API keys open PostgREST. They do not open a session that can `SELECT` from `pg_catalog`, `pg_class`, `pg_policy`, or `information_schema.role_table_grants`.

The missing permission is `CONNECT` as a role that can read those catalogs. No grant was changed to obtain it.

HTTP responses are not rows in this matrix. An anonymous denial, a service-role count, and an `OPTIONS` method list do not say whether a privilege exists, whether RLS is on, or whether the table owner bypasses RLS.

## Hosted matrix

Every cell is UNKNOWN. The same gap applies to `anon`, `authenticated`, `service_role`, the table owner, and any custom role, for `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `REFERENCES`, and `TRIGGER`, on all five tables, and for schema `USAGE` and `CREATE` on `public`.

| Object | RLS enabled | RLS forced | Policies | Owner | Grants |
| --- | --- | --- | --- | --- | --- |
| `sec_fact_observations` | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| `sec_fact_decisions` | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| `sec_fact_selections` | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| `sec_fact_conflicts` | UNKNOWN. The table is not visible through PostgREST. | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| `sec_statement_facts` | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |

`USING` and `WITH CHECK` expressions were not read because `pg_policy` was not readable.

## Four different outcomes

These are definitions, not hosted measurements.

- A missing SQL privilege fails with `42501` before a policy runs. The role never reaches the row.
- RLS with a grant and no matching policy returns no rows for `SELECT`. It does not by itself prove the grant is missing. `INSERT` and `UPDATE` fail with a row-level security error when no `WITH CHECK` expression accepts the row.
- `service_role` on Supabase is expected to have `BYPASSRLS`. Bypass skips policies. It does not skip a missing table grant. A successful service-role read can mean the role has `SELECT` and bypasses RLS. It does not show the policy text.
- The table owner bypasses RLS unless `FORCE ROW LEVEL SECURITY` is on. Ownership was not read, so owner bypass on the host is UNKNOWN.

An anonymous `SELECT` denial does not prove that RLS is what protects the data.

## Disposable target, not the host

After the unapplied reconciliation ran on disposable PostgreSQL 17.12, the new tables were owned by `postgres`, RLS was enabled, RLS was not forced, and `pg_policy` had no rows. `service_role` had `SELECT` and `INSERT` only. `anon` and `authenticated` had no table privileges. The owner retained every table privilege, which is normal, and the append-only triggers still reject `UPDATE` and `DELETE` for the owner. `public` has `USAGE` and not `CREATE` in that disposable database. None of those rows were read from Supabase.
