/** Dedicated single-ticker SEC fact ingestion. Never selects the trigger winner. */

import { parseTicker } from "./stocks";
import { annualSeriesInOneCurrency, conceptFacts, discreteQuarters, extractFacts, type SecFact } from "../../shadow/sec/facts";
import {
  businessPayloadEqual,
  classifyInvalidFiledCandidates,
  classifySecIngestBatch,
  collapseDuplicateSubmittedKeys,
  emptySecIngestCounts,
  formatPostgrestError,
  normalizeDate,
  partitionInvalidFiledCandidates,
  representationComplete,
  secFactKey,
  toRecordAccounting,
  type SecIngestRow,
} from "./sec-ingest-accounting";
import {
  fingerprintSecFact,
  verifyManifestAgainstCandidates,
  type SecTickerManifest,
} from "./sec-ticker-manifest";

export const SEC_TICKER_CONCEPTS = [
  "Revenues", "SalesRevenueNet", "RevenueFromContractWithCustomerExcludingAssessedTax", "RevenueFromContractWithCustomerIncludingAssessedTax", "Revenue",
  "RealEstateRevenueNet", "InterestIncomeExpenseNet", "NoninterestIncome", "NetIncomeLoss", "ProfitLoss", "OperatingIncomeLoss", "OperatingProfitLoss",
  "RevenuesNetOfInterestExpense", "RegulatedAndUnregulatedOperatingRevenue", "OperatingLeasesIncomeStatementLeaseRevenue", "OperatingLeaseLeaseIncome",
  "Assets", "AssetsCurrent", "CurrentAssets", "Liabilities", "LiabilitiesCurrent", "CurrentLiabilities",
  "StockholdersEquity", "Equity", "LongTermDebt", "LongTermDebtNoncurrent", "DebtCurrent", "LongTermDebtCurrent", "ShortTermBorrowings",
  "CashAndCashEquivalentsAtCarryingValue", "Cash", "NetCashProvidedByUsedInOperatingActivities", "CommonStockSharesOutstanding", "EntityCommonStockSharesOutstanding",
  "EarningsPerShareDiluted", "WeightedAverageNumberOfDilutedSharesOutstanding", "InventoryNet", "InterestExpense",
  "GainLossOnExtinguishmentOfDebt", "GainsLossesOnExtinguishmentOfDebt", "GainsLossesOnRestructuringOfDebt", "GainLossOnRestructuringOfDebt", "RestrictedCashAndCashEquivalentsAtCarryingValue",
];

const FORBIDDEN_TICKERS = new Set(["ALL", "UNIVERSE", "*", "ANY"]);

export type SecTickerClientKind = "isolated-test" | "restricted-ingest";

export type SecTickerFactsClient = {
  kind: SecTickerClientKind;
  fetchTickerFacts(ticker: string): Promise<SecIngestRow[]>;
  upsertFacts(rows: SecIngestRow[]): Promise<{
    data: SecIngestRow[] | null;
    error: { message?: string; code?: string; details?: string; hint?: string } | null;
  }>;
};

export type SecTickerScope = {
  ticker: string;
  cik: string;
  concepts: string[];
  periodMin: string;
  periodMax: string;
  filingCutoff: string;
};

export type SecTickerDryRunReport = {
  mode: "dry-run";
  ticker: string;
  cik: string;
  candidateCount: number;
  candidateKeys: string[];
  expectedAccounting: ReturnType<typeof toRecordAccounting>;
  proposedOperations: string[];
  manifestVerification: { ok: boolean; errors: string[]; recalculatedHash: string };
  writesAttempted: 0;
  metricsWritten: 0;
};

export type SecTickerExecuteReport = {
  mode: "execute";
  ticker: string;
  cik: string;
  candidateCount: number;
  writesAttempted: number;
  accounting: ReturnType<typeof toRecordAccounting>;
  stoppedOnError: boolean;
  error: string | null;
};

