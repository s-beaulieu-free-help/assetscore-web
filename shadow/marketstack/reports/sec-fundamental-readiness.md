# SEC fundamental readiness

Audit sec-fundamental-readiness-1. Universe 518. Filings after 2026-12-02 are excluded. Debt uses inactive specification sec-debt-mapping-1.

Companies with at least one unsupported or special-case input: 199.
Companies with at least one input that is not fully verified: 517.
Approved debt mappings: 89. Used by Financial Health: 75. Approved but the pillar is omitted: 14.

Annual revenue facts and quarterly revenue facts are counted separately.

Annual revenue available: 507. Quarterly revenue available: 490.

- annual_revenue_growth: verified 437, different 70, unsupported 11, special 0, not applicable 0. Readiness: Ready with limitations.
- quarterly_revenue_growth: verified 488, different 0, unsupported 30, special 0, not applicable 0. Readiness: Ready with limitations.
- net_margin: verified 381, different 30, unsupported 41, special 0, not applicable 66. Readiness: Ready with limitations.
- current_ratio: verified 398, different 26, unsupported 28, special 0, not applicable 66. Readiness: Ready with limitations.
- debt_to_equity: verified 75, different 337, unsupported 11, special 29, not applicable 66. Readiness: Blocked.
- shares_outstanding: verified 420, different 59, unsupported 39, special 0, not applicable 0. Readiness: Ready with limitations.
- market_cap: verified 23, different 451, unsupported 44, special 0, not applicable 0. Readiness: Ready with limitations.
- value_pe: verified 352, different 94, unsupported 72, special 0, not applicable 0. Readiness: Ready with limitations.

Input and pillar comparisons count a missing value separately from a different value. A matching pillar score is not a matching input.

Growth inputs match 437, differ 70, missing 11.
Margin inputs match 381, differ 30, missing 107.
Current-ratio inputs match 398, differ 26, missing 94.
Debt inputs match 89, differ 0, missing 429.
Value multiples match 352, differ 70, missing 96.
Fundamental headlines, without Momentum, match 28, differ 469, missing 21.
Headlines that keep the published Momentum pillar match 157, differ 361, missing 0.
Market cap: exact and current 23, share count older than 120 days 388, share count is not a single class 59, fresh but different 4.

The stored `sec_statement_facts` table was read and not rewritten. It holds 218,905 rows. 218,165 are valid. 740 are not valid, and all 740 have a null value. 40 rows have no accession and no filing date. The primary key is ticker, concept, period end, and method, so a later filing of the same key replaces the row. `keep_newer_sec_fact` keeps a valid value when a new write is null or older. It does not keep the replaced value in a history table, and a newer rejected value can replace an accepted value. A company checkpoint does not mean every metric is present.

Production scoring was not changed. `sec-debt-mapping-1` was not activated. No SEC value was filled from another data source. Missing values stayed null.
