# Debt mapping review

The current debt rule was not changed. All 89 class A mappings still reproduce the published ratio. None of the 89 changed concept, period, unit, or value.

Investigated companies are the 293 definition mismatches, the 105 unavailable ratios, and the 31 negative-equity companies.

| Outcome | Companies | Meaning |
| --- | ---: | --- |
| ALTERNATIVE_TAG_EQUIVALENT | 3 | A non-lease debt total was present and the current rule selected nothing. Not activated. |
| DEFINITION_MISMATCH | 297 | The filing's debt carrying amounts do not reproduce the published ratio. |
| INSUFFICIENT_EVIDENCE | 87 | Another period or another debt assembly is closer. It was not adopted. |
| NO_ACCEPTED_VALUE | 42 | 31 negative-equity companies, plus 11 with no debt carrying amount on the equity date. |
| EXACT_EQUIVALENT among the investigated set | 0 | The reproducible cases are the separate group of 89. |
| PERIOD_OR_FILING_ERROR | 0 | No selected fact was on a different date from equity. |
| UNIT_OR_CURRENCY_ERROR | 0 | No selected debt fact was in a different unit from equity. |

By the original class:

- Class B: 210 definition mismatches and 83 cases with insufficient evidence.
- Class C: 87 definition mismatches, 11 with no debt fact, 4 with insufficient evidence, and 3 proposed tag additions.
- Class D: all 31 remain negative equity. The ratio is not used. The sample Financial Health score is still 40.

## Proposed additions

These three are documented only. `calculateMetrics` still returns no debt ratio for them.

- PayPal (PYPL). No long-term debt total was selected. `LongTermDebtNoncurrent` is 9,987,000,000 on 2025-12-31, equity is 20,256,000,000, and the ratio is 0.49303909952606634, the same as the published ratio. Accession `0001633917-26-000024`, filed 2026-02-03, USD. No current-portion tag is on that date. The lease facts are separate and were not used.
- Progressive (PGR). `DebtLongtermAndShorttermCombinedAmount` is 6,897,000,000 against equity of 30,323,000,000. The ratio is 0.2274511097186954, the same as published. Accession `0000080661-26-000086`, 2025-12-31, USD. There is no `LongTermDebt` tag.
- Travelers (TRV). The same combined-debt tag is 9,267,000,000 against equity of 32,894,000,000. The ratio is 0.2817231105976774, the same as published. Accession `0000086312-26-000065`, 2025-12-31, USD. There is no `LongTermDebt` tag.

## What was not adopted

Eighty-two companies have an earlier year whose debt and equity pair is closer to the published ratio. The latest year was kept. An older year was not chosen in order to force a match.

Five companies have a second non-lease total that is closer than the total already selected: ADI, BF-B, CEG, IEX, and LIN. Both totals are interest-bearing debt assemblies. The closer one was not substituted.

Lease-inclusive tags and total liabilities were not accepted, including where a lease-inclusive total is numerically closer. Company-facts extension taxonomies did not contain an additional debt total. Company facts do not include every footnote dimension, so a subsidiary-only amount in the filing HTML would not appear here. None was inferred.

The tags most often present on an unresolved mismatch are `LongTermDebtNoncurrent+LongTermDebtCurrent` (122), no debt fact (91), and `LongTermDebt` (85). Those counts are the concept the current rule already uses. They are not unused tags.
