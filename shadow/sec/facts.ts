export type SecFact = {
  cik: string;
  ticker: string;
  companyName: string;
  taxonomy: string;
  concept: string;
  value: number;
  unit: string;
  currency: string | null;
  start: string | null;
  end: string;
  filed: string;
  accession: string | null;
  form: string | null;
  fiscalYear: number | null;
  fiscalPeriod: string | null;
  frame?: string | null;
};

type RawFact = {
  start?: string;
  end?: string;
  val?: number;
  accn?: string;
  fy?: number;
  fp?: string;
  form?: string;
  filed?: string;
  frame?: string;
};

type CompanyFacts = {
  cik?: number;
  entityName?: string;
  facts?: Record<string, Record<string, { units?: Record<string, RawFact[]> }>>;
};

const ANNUAL_FORMS = new Set(["10-K", "10-K/A", "20-F", "20-F/A", "40-F", "40-F/A"]);

export function durationDays(start: string | null, end: string) {
  if (!start || start === end) return null;
  return (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000;
}

export function extractFacts(tree: CompanyFacts, ticker: string): SecFact[] {
  const cik = String(tree.cik ?? "").padStart(10, "0");
  const facts: SecFact[] = [];
  for (const [taxonomy, concepts] of Object.entries(tree.facts ?? {})) {
    if (taxonomy !== "us-gaap" && taxonomy !== "ifrs-full" && taxonomy !== "dei") continue;
    for (const [concept, body] of Object.entries(concepts)) {
      for (const [unit, rows] of Object.entries(body.units ?? {})) {
        for (const row of rows) {
          if (!row.end || typeof row.val !== "number" || !Number.isFinite(row.val)) continue;
          facts.push({
            cik,
            ticker,
            companyName: tree.entityName ?? ticker,
            taxonomy,
            concept,
            value: row.val,
            unit,
            currency: unit === "USD" || unit.startsWith("USD/") ? "USD" : unit === "EUR" || unit.startsWith("EUR/") ? "EUR" : null,
            start: row.start ?? null,
            end: row.end,
            filed: row.filed ?? "",
            accession: row.accn ?? null,
            form: row.form ?? null,
            fiscalYear: row.fy ?? null,
            fiscalPeriod: row.fp ?? null,
            frame: row.frame ?? null,
          });
        }
      }
    }
  }
  return facts;
}

export function isAnnual(fact: SecFact) {
  const span = durationDays(fact.start, fact.end);
  return ANNUAL_FORMS.has(fact.form ?? "") && span != null && span >= 280 && span <= 400 && fact.fiscalPeriod !== "Q1" && fact.fiscalPeriod !== "Q2" && fact.fiscalPeriod !== "Q3" && fact.fiscalPeriod !== "Q4";
}

export function isInstant(fact: SecFact) {
  return durationDays(fact.start, fact.end) == null && ANNUAL_FORMS.has(fact.form ?? "") && (fact.fiscalPeriod == null || fact.fiscalPeriod === "FY");
}

export function latestPeriods(facts: SecFact[]) {
  const grouped = new Map<string, SecFact[]>();
  for (const fact of facts) {
    const key = `${fact.start ?? ""}|${fact.end}|${fact.unit}`;
    const rows = grouped.get(key) ?? [];
    rows.push(fact);
    grouped.set(key, rows);
  }
  return [...grouped.values()].map((rows) => {
    const ordered = [...rows].sort((left, right) => right.filed.localeCompare(left.filed) || right.value - left.value);
    const latest = ordered[0];
    const earlier = ordered.slice(1).filter((fact) => fact.value !== latest.value);
    return { latest, restated: earlier.length > 0, earlier };
  });
}

export function conceptFacts(facts: SecFact[], names: string[], taxonomyPreference: Array<"us-gaap" | "ifrs-full" | "dei"> = ["us-gaap", "ifrs-full"]) {
  for (const taxonomy of taxonomyPreference) {
    for (const name of names) {
      const rows = facts.filter((fact) => fact.taxonomy === taxonomy && fact.concept === name);
      if (rows.length) return { taxonomy, concept: name, facts: rows };
    }
  }
  return null;
}

export type DiscreteQuarter = {
  fact: SecFact;
  method: "reported_quarter" | "annual_minus_year_to_date";
  restated: boolean;
  /** Earliest filing date among the facts used to form this quarter. */
  sourceFiled: string;
};

export function discreteQuarters(facts: SecFact[]): DiscreteQuarter[] {
  const periods = latestPeriods(facts);
  const direct = new Map<string, DiscreteQuarter>();
  for (const period of periods) {
    const span = durationDays(period.latest.start, period.latest.end);
    if (span != null && span >= 70 && span <= 120) {
      direct.set(period.latest.end, {
        fact: period.latest,
        method: "reported_quarter",
        restated: period.restated,
        sourceFiled: period.latest.filed,
      });
    }
  }
  for (const period of periods) {
    if (!isAnnual(period.latest) || direct.has(period.latest.end)) continue;
    const yearToDate = periods
      .filter((item) => {
        const span = durationDays(item.latest.start, item.latest.end);
        return item.latest.start === period.latest.start && item.latest.end < period.latest.end && span != null && span > 120 && span < 280;
      })
      .sort((left, right) => durationDays(right.latest.start, right.latest.end)! - durationDays(left.latest.start, left.latest.end)!)[0];
    if (!yearToDate) continue;
    const gap = durationDays(yearToDate.latest.end, period.latest.end);
    if (gap == null || gap < 70 || gap > 120) continue;
    direct.set(period.latest.end, {
      fact: { ...period.latest, value: period.latest.value - yearToDate.latest.value, start: yearToDate.latest.end },
      method: "annual_minus_year_to_date",
      restated: period.restated || yearToDate.restated,
      sourceFiled: period.latest.filed < yearToDate.latest.filed ? period.latest.filed : yearToDate.latest.filed,
    });
  }
  return [...direct.values()].sort((left, right) => right.fact.end.localeCompare(left.fact.end));
}

export function annualSeries(facts: SecFact[]) {
  return latestPeriods(facts.filter(isAnnual))
    .map((period) => period)
    .sort((left, right) => right.latest.end.localeCompare(left.latest.end));
}

export function annualSeriesInOneCurrency(facts: SecFact[]) {
  const byUnit = new Map<string, ReturnType<typeof annualSeries>>();
  for (const period of annualSeries(facts)) {
    const rows = byUnit.get(period.latest.unit) ?? [];
    rows.push(period);
    byUnit.set(period.latest.unit, rows);
  }
  const candidates = [...byUnit.entries()].map(([unit, rows]) => {
    const ordered = [...rows].sort((left, right) => right.latest.end.localeCompare(left.latest.end));
    const prior = ordered.find((row) => row.latest.end < ordered[0].latest.end) ?? null;
    return {
      unit,
      rows: ordered,
      sameFilingPrior: prior != null && prior.latest.filed === ordered[0].latest.filed,
    };
  });
  candidates.sort((left, right) => {
    const end = right.rows[0].latest.end.localeCompare(left.rows[0].latest.end);
    if (end !== 0) return end;
    if (left.sameFilingPrior !== right.sameFilingPrior) return left.sameFilingPrior ? -1 : 1;
    if (left.unit === "USD") return -1;
    if (right.unit === "USD") return 1;
    return left.unit.localeCompare(right.unit);
  });
  return candidates[0]?.rows ?? [];
}

export function instantSeries(facts: SecFact[]) {
  return latestPeriods(facts.filter(isInstant)).sort((left, right) => right.latest.end.localeCompare(left.latest.end));
}

const SHARE_FORMS = new Set(["10-K", "10-K/A", "10-Q", "10-Q/A", "20-F", "20-F/A", "40-F", "40-F/A"]);

/** Latest filed share-count instants, including quarterly filings and later restatements. */
export function shareInstantSeries(facts: SecFact[]) {
  return latestPeriods(
    facts.filter((fact) => durationDays(fact.start, fact.end) == null && SHARE_FORMS.has(fact.form ?? "")),
  ).sort((left, right) => right.latest.end.localeCompare(left.latest.end) || right.latest.filed.localeCompare(left.latest.filed));
}
