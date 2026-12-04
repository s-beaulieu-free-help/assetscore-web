# Hosted permissions

Anonymous clients cannot read the SEC fact tables. That was measured. The rest of the privilege set was not, because reading it needs SQL and testing `INSERT`, `UPDATE`, or `DELETE` would write.

| Role | Table | Request | Result |
| --- | --- | --- | --- |
| service role | `sec_fact_observations` | `SELECT` count | HTTP 200, `*/0` |
| service role | `sec_fact_decisions` | `SELECT` count | HTTP 200, `*/0` |
| service role | `sec_fact_selections` | `SELECT` count | HTTP 200, `*/0` |
| service role | `sec_statement_facts` | `SELECT` count | HTTP 206, `*/218905` |
| anon | all four tables | `SELECT` count | HTTP 401, body SQLSTATE `42501` permission denied |

The `42501` hint names a missing `GRANT SELECT`. A missing grant fails before a row-level policy is asked to return rows. This result does not show whether RLS is enabled, forced, or has policies. An earlier anonymous call that returned `UNAUTHORIZED_INVALID_API_KEY_TYPE` was a rejected key type. This call used the anonymous key and reached the privilege check.

`OPTIONS` returned `GET, HEAD, POST, OPTIONS` for both the service role and the anonymous role. PostgREST publishes that method list from the exposed schema. It is not evidence that the anonymous role can insert.

Service-role `INSERT`, `UPDATE`, and `DELETE` were not attempted. The first proposal granted `UPDATE` on selections. If that grant is still present, append-only history can be overwritten. The V4 target grants `SELECT` and `INSERT` only, enables RLS, creates no policy, and leaves `FORCE ROW LEVEL SECURITY` off. `service_role` is expected to bypass RLS. Those target grants were checked on disposable PostgreSQL, not on the host.

Ownership is unknown. A table owner bypasses RLS unless it is forced.
