import { annualSeries, annualSeriesInOneCurrency, conceptFacts, discreteQuarters, instantSeries, shareInstantSeries, type SecFact } from "./facts";
import { adjustPerShareValue, adjustShareCount, type ConfirmedSplit } from "../../src/lib/share-basis";

export type IndustryGroup = "general" | "bank" | "insurance" | "reit";

export type MetricResult = {
  metric: string;
  accepted: number | null;
  reported: number | null;
  unit: string | null;
  currency: string | null;
  start: string | null;
  end: string | null;
  filed: string | null;
  form: string | null;
  accession: string | null;
  taxonomy: string | null;
  concept: string | null;
  method: string;
  reliable: boolean;
  reason: string;
};

const TOTAL_REVENUE = [
  "Revenues",
  "SalesRevenueNet",
  "RevenueFromContractWithCustomerExcludingAssessedTax",
  "RevenueFromContractWithCustomerIncludingAssessedTax",
  "Revenue",
  "RevenuesNetOfInterestExpense",
  "RegulatedAndUnregulatedOperatingRevenue",
];
const REIT_REVENUE = [
  "Revenues",
  "RealEstateRevenueNet",
  "RevenueFromContractWithCustomerExcludingAssessedTax",
  "RevenueFromContractWithCustomerIncludingAssessedTax",
  "OperatingLeasesIncomeStatementLeaseRevenue",
  "OperatingLeaseLeaseIncome",
];
const EQUITY_CONCEPTS = [
  "StockholdersEquity",
  "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest",
  "Equity",
  "EquityAttributableToOwnersOfParent",
];
const DEBT_FALLBACKS = [
  "DebtAndCapitalLeaseObligations",
  "LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities",
  "Borrowings",
];

function daysBetween(left: string, right: string) {
  return Math.abs(Date.parse(`${left}T00:00:00Z`) - Date.parse(`${right}T00:00:00Z`)) / 86_400_000;
}

function currentPool(facts: SecFact[], names: string[]) {
  const series = names
    .map((name) => {
      const found = conceptFacts(facts, [name]);
      const rows = found ? annualSeriesInOneCurrency(found.facts) : [];
      return found && rows.length ? { ...found, rows } : null;
    })
    .filter((item): item is NonNullable<typeof item> => item != null);
  if (!series.length) return { newest: null as string | null, pool: [] as typeof series, series };
  const newest = series.map((item) => item.rows[0].latest.end).sort().at(-1) ?? null;
  const pool = series.filter((item) => newest != null && daysBetween(item.rows[0].latest.end, newest) <= 120);
  return { newest, pool, series };
}

function chooseRevenue(facts: SecFact[], group: IndustryGroup): { result: MetricResult; prior: MetricResult | null } {
  if (group === "bank") return bankRevenue(facts);
  const names = group === "reit" ? REIT_REVENUE : TOTAL_REVENUE;
  const partial = group === "reit" ? ["OperatingLeasesIncomeStatementLeaseRevenue"] : [];
  const chosen = selectRevenue(facts, names, partial);
  if (chosen) return chosen;
  if (group === "insurance") return componentOrTotal(facts, "insurance_revenue", ["PremiumsEarnedNet"], ["NetInvestmentIncome"], ["Revenues"]);
  return { result: empty("annual_revenue", "no annual revenue fact in the accepted concepts"), prior: null };
}

