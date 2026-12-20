import { annualSeries, annualSeriesInOneCurrency, conceptFacts, discreteQuarters, instantSeries, type SecFact } from "./facts";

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
];
const REIT_REVENUE = [
  "Revenues",
  "RealEstateRevenueNet",
  "RevenueFromContractWithCustomerExcludingAssessedTax",
  "RevenueFromContractWithCustomerIncludingAssessedTax",
  "OperatingLeasesIncomeStatementLeaseRevenue",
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
  const byPriority = names.map((name) => pool.find((item) => item.concept === name)).find((item) => item != null);
  const total = totalNames.map((name) => pool.find((item) => item.concept === name)).find((item) => item != null) ?? null;
  const contract = contractNames.map((name) => pool.find((item) => item.concept === name)).find((item) => item != null) ?? null;
  const lastTotal = totalNames.map((name) => series.find((item) => item.concept === name)).find((item) => item != null) ?? null;
  const contractIsPartial = contract != null && lastTotal != null && contract.rows[0].latest.value < lastTotal.rows[0].latest.value * 0.5;
  if (contract && !total && contractIsPartial) return null;
  const chosen = total && contract && !contractIsPartial && contract.rows[0].latest.value > total.rows[0].latest.value
    ? contract
    : total ?? (contractIsPartial ? null : contract) ?? byPriority;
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
  return roundScore(35 + margin * 140);
}

export function healthPillar(currentRatio: number | null, debtToEquity: number | null, equity: number | null) {
  const parts: number[] = [];
  if (currentRatio != null && Number.isFinite(currentRatio)) parts.push(roundScore(20 + currentRatio * 40));
  if (equity != null && equity < 0) parts.push(0);
  else if (debtToEquity != null && Number.isFinite(debtToEquity) && debtToEquity >= 0) parts.push(roundScore(88 - debtToEquity * 18));
  if (!parts.length) return null;
  return Math.round(parts.reduce((sum, value) => sum + value, 0) / parts.length);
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

export function calculateMetrics(facts: SecFact[], group: IndustryGroup): MetricResult[] {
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
  const shareRows = instantSeries(conceptFacts(facts, ["CommonStockSharesOutstanding", "EntityCommonStockSharesOutstanding"], ["us-gaap", "dei", "ifrs-full"])?.facts ?? []);
  const split = shareRows.some((row, index) => {
    const previous = shareRows[index + 1];
    if (!previous || previous.latest.value === 0) return false;
    const ratio = row.latest.value / previous.latest.value;
    return (ratio >= 1.8 && ratio <= 2.2) || (ratio >= 0.45 && ratio <= 0.55);
  });
  const ttm = epsQuarters.length === 4 ? epsQuarters.reduce((sum, quarter) => sum + quarter.fact.value, 0) : null;
  const ttmReliable = ttm != null && !split;
  const ttmReason = epsFound && epsFacts.length === 0
    ? "diluted EPS is not reported in USD"
    : epsQuarters.length < 4
      ? `only ${epsQuarters.length} discrete quarters are available`
      : split
        ? "share count jumps by a split factor inside the stored facts, so trailing earnings are not accepted"
        : epsQuarters.some((quarter) => quarter.method === "annual_minus_year_to_date")
          ? "fourth quarter derived as annual minus year-to-date"
          : "four reported quarters";

  const assetChoice = currentInstant(facts, ["AssetsCurrent", "CurrentAssets"]);
  const asset = assetChoice?.rows[0] ?? null;
  const liability = asset ? currentInstantOnDate(facts, ["LiabilitiesCurrent", "CurrentLiabilities"], asset.latest.end) : null;
  const current = asset && liability && liability.latest.value !== 0 ? asset.latest.value / liability.latest.value : null;

  const equityChoice = currentInstant(facts, EQUITY_CONCEPTS);
  const equity = equityChoice?.rows[0] ?? null;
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
    asset && liability && current != null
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
      ? metric("shares_outstanding", shares.latest, shares.latest.value, "common_shares_outstanding_not_diluted_eps_shares", true, split ? "a split-sized jump exists in the share series" : "latest annual instant")
      : empty("shares_outstanding", "no common shares outstanding fact"),
    diluted
      ? { ...metric("diluted_weighted_average_shares", diluted.latest, null, "not_used_for_market_cap", false, "weighted-average diluted shares are retained for provenance and are not the market-cap share count"), reported: diluted.latest.value }
      : empty("diluted_weighted_average_shares", "no diluted weighted-average share fact"),
  ];
  return results;
}