function factRow(ticker: string, fact: SecFact, method: string, retrievedAt: string): SecIngestRow {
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

export function parseAuthorizedTicker(raw: string | null | undefined): string {
  if (raw == null) throw new Error("exactly one ticker is required");
  const text = String(raw).trim();
  if (!text) throw new Error("exactly one ticker is required");
  if (/[,\s]/.test(text)) throw new Error("multiple tickers are rejected");
  const upper = text.toUpperCase();
  if (FORBIDDEN_TICKERS.has(upper) || upper.includes("*")) throw new Error("universe-wide ticker values are rejected");
  const ticker = parseTicker(text);
  if (!ticker) throw new Error("malformed ticker");
  return ticker;
}

export function parseTickerCliArgs(argv: string[]): {
  ticker: string;
  manifestPath: string;
  execute: boolean;
  cik: string | null;
} {
  const tickerFlags: string[] = [];
  let manifestPath = "";
  let execute = false;
  let cik: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--execute") {
      execute = true;
      continue;
    }
    if (arg === "--ticker") {
      tickerFlags.push(argv[index + 1] ?? "");
      index += 1;
      continue;
    }
    if (arg.startsWith("--ticker=")) {
      tickerFlags.push(arg.slice("--ticker=".length));
      continue;
    }
    if (arg === "--manifest") {
      manifestPath = argv[index + 1] ?? "";
      index += 1;
      continue;
    }
    if (arg.startsWith("--manifest=")) {
      manifestPath = arg.slice("--manifest=".length);
      continue;
    }
    if (arg === "--cik") {
      cik = argv[index + 1] ?? "";
      index += 1;
      continue;
    }
    if (!arg.startsWith("-")) tickerFlags.push(arg);
  }
  if (tickerFlags.length === 0) throw new Error("exactly one ticker is required");
  if (tickerFlags.length > 1) throw new Error("multiple tickers are rejected");
  if (!manifestPath) throw new Error("approved candidate manifest is required");
  return { ticker: parseAuthorizedTicker(tickerFlags[0]), manifestPath, execute, cik };
}

export function assertNoMetricRows(rows: SecIngestRow[]): void {
  for (const row of rows) {
    if (row.concept.startsWith("metric:") || row.method.startsWith("metric:")) {
      throw new Error(`metric write blocked for ${secFactKey(row)}`);
    }
  }
}

export function assertSingleTicker(rows: SecIngestRow[], ticker: string): void {
  for (const row of rows) {
    if (row.ticker !== ticker) throw new Error(`cross-ticker candidate rejected: ${row.ticker}`);
  }
}

export function buildFactCandidates(options: {
  ticker: string;
  factsTree: unknown;
  scope: SecTickerScope;
  retrievedAt?: string;
}): { sendable: SecIngestRow[]; invalidFiled: SecIngestRow[] } {
  const ticker = parseAuthorizedTicker(options.ticker);
  if (options.scope.ticker !== ticker) throw new Error("scope ticker differs");
  const extracted = extractFacts(options.factsTree as Parameters<typeof extractFacts>[0], ticker);
  const retrievedAt = options.retrievedAt ?? "1970-01-01T00:00:00.000Z";
  const rows: SecIngestRow[] = [];
  for (const name of SEC_TICKER_CONCEPTS) {
    if (!options.scope.concepts.includes(name)) continue;
    const found = conceptFacts(extracted, [name]);
    if (!found) continue;
    for (const period of annualSeriesInOneCurrency(found.facts)) {
      rows.push(factRow(ticker, period.latest, "annual_fact", retrievedAt));
    }
    for (const quarter of discreteQuarters(found.facts)) {
      rows.push(factRow(ticker, quarter.fact, quarter.method, retrievedAt));
    }
  }
  const bounded = rows.filter((row) => {
    const period = normalizeDate(row.period_end) ?? row.period_end;
    const filed = normalizeDate(row.filed);
    return (
      period >= options.scope.periodMin &&
      period <= options.scope.periodMax &&
      filed != null &&
      filed <= options.scope.filingCutoff
    );
  });
  const filtered = bounded.filter((row) => row.value != null && Number.isFinite(Number(row.value)));
  const collapsed = collapseDuplicateSubmittedKeys(filtered);
  assertSingleTicker(collapsed, ticker);
  assertNoMetricRows(collapsed);
  return partitionInvalidFiledCandidates(collapsed);
}