function selectRevenue(facts: SecFact[], names: string[], partialConcepts: string[]): { result: MetricResult; prior: MetricResult | null } | null {
  const { newest, pool, series } = currentPool(facts, names);
  if (!newest || !pool.length) return null;
  const totalNames = ["Revenues", "SalesRevenueNet", "RealEstateRevenueNet", "Revenue"];
  const contractNames = ["RevenueFromContractWithCustomerExcludingAssessedTax", "RevenueFromContractWithCustomerIncludingAssessedTax"];
  const total = totalNames.map((name) => pool.find((item) => item.concept === name)).find((item) => item != null) ?? null;
  const contract = contractNames.map((name) => pool.find((item) => item.concept === name)).find((item) => item != null) ?? null;
  const historicalTotal = totalNames.map((name) => series.find((item) => item.concept === name)).find((item) => item != null) ?? null;
  // Partial-revenue checks use other revenue concepts from the current period only.
  // A stale total from an earlier year must not make a later contract-revenue total
  // look partial, including when current revenue has fallen well below that earlier total.
  const contractIsPartial = contract != null && pool.some((item) =>
    !contractNames.includes(item.concept) && contract.rows[0].latest.value < item.rows[0].latest.value * 0.5,
  );
  // A REIT contract line can be only a small slice of property revenue. If that line
  // is far below a stale property total, skip the contract tag and keep looking at the
  // other current revenue concepts instead of discarding the whole period.
  const reitContractLooksPartial =
    partialConcepts.length > 0 &&
    contract != null &&
    total == null &&
    historicalTotal != null &&
    daysBetween(historicalTotal.rows[0].latest.end, newest) > 120 &&
    contract.rows[0].latest.value < historicalTotal.rows[0].latest.value * 0.5;
  const skipContract = contractIsPartial || reitContractLooksPartial;
  const usableContract = skipContract ? null : contract;
  const usablePool = skipContract ? pool.filter((item) => !contractNames.includes(item.concept)) : pool;
  const usablePriority = names.map((name) => usablePool.find((item) => item.concept === name)).find((item) => item != null);
  const chosen = total && usableContract && usableContract.rows[0].latest.value > total.rows[0].latest.value
    ? usableContract
    : total ?? usableContract ?? usablePriority;
  if (!chosen) return null;
  const latest = chosen.rows[0];
  const prior = chosen.rows.find((row) => row.latest.end < latest.latest.end) ?? null;
  const partialOnly = partialConcepts.includes(chosen.concept);
  const reason = [
    latest.restated ? "restated" : null,
    partialOnly ? "reit revenue tag is not a total property-revenue concept" : null,
  ].filter(Boolean).join("; ");
  return {
    result: metric("annual_revenue", latest.latest, latest.latest.value, "annual_duration", !partialOnly, reason || "latest filed annual fact"),
    prior: prior ? metric("annual_revenue_prior", prior.latest, prior.latest.value, "annual_duration", !partialOnly, prior.restated ? "restated" : "prior annual fact") : null,
  };
}

function bankRevenue(facts: SecFact[]): { result: MetricResult; prior: MetricResult | null } {
  const interest = conceptFacts(facts, ["InterestIncomeExpenseNet"]);
  const other = conceptFacts(facts, ["NoninterestIncome"]);
  const interestRows = interest ? annualSeriesInOneCurrency(interest.facts) : [];
  const otherRows = other ? annualSeriesInOneCurrency(other.facts) : [];
  if (interestRows[0] && otherRows[0] && interestRows[0].latest.end === otherRows[0].latest.end) {
    const end = interestRows[0].latest.end;
    const priorInterest = interestRows[1];
    const priorOther = priorInterest ? otherRows.find((row) => row.latest.end === priorInterest.latest.end) : null;
    const latestValue = interestRows[0].latest.value + otherRows[0].latest.value;
    const base = interestRows[0].latest;
    const result = metric("annual_revenue", { ...base, concept: "InterestIncomeExpenseNet+NoninterestIncome", value: latestValue }, latestValue, "net_interest_income_plus_noninterest_income", true, "bank total is the sum of the two components for the same period");
    const prior = priorInterest && priorOther
      ? metric("annual_revenue_prior", { ...priorInterest.latest, value: priorInterest.latest.value + priorOther.latest.value }, priorInterest.latest.value + priorOther.latest.value, "net_interest_income_plus_noninterest_income", true, "prior year uses the same two components")
      : null;
    return { result, prior };
  }
  const revenues = currentPool(facts, ["Revenues"]);
  const chosen = revenues.pool[0];
  if (!chosen) return { result: empty("annual_revenue", "bank net interest income and noninterest income are not both available for the same year, and Revenues is not current"), prior: null };
  return {
    result: metric("annual_revenue", chosen.rows[0].latest, chosen.rows[0].latest.value, "bank_revenues_tag", false, "the two bank revenue components do not share a period; the Revenues tag was not accepted"),
    prior: null,
  };
}

function componentOrTotal(facts: SecFact[], method: string, leftNames: string[], rightNames: string[], totalNames: string[]) {
  const total = currentPool(facts, totalNames);
  if (total.pool[0]) {
    const latest = total.pool[0].rows[0];
    const prior = total.pool[0].rows[1] ?? null;
    return {
      result: metric("annual_revenue", latest.latest, latest.latest.value, method, true, latest.restated ? "restated" : "latest filed annual fact"),
      prior: prior ? metric("annual_revenue_prior", prior.latest, prior.latest.value, method, true, "prior annual fact") : null,
    };
  }
  const left = currentPool(facts, leftNames).pool[0];
  const right = currentPool(facts, rightNames).pool[0];
  if (left && right && left.rows[0].latest.end === right.rows[0].latest.end) {
    const value = left.rows[0].latest.value + right.rows[0].latest.value;
    return { result: metric("annual_revenue", { ...left.rows[0].latest, concept: `${left.concept}+${right.concept}`, value }, value, method, true, "components share a period"), prior: null };
  }
  return { result: empty("annual_revenue", "no current total-revenue fact and the industry components do not share a period"), prior: null };
}

