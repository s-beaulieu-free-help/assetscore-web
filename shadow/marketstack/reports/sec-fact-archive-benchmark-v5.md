# SEC fact archive benchmark

The archive is the external half of the hybrid design. It was built from the 515 cached company-facts files. It was not uploaded anywhere, and it was not written to Supabase.

| Measure | Result | Basis |
| --- | ---: | --- |
| Files | 515 | Counted |
| Raw JSON | 1,955,387,171 bytes | Sum of file sizes |
| Numeric facts | 12,975,582 | `us-gaap`, `ifrs-full`, and `dei` rows with a numeric value and an end date |
| Distinct identities | 12,975,582 | Same canonical identity as the V4 hash |
| Conflicting fingerprints | 0 | Same identity never carried two values in this extract |
| Scoring-concept facts | 1,117,493 | Score, health, and approved-debt concepts |
| Full Parquet, zstd | 954,266,999 bytes | Measured file sizes |
| Scoring Parquet, zstd | 84,287,811 bytes | Measured file size |
| Elapsed read and write | 337.6 seconds | One local pass |
| Archive SHA-256 | `ce10a68837e698e9e998fd47e691eaaded6616e08ce8a29b267a65d33bc0e1d7` | Hash of the part files in name order |
| Filtered read of one fact | 222 ms, 1 row | First part only, predicate on CIK, concept, and period end |
| Restored fingerprint | Matches the source row | Compared after the filtered read |
| Interrupted part | Removed | A partial file was written and deleted before the finished parts were kept |

The earlier raw count of 13,024,252 includes rows this pass skipped: facts without a numeric value or an end date, and taxonomies other than the three used by the extractor. The Postgres 5.16 GB figure remains the storage measurement for 13,024,252 synthetic rows. The Parquet figure is the real numeric extract, not a second copy of that synthetic table.

Facts by filing year, measured:

| Year | Facts | Year | Facts |
| --- | ---: | --- | ---: |
| 2009 | 108,471 | 2018 | 779,126 |
| 2010 | 344,454 | 2019 | 846,594 |
| 2011 | 588,132 | 2020 | 848,521 |
| 2012 | 695,221 | 2021 | 830,431 |
| 2013 | 731,786 | 2022 | 826,980 |
| 2014 | 739,282 | 2023 | 832,656 |
| 2015 | 755,631 | 2024 | 839,841 |
| 2016 | 764,324 | 2025 | 857,654 |
| 2017 | 762,385 | 2026 through the cache | 824,093 |

2025 is the planning year: 857,654 numeric facts. At the measured Postgres density that is about 0.33 GB of observations per year.

The Parquet lookup is a sequential part read with a filter. It is not a substitute for the indexed Postgres lookup, which was about 0.2 ms at 13 million synthetic rows. The archive is for retention and restore. Current scoring reads stay in Postgres.

An incremental load is a new part file. The benchmark wrote 200,000-row parts. A failed part is discarded; completed parts stay. That is the recovery rule. It was exercised by writing one partial file and removing it before the final parts were kept.
