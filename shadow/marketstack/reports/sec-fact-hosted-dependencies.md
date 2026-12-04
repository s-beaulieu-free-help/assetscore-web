# SEC fact tables — dependencies

## Repository

No application page, library, or ingestion script reads or writes the four versioned fact tables.

| Location | Relationship |
| --- | --- |
| `src/` | No references |
| `scripts/ingest-sec.ts` | Writes `sec_statement_facts` only |
| `.github/workflows/publish-portfolio-history.yml` | No reference |
| `.github/workflows/publish-financial-news.yml` | No reference |
| `.github/workflows/publish-rankings.yml` | No reference |
| `supabase/migrations/20261203175900_sec_fact_hosted_reconcile.sql` | Prepared, unapplied reconciliation |
| `supabase/migrations/20261203180000_sec_fact_versions.sql` | V4 proposal. Aborts on the hosted column shape. Unapplied by this task. |
| `shadow/sec/fact-integrity*.ts` and the benchmark script | Tests and the local benchmark only |

## Hosted database

Verified through the read-only API:

- The REST surface exposes `/sec_fact_observations`, `/sec_fact_decisions`, and `/sec_fact_selections`.
- It does not expose `sec_fact_conflicts`.
- Decisions and selections declare a foreign key to `sec_fact_observations.source_id`.
- No other exposed table definition names these tables.

UNKNOWN, because there is no SQL channel:

- Views whose stored query mentions these tables.
- Functions other than the ones created with the first proposal.
- Foreign keys from tables that are not exposed through the API.
- Triggers, policies, and grants.
- Supabase scheduled jobs or `pg_cron` entries.
- The table owner.

The reconciliation checks those catalog items when it runs. A view, an outside foreign key, an extra index, an existing policy, or a grant to `anon` or `authenticated` makes it raise before it renames anything. That check has not been executed on the host.