function metric(name: string, fact: SecFact, accepted: number | null, method: string, reliable: boolean, reason: string): MetricResult {
  return {
    metric: name,
    accepted: reliable ? accepted : null,
    reported: fact.value,
    unit: fact.unit,
    currency: fact.currency,
    start: fact.start,
    end: fact.end,
    filed: fact.filed,
    form: fact.form,
    accession: fact.accession,
    taxonomy: fact.taxonomy,
    concept: fact.concept,
    method,
    reliable,
    reason,
  };
}

function currentShareFacts(facts: SecFact[]) {
  const positive = (rows: SecFact[]) => rows.filter((fact) => fact.value > 0);
  const common = positive(conceptFacts(facts, ["CommonStockSharesOutstanding"], ["us-gaap", "ifrs-full"])?.facts ?? []);
  const entity = positive(conceptFacts(facts, ["EntityCommonStockSharesOutstanding"], ["dei", "us-gaap"])?.facts ?? []);
  const commonLatest = shareInstantSeries(common)[0]?.latest ?? null;
  const entityLatest = shareInstantSeries(entity)[0]?.latest ?? null;
  if (entityLatest && (!commonLatest || entityLatest.end > commonLatest.end)) return entity;
  if (commonLatest) return common;
  return entity;
}

function splitSized(ratio: number) {
  return ratio >= 1.8 || ratio <= 0.55;
}

function earliestFiledOnBasis(facts: SecFact[], end: string, value: number) {
  const dates = facts
    .filter((fact) => fact.end === end && fact.value > 0 && Math.abs(fact.value / value - 1) <= 0.02)
    .map((fact) => fact.filed)
    .filter(Boolean)
    .sort();
  return dates[0] ?? null;
}

function latestSplitFiling(shareRows: ReturnType<typeof shareInstantSeries>, facts: SecFact[]) {
  let filed: string | null = null;
  for (let index = 0; index < shareRows.length; index += 1) {
    const row = shareRows[index];
    const earlier = row.earlier.find((fact) => fact.value > 0);
    if (earlier) {
      const restatedRatio = row.latest.value / earlier.value;
      const latestShares = shareRows[0]?.latest.value ?? row.latest.value;
      const latestMatchesPriorBasis = Math.abs(latestShares / earlier.value - 1) < 0.8;
      if (splitSized(restatedRatio) && !latestMatchesPriorBasis && (!filed || row.latest.filed > filed)) filed = row.latest.filed;
    }
    const previous = shareRows[index + 1];
    const beforePrevious = shareRows[index + 2];
    if (!previous || previous.latest.value === 0) continue;
    if (daysBetween(row.latest.end, previous.latest.end) > 400) continue;
    const ratio = row.latest.value / previous.latest.value;
    if (!splitSized(ratio)) continue;
    if (beforePrevious && beforePrevious.latest.value !== 0 && daysBetween(previous.latest.end, beforePrevious.latest.end) <= 400 && splitSized(previous.latest.value / beforePrevious.latest.value)) continue;
    const appeared = earliestFiledOnBasis(facts, row.latest.end, row.latest.value) ?? row.latest.filed;
    if (!filed || appeared > filed) filed = appeared;
  }
  return filed;
}

function onCurrentBalanceSheet(end: string | null, anchor: string | null) {
  if (!end || !anchor) return true;
  return end >= anchor || daysBetween(end, anchor) <= 120;
}

function unavailableOn(metricName: string, end: string | null, reason: string): MetricResult {
  return { ...empty(metricName, reason), end, method: "not_current" };
}

function empty(metricName: string, reason: string): MetricResult {
  return {
    metric: metricName,
    accepted: null,
    reported: null,
    unit: null,
    currency: null,
    start: null,
    end: null,
    filed: null,
    form: null,
    accession: null,
    taxonomy: null,
    concept: null,
    method: "none",
    reliable: false,
    reason,
  };
}

function growth(current: number | null, prior: number | null) {
  if (current == null || prior == null || prior === 0) return null;
  return (current - prior) / prior;
}

export function roundScore(value: number) {
  return Math.round(Math.min(100, Math.max(0, value)));
}

export function growthPillar(growthValue: number | null) {
  if (growthValue == null || !Number.isFinite(growthValue)) return null;
  return roundScore(50 + growthValue * 80);
}

export function qualityPillar(margin: number | null, revenue: number | null, operatingIncome: number | null) {
  if (margin != null && margin > 0 && operatingIncome != null && operatingIncome < 0 && revenue != null && revenue > 0) {
    return roundScore(35 + (operatingIncome / revenue) * 140);
  }
  if (margin == null || !Number.isFinite(margin)) return null;
  const score = roundScore(35 + margin * 140);
  if (margin >= 0.4 && (operatingIncome == null || !Number.isFinite(operatingIncome)) && score > 79) return 79;
  return score;
}

