import { annualSeriesInOneCurrency, conceptFacts, discreteQuarters, extractFacts } from "../../shadow/sec/facts";
import { calculateMetrics } from "../../shadow/sec/metrics";
import { applyReconciliationToMetricRows, reconcileIssuerMetrics, reconciliationAllowsScoring } from "./canonical-reconciliation";
import { industryGroupFor } from "./score";
import { observationContinuityDecision } from "./issuer-succession";
import { companyfactsCikMatchesIssuer, filingObservationMatchesIssuer, identityAllowsFilingEvidence, normalizeCik, resolveSecurityIdentity } from "./security-identity";
import { SEC_TICKER_CONCEPTS } from "./sec-ticker-ingest";
import type { SecIngestRow } from "./sec-ingest-accounting";
import { collapseDuplicateSubmittedKeys, partitionInvalidFiledCandidates } from "./sec-ingest-accounting";
import type { IsolatedMarketStore } from "./isolated-market-store";
import { isFresh } from "./data-freshness-policy";
import { XBRL_PARSER_VERSION, type FilingObservation } from "./xbrl-observation";

export type CompanyIdentity = {
  ticker: string;
  cik: string;
  name: string;
  sector: string | null;
  industry: string | null;
  eligibleUs: boolean;
};

export type SecProvider = {
  resolveIdentity(ticker: string): Promise<CompanyIdentity | null>;
  fetchCompanyFacts(cik: string): Promise<unknown>;
  fetchLatestFiling?(cik: string): Promise<{ accession: string; filed: string } | null>;
};

function factRow(ticker: string, fact: ReturnType<typeof extractFacts>[number], method: string, retrievedAt: string): SecIngestRow {
  return {
    ticker,
    concept: fact.concept,
    period_end: fact.end,
    value: fact.value,
    unit: fact.unit,
    form: fact.form,
    accession: fact.accession,
    filed: fact.filed || null,
    method,
    retrieved_at: retrievedAt,
    validation_status: "valid",
    limitation: null,
  };
}

export function buildHistoricalFactRows(ticker: string, factsTree: unknown, retrievedAt: string): SecIngestRow[] {
  const extracted = extractFacts(factsTree as Parameters<typeof extractFacts>[0], ticker);
  const rows: SecIngestRow[] = [];
  for (const name of SEC_TICKER_CONCEPTS) {
    const found = conceptFacts(extracted, [name]);
    if (!found) continue;
    for (const period of annualSeriesInOneCurrency(found.facts)) {
      rows.push(factRow(ticker, period.latest, "annual_fact", retrievedAt));
    }
    for (const quarter of discreteQuarters(found.facts)) {
      rows.push(factRow(ticker, quarter.fact, quarter.method, retrievedAt));
    }
  }
  return collapseDuplicateSubmittedKeys(rows.filter((row) => row.value != null && Number.isFinite(Number(row.value))));
}

export function incrementalFactRows(rows: SecIngestRow[], lastFiled: string | null): SecIngestRow[] {
  if (!lastFiled) return rows;
  return rows.filter((row) => String(row.filed ?? "") > lastFiled);
}

export function lastFiledDate(rows: SecIngestRow[]): string | null {
  const dates = rows.map((row) => String(row.filed ?? "")).filter(Boolean).sort();
  return dates.at(-1) ?? null;
}

