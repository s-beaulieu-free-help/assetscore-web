# SEC fact storage architecture

Architecture recommendation: **hybrid**. Full versioning of all 13,024,252 observations in Supabase does not leave a safe reserve on an 8 GB disk.

This is a recommendation for the design. It is not permission to apply the migration, backfill, or change ingestion.

| Architecture | Fits an 8 GB disk with a 30% reserve? | Keeps every numeric observation |
| --- | --- | --- |
| A. Full history in Supabase | No | Yes, until the disk fills |
| B. Scoring concepts only in Supabase | Yes | No. Facts outside the scoring concepts would exist only if something else stores them |
| C. Scoring history in Supabase, full history in a Parquet archive | Yes | Yes |

## What the 5.16 GB measurement contains

The V4 figure is `pg_database_size` after 13,024,252 synthetic observations: 5,156,727,955 bytes. It includes the observation heap, the primary key, and the lookup index. It includes 218,905 decision rows and empty selection and conflict tables. It does not include TOAST, because TOAST was 0 bytes on that table. It does not include WAL. It does not include the existing AssetScore tables.

The lookup index was present while that size was recorded. On the same cluster after the load, the lookup index is 107,872,256 bytes and the primary key is 1,633,009,664 bytes. Recreating the lookup index replaces that index. It does not add another 1.76 GB. The combined observation indexes in the 13,024,252-row snapshot were 1,760,460,800 bytes, and the lookup index is about 6% of that.

## A. Full history in Supabase

Measured observation relation at 13,024,252 rows: 5,076,303,872 bytes, which is 389.8 bytes per row including indexes.

Operator-reported current database: 1.04 GB. Adding the measured benchmark database gives 6.20 GB, 77% of 8 GB, before a decision row for every observation and before another year of filings.

A decision row was measured only for 218,905 decisions: 72,040,448 bytes, 329 bytes per row. Extending that rate to one decision for each of 12,975,582 numeric facts is about 4.27 GB. That extrapolation puts the database near 10.5 GB. It does not fit.

Recent filings are about 858,000 numeric facts in 2025. At the measured observation density that is 0.33 GB per year before decisions. Five years of observation growth on top of the 6.20 GB base reaches about 7.9 GB, 98% of the disk, with no decision backfill and no bloat.

The reserve used here is 30% free, so steady usage stays at or below 5.6 GB. Full history is already over that line. A backfill also needs temporary WAL. During the oversized V4 transaction the WAL directory reached about 1 GB, and that space is outside `pg_database_size`.

## B. Scoring concepts only

The company-facts cache has 1,117,493 numeric rows whose concept is one the score, the health inputs, or the approved debt mapping can use. At 389.8 bytes each, that is about 0.44 GB. One decision per such row is about 0.37 GB at the measured decision density. With the current 1.04 GB database, steady usage is about 1.8 GB. Five years of growth at the scoring share of new filings adds about 0.27 GB. The result stays near 2.1 GB, 26% of the disk.

That preserves amendments, conflicts, rejected and accepted decisions, and filing-date reconstruction for those concepts. It does not, by itself, keep the other 11.9 million numeric facts.

## C. Hybrid

Use architecture B inside Supabase. Keep the full numeric extract in zstd Parquet outside the database quota.

The Parquet archive of 12,975,582 numeric facts is 954,266,999 bytes, measured. Its SHA-256 was recorded. A one-row restore matched the source fingerprint. An interrupted partial file was removed before the finished parts were published. Duplicate identities in this extract: none. Conflicting fingerprints: none.

Supabase then holds the rows needed to score and to explain a score. The archive holds every other numeric fact and can restore one. Historical reconstruction for a scoring concept stays a Postgres lookup on `filed`. Reconstruction of a non-scoring concept is an archive read, which took 222 ms for one filtered part in the benchmark, much slower than the 0.2 ms Postgres lookup and still exact.

## Ingestion batches

The V4 load used one commit per multi-million-row tranche. Throughput fell from about 7,100 rows per second in the first million rows to 847 rows per second for the last 8,024,252 rows. A later 10,000-row commit size, while autovacuum was running, inserted at 278 rows per second. Backfill commits should be 2,000 to 10,000 rows. That keeps WAL near checkpoint size instead of letting one transaction hold a gigabyte of WAL. The 1,303 batches of 10,000 rows are a plan, not a measured hosted duration.

## Recommendation

Choose C. It is the smallest design that keeps every numeric observation and still leaves most of the 8 GB disk free. A is simpler, and it does not fit the reserve. B fits, and it drops the non-scoring facts unless the archive from C is kept.

Applying `20261203175900_sec_fact_hosted_reconcile.sql`, loading facts, or changing `scripts/ingest-sec.ts` still requires a separate authorization.