export function healthPillar(currentRatio: number | null, debtToEquity: number | null, equity: number | null) {
  const parts: number[] = [];
  if (currentRatio != null && Number.isFinite(currentRatio)) parts.push(roundScore(Math.min(80, 20 + currentRatio * 40)));
  if (equity != null && equity < 0) parts.push(0);
  else if (debtToEquity != null && Number.isFinite(debtToEquity) && debtToEquity >= 0) parts.push(roundScore(88 - debtToEquity * 18));
  if (!parts.length) return null;
  let score = Math.round(parts.reduce((sum, value) => sum + value, 0) / parts.length);
  const leverageKnown = (equity != null && equity < 0) || (debtToEquity != null && Number.isFinite(debtToEquity) && debtToEquity >= 0);
  if (!leverageKnown) score = Math.min(score, 70);
  return Math.min(score, 90);
}

export function valuePillar(pe: number | null, operatingIncome: number | null) {
  if (pe == null || !Number.isFinite(pe) || pe <= 0) return null;
  if (operatingIncome != null && operatingIncome < 0) return null;
  return roundScore(100 - (pe - 8) * 1.6);
}

function sameEnd(series: ReturnType<typeof instantSeries>, end: string | null) {
  if (!end) return series[0] ?? null;
  return series.find((item) => item.latest.end === end) ?? null;
}

function currentInstant(facts: SecFact[], names: string[]) {
  const series = names
    .map((name) => {
      const found = conceptFacts(facts, [name]);
      const rows = found ? instantSeries(found.facts) : [];
      return found && rows.length ? { ...found, rows } : null;
    })
    .filter((item): item is NonNullable<typeof item> => item != null);
  if (!series.length) return null;
  const newest = series.map((item) => item.rows[0].latest.end).sort().at(-1) ?? null;
  const pool = series.filter((item) => newest != null && daysBetween(item.rows[0].latest.end, newest) <= 120);
  return names.map((name) => pool.find((item) => item.concept === name)).find((item) => item != null) ?? null;
}

function currentInstantOnDate(facts: SecFact[], names: string[], end: string) {
  for (const name of names) {
    const found = conceptFacts(facts, [name]);
    const row = found ? sameEnd(instantSeries(found.facts), end) : null;
    if (row) return row;
  }
  return null;
}