export function canonicalMetricBundle(
  ticker: string,
  factsTree: unknown,
  identity: CompanyIdentity,
  retrievedAt: string,
  splits: Array<{ date: string; factor: number }> = [],
  filingObservations: FilingObservation[] = [],
) {
  const resolved = resolveSecurityIdentity(ticker, identity.cik);
  const verified = resolved.validationStatus === "verified" ? resolved : null;
  const issuerCik = normalizeCik(identity.cik);
  const companyfactsMatchIssuer = companyfactsCikMatchesIssuer(factsTree, issuerCik);
  const usableFacts = companyfactsMatchIssuer ? factsTree : { cik: issuerCik, facts: {} };
  const extracted = extractFacts(usableFacts as Parameters<typeof extractFacts>[0], ticker);
  const group = industryGroupFor(identity.sector, identity.industry);
  const acceptedFilingObservations = identityAllowsFilingEvidence(resolved) && companyfactsMatchIssuer
    ? filingObservations.filter((row) => filingObservationMatchesIssuer(row, issuerCik) && observationContinuityDecision({
      issuerCik,
      accession: row.accession,
      entityCik: row.entityIdentifier,
    }).allowed)
    : [];
  const reconciliation = reconcileIssuerMetrics({
    ticker,
    identity: verified,
    issuerCik,
    companyfacts: companyfactsMatchIssuer ? usableFacts : factsTree,
    filingObservations: acceptedFilingObservations,
  });
  const rows = calculateMetrics(extracted, group, splits)
    .filter((metric) => metric.end)
    .map((metric) => ({
      ticker,
      concept: `metric:${metric.metric}`,
      period_end: metric.end as string,
      value: metric.accepted,
      unit: metric.unit,
      form: metric.form,
      accession: metric.accession,
      filed: metric.filed || null,
      method: metric.method,
      retrieved_at: retrievedAt,
      validation_status: metric.reliable && metric.accepted != null ? "valid" : "unsupported",
      limitation: metric.reason || null,
    }));
  const gated = applyReconciliationToMetricRows(rows, reconciliation);
  return {
    rows: feedApprovedReconciliation(ticker, gated, reconciliation, retrievedAt),
    reconciliation,
    identityStatus: resolved.validationStatus,
  };
}

export function metricRowsFromFacts(
  ticker: string,
  factsTree: unknown,
  identity: CompanyIdentity,
  retrievedAt: string,
  splits: Array<{ date: string; factor: number }> = [],
  filingObservations: FilingObservation[] = [],
): SecIngestRow[] {
  return canonicalMetricBundle(ticker, factsTree, identity, retrievedAt, splits, filingObservations).rows;
}

function feedApprovedReconciliation(
  ticker: string,
  rows: SecIngestRow[],
  reconciliation: ReturnType<typeof reconcileIssuerMetrics>,
  retrievedAt: string,
): SecIngestRow[] {
  const next = [...rows];
  for (const result of reconciliation) {
    if (!reconciliationAllowsScoring(result) || result.selected?.value == null || !result.periodEnd) continue;
    if (result.metric !== "annual_revenue" && result.metric !== "net_income") continue;
    const concept = `metric:${result.metric}`;
    const existing = next.find((row) => row.concept === concept && row.period_end === result.periodEnd);
    if (existing && existing.validation_status === "valid" && existing.value != null) continue;
    const recovered: SecIngestRow = {
      ticker,
      concept,
      period_end: result.periodEnd,
      value: result.selected.value,
      unit: result.unit,
      form: result.form,
      accession: result.accession,
      filed: result.filingDate,
      method: result.source === "filing" ? "reconciled_filing_observation" : "reconciled_companyfacts",
      retrieved_at: retrievedAt,
      validation_status: "valid",
      limitation: result.selectionReason,
    };
    if (existing) Object.assign(existing, recovered);
    else next.push(recovered);
  }
  const revenue = next.find((row) => row.concept === "metric:annual_revenue" && row.validation_status === "valid" && row.value != null);
  const income = next.find((row) => row.concept === "metric:net_income" && row.validation_status === "valid" && row.value != null && row.period_end === revenue?.period_end);
  if (revenue?.value != null && Number(revenue.value) !== 0 && income?.value != null) {
    const margin = Number(income.value) / Number(revenue.value);
    const existingMargin = next.find((row) => row.concept === "metric:net_margin" && row.period_end === revenue.period_end);
    const marginRow: SecIngestRow = {
      ticker,
      concept: "metric:net_margin",
      period_end: revenue.period_end,
      value: margin,
      unit: "pure",
      form: income.form,
      accession: income.accession,
      filed: income.filed,
      method: "same_period_as_revenue",
      retrieved_at: retrievedAt,
      validation_status: "valid",
      limitation: null,
    };
    if (existingMargin && existingMargin.validation_status !== "valid") Object.assign(existingMargin, marginRow);
    else if (!existingMargin) next.push(marginRow);
  }
  return next;
}