function predictCategory(candidate: SecIngestRow, existing: SecIngestRow | null): string {
  if (!existing) return "records_inserted";
  if (businessPayloadEqual(existing, candidate)) return "records_unchanged";
  const incomingFiled = normalizeDate(candidate.filed);
  const existingFiled = normalizeDate(existing.filed);
  if (!incomingFiled) return "records_retained_older_or_invalid";
  if (existing.validation_status === "valid" && existingFiled && incomingFiled && existingFiled > incomingFiled) {
    return "records_retained_older_or_invalid";
  }
  if (existing.validation_status === "valid" && existingFiled && incomingFiled && existingFiled === incomingFiled) {
    return "records_retained_conflict";
  }
  if (existing.validation_status === "valid" && existingFiled && incomingFiled && incomingFiled > existingFiled) {
    return "records_updated";
  }
  return "records_retained_older_or_invalid";
}

export function dryRunTickerIngest(options: {
  ticker: string;
  cik: string;
  factsTree: unknown;
  manifest: SecTickerManifest;
  existing?: SecIngestRow[];
}): SecTickerDryRunReport {
  const ticker = parseAuthorizedTicker(options.ticker);
  const scope: SecTickerScope = {
    ticker,
    cik: options.cik,
    concepts: options.manifest.concepts,
    periodMin: options.manifest.periodRange.min,
    periodMax: options.manifest.periodRange.max,
    filingCutoff: options.manifest.filingCutoff,
  };
  const { sendable, invalidFiled } = buildFactCandidates({ ticker, factsTree: options.factsTree, scope });
  const verification = verifyManifestAgainstCandidates({
    manifest: options.manifest,
    ticker,
    cik: options.cik,
    candidates: sendable,
  });
  const counts = emptySecIngestCounts();
  counts.retained_older_or_invalid += invalidFiled.length;
  if (options.existing) {
    const existingByKey = new Map(options.existing.map((row) => [secFactKey(row), row]));
    for (const candidate of sendable) {
      const predicted = predictCategory(candidate, existingByKey.get(secFactKey(candidate)) ?? null);
      if (predicted === "records_inserted") counts.inserted += 1;
      else if (predicted === "records_updated") counts.updated += 1;
      else if (predicted === "records_unchanged") counts.unchanged_identical += 1;
      else if (predicted === "records_retained_conflict") counts.retained_equal_filed_conflict += 1;
      else counts.retained_older_or_invalid += 1;
    }
  } else if (verification.ok) {
    for (const candidate of options.manifest.candidates) {
      if (candidate.expectedOutcome === "records_inserted") counts.inserted += 1;
      else if (candidate.expectedOutcome === "records_updated") counts.updated += 1;
      else if (candidate.expectedOutcome === "records_unchanged") counts.unchanged_identical += 1;
      else if (candidate.expectedOutcome === "records_retained_conflict") counts.retained_equal_filed_conflict += 1;
      else counts.retained_older_or_invalid += 1;
    }
  }
  return {
    mode: "dry-run",
    ticker,
    cik: options.cik,
    candidateCount: sendable.length,
    candidateKeys: sendable.map((row) => secFactKey(row)).sort(),
    expectedAccounting: toRecordAccounting(counts),
    proposedOperations: verification.ok
      ? [`upsert ${sendable.length} fact rows for ${ticker} on ticker,concept,period_end,method`]
      : [],
    manifestVerification: verification,
    writesAttempted: 0,
    metricsWritten: 0,
  };
}

function assertIsolatedClient(client: SecTickerFactsClient | null | undefined): asserts client is SecTickerFactsClient {
  if (!client) throw new Error("execution requires an injected isolated test client");
  if (client.kind !== "isolated-test" && client.kind !== "restricted-ingest") {
    throw new Error("production execution is blocked");
  }
}