export function calculateMetrics(facts: SecFact[], group: IndustryGroup, splits: ConfirmedSplit[] = []): MetricResult[] {
  const revenueChoice = chooseRevenue(facts, group);
  const revenue = revenueChoice.result;
  const prior = revenueChoice.prior;
  const growthValue = growth(revenue.accepted, prior?.accepted ?? null);
  const incomeFound = conceptFacts(facts, ["NetIncomeLoss", "ProfitLoss"]);
  const incomeFacts = (incomeFound?.facts ?? []).filter((fact) => revenue.unit == null || fact.unit === revenue.unit);
  const incomeRows = annualSeriesInOneCurrency(incomeFacts);
  const income = revenue.end ? incomeRows.find((row) => row.latest.end === revenue.end) ?? null : null;
  const incomeMetric = income
    ? metric("net_income", income.latest, income.latest.value, "same_period_as_revenue", true, income.restated ? "restated" : "latest filed annual fact")
    : empty("net_income", revenue.end ? "no net income fact for the revenue period" : "revenue period is missing");
  const marginValue = revenue.accepted != null && revenue.accepted !== 0 && incomeMetric.accepted != null ? incomeMetric.accepted / revenue.accepted : null;
  const operatingFound = conceptFacts(facts, ["OperatingIncomeLoss", "OperatingProfitLoss"]);
  const operatingFacts = (operatingFound?.facts ?? []).filter((fact) => revenue.unit == null || fact.unit === revenue.unit);
  const operatingRows = annualSeriesInOneCurrency(operatingFacts);
  const operating = revenue.end ? operatingRows.find((row) => row.latest.end === revenue.end) ?? null : null;
  const operatingMetric = operating
    ? metric("operating_income", operating.latest, operating.latest.value, "same_period_as_revenue", true, operating.restated ? "restated" : "latest filed annual fact")
    : empty("operating_income", "no operating income fact for the revenue period");

  const quarterFacts = revenue.concept && !revenue.concept.includes("+") ? conceptFacts(facts, [revenue.concept])?.facts ?? [] : [];
  const quarters = discreteQuarters(quarterFacts);
  const latestQuarter = quarters[0] ?? null;
  const yearAgo = latestQuarter ? quarters.find((quarter) => daysBetween(quarter.fact.end, latestQuarter.fact.end) >= 345 && daysBetween(quarter.fact.end, latestQuarter.fact.end) <= 385) : null;
  const quarterGrowth = latestQuarter && yearAgo ? growth(latestQuarter.fact.value, yearAgo.fact.value) : null;

  const epsFound = conceptFacts(facts, ["EarningsPerShareDiluted"]);
  const epsFacts = (epsFound?.facts ?? []).filter((fact) => fact.unit === "USD/shares" || fact.currency === "USD");
  const epsQuarters = discreteQuarters(epsFacts).slice(0, 4);
  const shareFacts = currentShareFacts(facts);
  const shareRows = shareInstantSeries(shareFacts);
  const splitFiled = latestSplitFiling(shareRows, shareFacts);
  const split = splitFiled != null;
  const confirmedSplits = splits.filter((item) => item.factor > 0 && item.factor !== 1);
  const adjustedQuarters = epsQuarters.map((quarter) => adjustPerShareValue(quarter.fact.value, quarter.fact.filed, confirmedSplits));
  const eventBasisProven = confirmedSplits.length > 0 && epsQuarters.length === 4 && adjustedQuarters.every((value) => value != null);
  const eventAdjusted = eventBasisProven && epsQuarters.some((quarter, index) => adjustedQuarters[index] !== quarter.fact.value);
  const filingBasisProven =
    !split ||
    (epsQuarters.length === 4 && epsQuarters.every((quarter) => quarter.sourceFiled >= splitFiled && quarter.fact.filed >= splitFiled));
  const epsBasisProven = confirmedSplits.length > 0 ? eventBasisProven : filingBasisProven;
  const ttm = epsQuarters.length === 4
    ? (confirmedSplits.length > 0 && eventBasisProven
      ? adjustedQuarters.reduce((sum, value) => sum + (value as number), 0)
      : epsQuarters.reduce((sum, quarter) => sum + quarter.fact.value, 0))
    : null;
  const ttmReliable = ttm != null && epsBasisProven;
  const ttmReason = epsFound && epsFacts.length === 0
    ? "diluted EPS is not reported in USD"
    : epsQuarters.length < 4
      ? `only ${epsQuarters.length} discrete quarters are available`
      : confirmedSplits.length > 0 && !eventBasisProven
        ? "confirmed split share basis cannot be established for every trailing EPS quarter"
        : eventAdjusted
          ? "four discrete quarters placed on the current share basis after a confirmed split"
          : confirmedSplits.length > 0
            ? "four discrete quarters are already on the post-split basis"
            : split && !filingBasisProven
              ? "share count jumps by a split factor and the trailing EPS quarters are not all on the post-split filing basis, so trailing earnings are unavailable and are not rescaled"
              : split
                ? "share count jumps by a split factor, and the latest filed EPS quarters are already on the post-split basis"
                : epsQuarters.some((quarter) => quarter.method === "annual_minus_year_to_date")
                  ? "fourth quarter derived as annual minus year-to-date"
                  : "four reported quarters";

  const assetChoice = currentInstant(facts, ["AssetsCurrent", "CurrentAssets"]);
  const asset = assetChoice?.rows[0] ?? null;
  const liability = asset ? currentInstantOnDate(facts, ["LiabilitiesCurrent", "CurrentLiabilities"], asset.latest.end) : null;
  const current = asset && liability && liability.latest.value !== 0 ? asset.latest.value / liability.latest.value : null;
  const equityChoice = currentInstant(facts, EQUITY_CONCEPTS);
  const equity = equityChoice?.rows[0] ?? null;
  const balanceAnchor = [equity?.latest.end ?? null, asset?.latest.end ?? null, revenue.end].filter((value): value is string => Boolean(value)).sort().at(-1) ?? null;
  const currentRatioCurrent = Boolean(asset && current != null && onCurrentBalanceSheet(asset.latest.end, balanceAnchor));
  const debtEnd = equity?.latest.end ?? null;
  const longNoncurrent = debtEnd ? currentInstantOnDate(facts, ["LongTermDebtNoncurrent"], debtEnd) : null;
  const longTotal = debtEnd ? currentInstantOnDate(facts, ["LongTermDebt"], debtEnd) : null;
  const currentDebt = debtEnd ? currentInstantOnDate(facts, ["DebtCurrent", "LongTermDebtCurrent", "ShortTermBorrowings"], debtEnd) : null;
  const debtFallback = debtEnd ? currentInstantOnDate(facts, DEBT_FALLBACKS, debtEnd) : null;
  let debtFact: SecFact | null = null;
  let debtValue: number | null = null;
  let debtConcept = "none";
  let debtMethod = "none";
  let debtReason = equity ? "no debt fact on the equity date" : "no current equity fact";
  if (longNoncurrent && currentDebt) {
    debtValue = longNoncurrent.latest.value + currentDebt.latest.value;
    debtFact = longNoncurrent.latest;
    debtConcept = `${longNoncurrent.latest.concept}+${currentDebt.latest.concept}`;
    debtMethod = "noncurrent_plus_current";
    debtReason = "current portion is not inside the noncurrent tag";
  } else if (longTotal) {
    debtValue = longTotal.latest.value;
    debtFact = longTotal.latest;
    debtConcept = longTotal.latest.concept;
    debtMethod = "long_term_debt_tag";
    debtReason = currentDebt ? "current debt was not added because the long-term tag may already include it" : "only the long-term debt tag is present";
  } else if (debtFallback) {
    debtValue = debtFallback.latest.value;
    debtFact = debtFallback.latest;
    debtConcept = debtFallback.latest.concept;
    debtMethod = "debt_carrying_amount_when_long_term_debt_tag_is_absent";
    debtReason = "plain long-term debt is not on the equity date; the filing's debt carrying amount is used";
  }
  const debtToEquity = debtValue != null && equity && equity.latest.value > 0 ? debtValue / equity.latest.value : null;
  const equityNegative = equity != null && equity.latest.value < 0;

  const shares = shareRows[0] ?? null;
  const diluted = annualSeries(conceptFacts(facts, ["WeightedAverageNumberOfDilutedSharesOutstanding"])?.facts ?? [])[0] ?? null;

  const results: MetricResult[] = [
    revenue,
    ...(prior ? [prior] : []),
    {
      metric: "revenue_growth",
      accepted: revenue.reliable && prior?.reliable ? growthValue : null,
      reported: growthValue,
      unit: "ratio",
      currency: revenue.currency,
      start: prior?.end ?? null,
      end: revenue.end,
      filed: revenue.filed,
      form: revenue.form,
      accession: revenue.accession,
      taxonomy: revenue.taxonomy,
      concept: revenue.concept,
      method: "latest_annual_over_prior_annual_same_concept",
      reliable: Boolean(revenue.reliable && prior?.reliable && growthValue != null),
      reason: !revenue.reliable ? revenue.reason : !prior ? "prior annual revenue is missing" : "same concept and consecutive annual periods",
    },
    latestQuarter
      ? metric("quarterly_revenue", latestQuarter.fact, latestQuarter.fact.value, latestQuarter.method, true, latestQuarter.restated ? "restated" : "discrete quarter")
      : empty("quarterly_revenue", "no discrete quarterly revenue fact"),
    {
      metric: "quarterly_revenue_growth",
      accepted: quarterGrowth,
      reported: quarterGrowth,
      unit: "ratio",
      currency: latestQuarter?.fact.currency ?? null,
      start: yearAgo?.fact.end ?? null,
      end: latestQuarter?.fact.end ?? null,
      filed: latestQuarter?.fact.filed ?? null,
      form: latestQuarter?.fact.form ?? null,
      accession: latestQuarter?.fact.accession ?? null,
      taxonomy: latestQuarter?.fact.taxonomy ?? null,
      concept: latestQuarter?.fact.concept ?? null,
      method: "discrete_quarter_versus_year_ago_quarter",
      reliable: quarterGrowth != null,
      reason: quarterGrowth == null ? "no discrete quarter about one year earlier" : "discrete quarters, not year-to-date totals",
    },
    incomeMetric,
    {
      metric: "net_margin",
      accepted: revenue.reliable && incomeMetric.reliable ? marginValue : null,
      reported: marginValue,
      unit: "ratio",
      currency: revenue.currency,
      start: revenue.start,
      end: revenue.end,
      filed: incomeMetric.filed,
      form: incomeMetric.form,
      accession: incomeMetric.accession,
      taxonomy: incomeMetric.taxonomy,
      concept: incomeMetric.concept,
      method: "net_income_over_revenue",
      reliable: revenue.reliable && incomeMetric.reliable && marginValue != null,
      reason: marginValue == null ? "revenue or net income is missing for the period" : "same period",
    },
    operatingMetric,
    {
      metric: "ttm_diluted_eps",
      accepted: ttmReliable ? ttm : null,
      reported: ttm,
      unit: "USD/shares",
      currency: "USD",
      start: epsQuarters.at(-1)?.fact.start ?? null,
      end: epsQuarters[0]?.fact.end ?? null,
      filed: epsQuarters[0]?.fact.filed ?? null,
      form: epsQuarters[0]?.fact.form ?? null,
      accession: epsQuarters[0]?.fact.accession ?? null,
      taxonomy: epsFound?.taxonomy ?? null,
      concept: "EarningsPerShareDiluted",
      method: "sum_of_four_discrete_quarters",
      reliable: ttmReliable,
      reason: ttmReason,
    },
    asset && liability && current != null && currentRatioCurrent
      ? {
          metric: "current_ratio",
          accepted: current,
          reported: current,
          unit: "ratio",
          currency: null,
          start: null,
          end: asset.latest.end,
          filed: asset.latest.filed,
          form: asset.latest.form,
          accession: asset.latest.accession,
          taxonomy: asset.latest.taxonomy,
          concept: "AssetsCurrent/LiabilitiesCurrent",
          method: "same_instant",
          reliable: true,
          reason: asset.restated || liability.restated ? "restated" : "assets and liabilities share an instant",
        }
      : asset && liability && current != null
        ? unavailableOn("current_ratio", balanceAnchor ?? asset.latest.end, "current assets and liabilities are not on the current balance-sheet date")
        : empty("current_ratio", asset && !liability ? "current liabilities are not on the same date as current assets" : "current assets or current liabilities were not reported"),
    equity
      ? metric("shareholders_equity", equity.latest, equity.latest.value, "latest_annual_instant", true, equityNegative ? "negative equity" : equity.restated ? "restated" : "latest current equity carrying amount")
      : empty("shareholders_equity", "no current equity fact"),
    {
      metric: "debt_to_equity",
      accepted: equityNegative ? null : debtToEquity,
      reported: debtToEquity,
      unit: "ratio",
      currency: null,
      start: null,
      end: equity?.latest.end ?? null,
      filed: debtFact?.filed ?? equity?.latest.filed ?? null,
      form: debtFact?.form ?? equity?.latest.form ?? null,
      accession: debtFact?.accession ?? equity?.latest.accession ?? null,
      taxonomy: debtFact?.taxonomy ?? equity?.latest.taxonomy ?? null,
      concept: debtConcept,
      method: debtMethod,
      reliable: !equityNegative && debtToEquity != null,
      reason: equityNegative ? "negative equity; debt-to-equity is not used as a sign of low debt" : debtReason,
    },
    shares
      ? (() => {
          const adjusted = confirmedSplits.length
            ? adjustShareCount(shares.latest.value, shares.latest.filed, confirmedSplits)
            : shares.latest.value;
          const changed = adjusted != null && adjusted !== shares.latest.value;
          return metric(
            "shares_outstanding",
            shares.latest,
            adjusted,
            "common_shares_outstanding_not_diluted_eps_shares",
            adjusted != null,
            changed
              ? "shares outstanding placed on the current share basis after a confirmed split"
              : confirmedSplits.length
                ? "latest filed share instant is already on the current share basis"
                : split
                  ? "a split-sized jump exists in the share series"
                  : "latest filed share instant",
          );
        })()
      : empty("shares_outstanding", "no common shares outstanding fact"),
    diluted
      ? {
          ...metric("diluted_weighted_average_shares", diluted.latest, null, "not_used_for_market_cap", false, "weighted-average diluted shares are retained for provenance and are not the market-cap share count"),
          reported: confirmedSplits.length
            ? adjustShareCount(diluted.latest.value, diluted.latest.filed, confirmedSplits) ?? diluted.latest.value
            : diluted.latest.value,
        }
      : empty("diluted_weighted_average_shares", "no diluted weighted-average share fact"),
    operatingMetric.accepted != null && revenue.accepted
      ? {
          metric: "operating_margin",
          accepted: operatingMetric.accepted / revenue.accepted,
          reported: operatingMetric.accepted / revenue.accepted,
          unit: "ratio",
          currency: revenue.currency,
          start: revenue.start,
          end: revenue.end,
          filed: operatingMetric.filed,
          form: operatingMetric.form,
          accession: operatingMetric.accession,
          taxonomy: operatingMetric.taxonomy,
          concept: operatingMetric.concept,
          method: "operating_income_over_revenue",
          reliable: revenue.reliable && operatingMetric.reliable,
          reason: "same period as revenue; statement totals are not split-adjusted",
        }
      : empty("operating_margin", "operating income or revenue is missing"),
    ...balanceAndCashMetrics(facts, revenue.end, asset, liability, debtValue, debtFact, balanceAnchor, currentRatioCurrent),
  ];
  return results;
}

