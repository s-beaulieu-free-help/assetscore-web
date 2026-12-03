# SEC fundamental readiness tests

Run on 2026-12-03 with `npx tsx --test` across the existing suite and the shadow SEC tests.

Result: 147 tests, 147 passed, 0 failed.

The expected headline sample remains 66. The expected negative-equity Financial Health sample remains 40. No score expectation was changed.

| Check | Where it is locked |
| --- | --- |
| Annual revenue period selection | `shadow/sec/metrics.test.ts` chooses the current total and leaves a stale total unused |
| Quarterly revenue period selection | `discreteQuarters` keeps one quarter per period |
| Fourth-quarter calculation | Annual revenue minus the nine-month year-to-date fact equals 30, and the third quarter is not counted twice |
| Year-to-date versus a discrete quarter | The same fourth-quarter test keeps the reported third quarter and does not add the year-to-date total |
| Non-calendar fiscal year | Growth uses the May 31 fiscal end |
| Restated filings and the historical cutoff | A later amendment is marked restated. `factsAsOf` drops a filing dated 2026-12-15 when the cutoff is 2026-12-02 |
| Net income and revenue period alignment | Net income from the prior year does not produce a margin for the current revenue period |
| Current assets and current liabilities on the same date | Liabilities dated a year earlier do not produce a current ratio |
| Frozen 89-company debt mapping | `shadow/sec/debt-spec.test.ts` checks concept, period, unit, accession, and ratio. The audit report records 89 eligible mappings |
| Three rejected debt proposals | PayPal, Progressive, and Travelers stay rejected and inactive |
| Null for an unsupported metric | Missing debt, rejected debt, and an unsupported classification stay null rather than zero |
| Shares outstanding versus diluted weighted-average shares | Diluted shares are stored with an accepted value of null |
| Split-adjusted price consistency | `src/lib/corporate-actions.test.ts` applies each confirmed split once |
| Currency and unit conversion | Annual growth stays in one currency and uses the comparative column |
| Idempotent ingestion and last-known-good protection | `keep_newer_sec_fact` returns the existing row when the new value is null or the new filing is older |
| Historical snapshot preservation | The migration does not insert the replaced fact into a history table. A newer filing date replaces the stored row. This gap is reported, not changed |
| Headline regression sample | Unchanged inputs still score 66 |
| Negative-equity Financial Health sample | Unchanged inputs still score 40 |
| Universe size | The audit report has 518 companies and the company coverage file has 518 data rows |

No production source was switched. The debt specification was not activated.