export async function executeTickerIngest(options: {
  ticker: string;
  cik: string;
  factsTree: unknown;
  manifest: SecTickerManifest;
  client: SecTickerFactsClient;
  executeFlag: boolean;
}): Promise<SecTickerExecuteReport> {
  if (!options.executeFlag) throw new Error("execution requires the explicit --execute flag");
  const ticker = parseAuthorizedTicker(options.ticker);
  assertIsolatedClient(options.client);
  const dryRun = dryRunTickerIngest({
    ticker,
    cik: options.cik,
    factsTree: options.factsTree,
    manifest: options.manifest,
  });
  if (!dryRun.manifestVerification.ok) {
    throw new Error(`manifest verification failed: ${dryRun.manifestVerification.errors.join("; ")}`);
  }
  const scope: SecTickerScope = {
    ticker,
    cik: options.cik,
    concepts: options.manifest.concepts,
    periodMin: options.manifest.periodRange.min,
    periodMax: options.manifest.periodRange.max,
    filingCutoff: options.manifest.filingCutoff,
  };
  const retrievedAt = new Date().toISOString();
  const { sendable, invalidFiled } = buildFactCandidates({
    ticker,
    factsTree: options.factsTree,
    scope,
    retrievedAt,
  });
  const verification = verifyManifestAgainstCandidates({
    manifest: options.manifest,
    ticker,
    cik: options.cik,
    candidates: sendable,
  });
  if (!verification.ok) throw new Error(`manifest verification failed: ${verification.errors.join("; ")}`);
  assertNoMetricRows(sendable);
  assertSingleTicker(sendable, ticker);

  const counts = emptySecIngestCounts();
  const invalid = classifyInvalidFiledCandidates(invalidFiled);
  counts.retained_older_or_invalid += invalid.counts.retained_older_or_invalid;

  let existing: SecIngestRow[];
  try {
    existing = await options.client.fetchTickerFacts(ticker);
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : "client authorization failure");
  }
  assertSingleTicker(existing, ticker);

  const existingByKey = new Map(existing.map((row) => [secFactKey(row), row]));
  let writesAttempted = 0;
  for (let index = 0; index < sendable.length; index += 400) {
    const slice = sendable.slice(index, index + 400);
    assertNoMetricRows(slice);
    assertSingleTicker(slice, ticker);
    const snapshot = [...existingByKey.values()];
    writesAttempted += 1;
    const { data, error } = await options.client.upsertFacts(slice);
    if (error) {
      const classified = classifySecIngestBatch({
        submitted: slice,
        existing: snapshot,
        returned: null,
        databaseError: true,
      });
      for (const key of Object.keys(counts) as Array<keyof typeof counts>) counts[key] += classified.counts[key];
      return {
        mode: "execute",
        ticker,
        cik: options.cik,
        candidateCount: sendable.length,
        writesAttempted,
        accounting: toRecordAccounting(counts),
        stoppedOnError: true,
        error: formatPostgrestError(error),
      };
    }
    const returned = data ?? [];
    if (returned.some((row) => row.ticker !== ticker)) {
      return {
        mode: "execute",
        ticker,
        cik: options.cik,
        candidateCount: sendable.length,
        writesAttempted,
        accounting: toRecordAccounting(counts),
        stoppedOnError: true,
        error: `cross-ticker mutation rejected`,
      };
    }
    const classified = classifySecIngestBatch({ submitted: slice, existing: snapshot, returned });
    for (const key of Object.keys(counts) as Array<keyof typeof counts>) counts[key] += classified.counts[key];
    if (!representationComplete(slice, returned)) {
      return {
        mode: "execute",
        ticker,
        cik: options.cik,
        candidateCount: sendable.length,
        writesAttempted,
        accounting: toRecordAccounting(counts),
        stoppedOnError: true,
        error: `upsert representation incomplete for ${ticker}`,
      };
    }
    for (const row of returned) {
      if (row.ticker !== ticker) {
        return {
          mode: "execute",
          ticker,
          cik: options.cik,
          candidateCount: sendable.length,
          writesAttempted,
          accounting: toRecordAccounting(counts),
          stoppedOnError: true,
          error: `cross-ticker mutation rejected: ${row.ticker}`,
        };
      }
      existingByKey.set(secFactKey(row), row);
    }
  }

  return {
    mode: "execute",
    ticker,
    cik: options.cik,
    candidateCount: sendable.length,
    writesAttempted,
    accounting: toRecordAccounting(counts),
    stoppedOnError: false,
    error: null,
  };
}

export function candidateFingerprint(row: SecIngestRow): string {
  return fingerprintSecFact(row);
}