function annualFact(facts: SecFact[], names: string[], end: string | null) {
  const found = conceptFacts(facts, names);
  if (!found) return null;
  const rows = annualSeriesInOneCurrency(found.facts);
  if (!end) return rows[0] ?? null;
  return rows.find((row) => row.latest.end === end) ?? null;
}

function balanceAndCashMetrics(
  facts: SecFact[],
  revenueEnd: string | null,
  asset: { latest: SecFact } | null,
  liability: { latest: SecFact } | null,
  debtValue: number | null,
  debtFact: SecFact | null,
  balanceAnchor: string | null,
  currentRatioCurrent: boolean,
): MetricResult[] {
  const cashChoice = currentInstant(facts, ["CashAndCashEquivalentsAtCarryingValue", "Cash"]);
  const cash = cashChoice?.rows[0] ?? null;
  const cashCurrent = Boolean(cash && onCurrentBalanceSheet(cash.latest.end, balanceAnchor));
  const restricted = currentInstant(facts, ["RestrictedCashAndCashEquivalentsAtCarryingValue", "RestrictedCash"]);
  const inventoryChoice = currentInstant(facts, ["InventoryNet", "InventoryFinishedGoodsNetOfReserves"]);
  const inventory = inventoryChoice?.rows[0] ?? null;
  const inventoryCurrent = Boolean(inventory && onCurrentBalanceSheet(inventory.latest.end, balanceAnchor));
  const cashFlow = annualFact(facts, ["NetCashProvidedByUsedInOperatingActivities"], revenueEnd);
  const interest = annualFact(facts, ["InterestExpense", "InterestExpenseDebt", "InterestExpenseNonoperating"], revenueEnd);
  const restructuring = annualFact(facts, ["GainsLossesOnRestructuringOfDebt", "GainLossOnRestructuringOfDebt"], revenueEnd);
  const extinguishment = restructuring ?? annualFact(
    facts,
    ["GainLossOnExtinguishmentOfDebt", "GainsLossesOnExtinguishmentOfDebt"],
    revenueEnd,
  );
  const rows: MetricResult[] = [];
  if (asset && currentRatioCurrent) rows.push(metric("current_assets", asset.latest, asset.latest.value, "latest_annual_instant", true, "reported current assets"));
  else if (asset) rows.push(unavailableOn("current_assets", balanceAnchor ?? asset.latest.end, "current assets are not on the current balance-sheet date"));
  else rows.push(empty("current_assets", "no current assets fact"));
  if (liability && currentRatioCurrent) rows.push(metric("current_liabilities", liability.latest, liability.latest.value, "same_instant_as_current_assets", true, "reported current liabilities"));
  else if (liability) rows.push(unavailableOn("current_liabilities", balanceAnchor ?? liability.latest.end, "current liabilities are not on the current balance-sheet date"));
  else rows.push(empty("current_liabilities", "no current liabilities fact"));
  if (cash && cashCurrent) {
    rows.push(
      metric(
        "cash",
        cash.latest,
        cash.latest.value,
        "unrestricted_cash_tag",
        true,
        restricted ? "restricted cash is reported separately and is not added to cash" : "cash and cash equivalents tag; inventory is not treated as cash",
      ),
    );
  } else if (cash) rows.push(unavailableOn("cash", balanceAnchor ?? cash.latest.end, "unrestricted cash is not on the current balance-sheet date"));
  else rows.push(empty("cash", "no unrestricted cash fact"));
  if (inventory && inventoryCurrent) rows.push(metric("inventory", inventory.latest, inventory.latest.value, "latest_annual_instant", true, "inventory is not treated as cash"));
  else if (inventory) rows.push(unavailableOn("inventory", balanceAnchor ?? inventory.latest.end, "inventory is not on the current balance-sheet date"));
  else rows.push(empty("inventory", "no inventory fact"));
  if (debtValue != null && debtFact) rows.push(metric("total_debt", debtFact, debtValue, "same_debt_mapping_as_debt_to_equity", true, "reported debt carrying amount; not split-adjusted"));
  else rows.push(empty("total_debt", "no debt carrying amount"));
  if (cashFlow) rows.push(metric("operating_cash_flow", cashFlow.latest, cashFlow.latest.value, "same_period_as_revenue", true, "reported operating cash flow"));
  else rows.push(empty("operating_cash_flow", "no operating cash flow fact for the revenue period"));
  if (interest) rows.push(metric("interest_expense", interest.latest, Math.abs(interest.latest.value), "same_period_as_revenue", true, "reported interest expense"));
  else rows.push(empty("interest_expense", "no interest expense fact for the revenue period"));
  if (extinguishment) {
    rows.push(
      metric(
        "exceptional_gain_loss",
        extinguishment.latest,
        extinguishment.latest.value,
        restructuring ? "documented_debt_restructuring_tag" : "documented_debt_extinguishment_tag",
        true,
        "classified from the debt-restructuring or debt-extinguishment fact; reported net income is left unchanged",
      ),
    );
  } else {
    rows.push(empty("exceptional_gain_loss", "no documented debt-restructuring or debt-extinguishment fact; adjusted earnings are not estimated"));
  }
  return rows;
}