export async function ingestOnDemandSec(options: {
  ticker: string;
  store: IsolatedMarketStore;
  provider: SecProvider;
  now?: Date;
}): Promise<{
  identity: CompanyIdentity;
  secRequests: number;
  historical: boolean;
  accounting: Record<string, number>;
}> {
  const now = options.now ?? new Date();
  const retrievedAt = now.toISOString();
  const identity = await options.provider.resolveIdentity(options.ticker);
  if (!identity) throw new Error(`missing CIK for ${options.ticker}`);
  if (!identity.eligibleUs) throw new Error(`unsupported ticker ${options.ticker}`);

  const existing = options.store.getFacts(options.ticker).filter((row) => !String(row.concept).startsWith("metric:"));
  const historical = existing.length === 0;
  const secCache = options.store.getCache(options.ticker, "sec_fundamentals");
  if (!historical && isFresh(secCache, now)) {
    return { identity, secRequests: 1, historical: false, accounting: { unchanged_identical: existing.length } };
  }
  let secRequests = 1;
  if (!historical && options.provider.fetchLatestFiling) {
    const latest = await options.provider.fetchLatestFiling(identity.cik);
    secRequests += 1;
    const known = lastFiledDate(existing);
    if (latest && known && latest.filed <= known) {
      options.store.markCache({
        ticker: options.ticker,
        provider: "sec",
        category: "sec_fundamentals",
        retrievedAt: now,
        asOf: known,
        status: "success",
      });
      return { identity, secRequests, historical: false, accounting: { unchanged_identical: existing.length } };
    }
  }
  const factsTree = await options.provider.fetchCompanyFacts(identity.cik);
  secRequests += 1;

  const built = buildHistoricalFactRows(options.ticker, factsTree, retrievedAt);
  const { sendable, invalidFiled } = partitionInvalidFiledCandidates(built);
  const candidates = historical ? sendable : incrementalFactRows(sendable, lastFiledDate(existing));
  const accounting: Record<string, number> = {
    inserted: 0,
    updated: 0,
    unchanged_identical: 0,
    retained_equal_filed_conflict: 0,
    retained_older_or_invalid: invalidFiled.length,
  };
  for (const row of candidates) {
    const outcome = options.store.upsertFact(row);
    accounting[outcome] = (accounting[outcome] ?? 0) + 1;
  }
  const persistedCik = normalizeCik(identity.cik);
  const persistedObservations = persistedCik
    ? options.store.getFilingEvidence(persistedCik, XBRL_PARSER_VERSION).flatMap((row) => row.observations)
    : [];
  for (const row of metricRowsFromFacts(options.ticker, factsTree, identity, retrievedAt, [], persistedObservations)) {
    options.store.upsertFact(row);
  }
  const stored = options.store.getFacts(options.ticker);
  options.store.markCache({
    ticker: options.ticker,
    provider: "sec",
    category: "sec_fundamentals",
    retrievedAt: now,
    asOf: lastFiledDate(stored),
    status: stored.some((row) => String(row.concept).startsWith("metric:") && row.validation_status === "valid")
      ? "success"
      : "partial",
  });
  options.store.markCache({
    ticker: options.ticker,
    provider: "derived",
    category: "derived_metrics",
    retrievedAt: now,
    asOf: lastFiledDate(stored),
    status: "success",
  });
  return { identity, secRequests, historical, accounting };
}
