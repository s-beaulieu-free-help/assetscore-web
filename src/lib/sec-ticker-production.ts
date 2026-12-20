/** Generic single-ticker production ingestion. Closed by default. Never retries. */

import {
  businessPayloadEqual,
  classifySecIngestBatch,
  emptySecIngestCounts,
  formatPostgrestError,
  normalizeDate,
  representationComplete,
  secFactKey,
  toRecordAccounting,
  type SecIngestRow,
} from "./sec-ingest-accounting";
import {
  assertNoMetricRows,
  assertSingleTicker,
  buildFactCandidates,
  parseAuthorizedTicker,
  type SecTickerFactsClient,
  type SecTickerScope,
} from "./sec-ticker-ingest";
import {
  fingerprintSecFact,
  hashManifest,
  SEC_TICKER_MANIFEST_SCHEMA,
  type SecTickerManifest,
  type SecTickerManifestCandidate,
} from "./sec-ticker-manifest";
import {
  assertRestrictedIngestUrl,
  createRestrictedIngestClient,
  loadRestrictedIngestCa,
} from "./sec-ticker-ingest-client";

export const PRODUCTION_PROJECT_REF = "egmjrygfanjnsfldzmsy";
export const TEST_PROJECT_REF = "ynuflqniiwkpcxjtbnto";

const MANIFEST_FIELDS = new Set([
  "schemaVersion",
  "ticker",
  "cik",
  "concepts",
  "periodRange",
  "filingCutoff",
  "candidateCount",
  "candidates",
  "manifestHash",
]);
const MANIFEST_CANDIDATE_FIELDS = new Set([
  "ticker",
  "concept",
  "period_end",
  "method",
  "filed",
  "fingerprint",
  "expectedOutcome",
  "unresolved",
]);
const UPSERT_FIELDS = new Set([
  "ticker",
  "concept",
  "period_end",
  "method",
  "value",
  "unit",
  "form",
  "accession",
  "filed",
  "retrieved_at",
  "validation_status",
  "limitation",
]);

export type ProductionAuthorization = {
  ticker: string;
  cik: string;
  filingCutoff: string;
  manifestHash: string;
  keys: string[];
  enabled: boolean;
};

export type ProductionCliArgs = {
  ticker: string;
  manifestPath: string;
  manifestHash: string | null;
  cik: string | null;
  execute: boolean;
  authorizeProduction: boolean;
};

export type ProductionManifestVerification = {
  ok: boolean;
  errors: string[];
  recalculatedHash: string;
  sendable: SecIngestRow[];
};

export type ProductionDryRunReport = {
  mode: "dry-run";
  status: "ok" | "rejected";
  ticker: string;
  cik: string;
  manifestHash: string;
  candidateCount: number;
  candidateKeys: string[];
  expectedAccounting: ReturnType<typeof toRecordAccounting>;
  manifestVerification: { ok: boolean; errors: string[]; recalculatedHash: string };
  writesAttempted: 0;
  retried: false;
};

export type ProductionExecuteReport = {
  mode: "execute";
  status: "ok" | "rejected" | "ambiguous" | "stopped";
  ticker: string;
  cik: string;
  manifestHash: string;
  candidateCount: number;
  writesAttempted: number;
  accounting: ReturnType<typeof toRecordAccounting>;
  categories: Record<string, string>;
  stoppedOnError: boolean;
  retried: false;
  error: string | null;
};

function padCik(cik: string): string {
  return String(cik || "").padStart(10, "0");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function parseProductionCliArgs(argv: string[]): ProductionCliArgs {
  const tickerFlags: string[] = [];
  let manifestPath = "";
  let manifestHash: string | null = null;
  let cik: string | null = null;
  let execute = false;
  let authorizeProduction = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--execute") {
      execute = true;
      continue;
    }
    if (arg === "--authorize-production") {
      authorizeProduction = true;
      continue;
    }
    if (arg === "--allowProduction" || arg === "--allow-production") {
      throw new Error("unrestricted allowProduction is rejected");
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
    if (arg === "--manifest-hash") {
      manifestHash = argv[index + 1] ?? "";
      index += 1;
      continue;
    }
    if (arg.startsWith("--manifest-hash=")) {
      manifestHash = arg.slice("--manifest-hash=".length);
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
  return {
    ticker: parseAuthorizedTicker(tickerFlags[0]),
    manifestPath,
    manifestHash,
    cik,
    execute,
    authorizeProduction,
  };
}

export function assertManifestShape(raw: unknown): SecTickerManifest {
  if (!isRecord(raw)) throw new Error("manifest must be an object");
  for (const key of Object.keys(raw)) {
    if (!MANIFEST_FIELDS.has(key)) throw new Error(`unexpected manifest field ${key}`);
  }
  if (raw.schemaVersion !== SEC_TICKER_MANIFEST_SCHEMA) throw new Error("unsupported schemaVersion");
  if (typeof raw.filingCutoff !== "string" || !normalizeDate(raw.filingCutoff)) {
    throw new Error("missing filing cutoff");
  }
  if (!Array.isArray(raw.candidates)) throw new Error("manifest candidates are required");
  const tickers = new Set<string>();
  const keys = new Set<string>();
  for (const item of raw.candidates) {
    if (!isRecord(item)) throw new Error("candidate must be an object");
    for (const key of Object.keys(item)) {
      if (!MANIFEST_CANDIDATE_FIELDS.has(key)) throw new Error(`unexpected candidate field ${key}`);
    }
    const ticker = String(item.ticker ?? "");
    tickers.add(ticker);
    const candidateKey = `${ticker}|${item.concept}|${item.period_end}|${item.method}`;
    if (keys.has(candidateKey)) throw new Error("manifest contains duplicate primary keys");
    keys.add(candidateKey);
  }
  if (tickers.size !== 1) throw new Error("mixed-ticker manifest rejected");
  return raw as SecTickerManifest;
}

export function assertUpsertFields(row: SecIngestRow): void {
  for (const key of Object.keys(row)) {
    if (!UPSERT_FIELDS.has(key)) throw new Error(`unauthorized candidate field ${key}`);
  }
}

export function verifyProductionManifest(options: {
  rawManifest: unknown;
  ticker: string;
  cik: string;
  factsTree: unknown;
  expectedHash?: string | null;
}): ProductionManifestVerification {
  const errors: string[] = [];
  let manifest: SecTickerManifest;
  try {
    manifest = assertManifestShape(options.rawManifest);
  } catch (error) {
    return {
      ok: false,
      errors: [error instanceof Error ? error.message : "manifest shape rejected"],
      recalculatedHash: "",
      sendable: [],
    };
  }

  const ticker = parseAuthorizedTicker(options.ticker);
  const cik = padCik(options.cik);
  const recalculatedHash = hashManifest(manifest);
  if (manifest.manifestHash !== recalculatedHash) errors.push("manifest hash is invalid");
  if (options.expectedHash && options.expectedHash !== recalculatedHash) errors.push("manifest hash mismatch");
  if (manifest.ticker !== ticker) errors.push("manifest ticker differs");
  if (padCik(manifest.cik) !== cik) errors.push("manifest CIK differs");
  if (manifest.candidateCount !== manifest.candidates.length) {
    errors.push("manifest candidateCount does not match candidate list");
  }

  const scope: SecTickerScope = {
    ticker,
    cik,
    concepts: manifest.concepts,
    periodMin: manifest.periodRange.min,
    periodMax: manifest.periodRange.max,
    filingCutoff: manifest.filingCutoff,
  };
  const reconstructed = buildFactCandidates({ ticker, factsTree: options.factsTree, scope }).sendable;
  const reconstructedByKey = new Map(reconstructed.map((row) => [secFactKey(row), row]));
  const sendable: SecIngestRow[] = [];

  for (const candidate of manifest.candidates) {
    const key = secFactKey(candidate);
    const row = reconstructedByKey.get(key);
    if (!row) {
      errors.push(`missing candidate ${key}`);
      continue;
    }
    if (candidate.ticker !== ticker || row.ticker !== ticker) errors.push(`cross-ticker candidate ${key}`);
    if (candidate.fingerprint !== fingerprintSecFact(row)) errors.push(`fingerprint differs for ${key}`);
    if ((normalizeDate(candidate.filed) ?? candidate.filed) !== (normalizeDate(row.filed) ?? row.filed ?? null)) {
      errors.push(`filed date differs for ${key}`);
    }
    if (!row.accession) errors.push(`unauthorized accession for ${key}`);
    const filed = normalizeDate(row.filed);
    if (!filed) errors.push(`missing filing cutoff for ${key}`);
    if (filed && filed > manifest.filingCutoff) errors.push(`filing after cutoff for ${key}`);
    if (!manifest.concepts.includes(candidate.concept) || !manifest.concepts.includes(row.concept)) {
      errors.push(`out-of-scope concept ${candidate.concept}`);
    }
    const period = normalizeDate(row.period_end) ?? row.period_end;
    if (period < manifest.periodRange.min || period > manifest.periodRange.max) {
      errors.push(`out-of-scope period ${period}`);
    }
    try {
      assertUpsertFields(row);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : "unauthorized candidate field");
    }
    sendable.push(row);
  }

  if (sendable.length !== manifest.candidateCount) errors.push("candidate count differs");
  return { ok: errors.length === 0, errors, recalculatedHash, sendable };
}

function predictAccounting(candidates: SecIngestRow[], existing: SecIngestRow[], manifest: SecTickerManifest) {
  const counts = emptySecIngestCounts();
  if (existing.length) {
    const existingByKey = new Map(existing.map((row) => [secFactKey(row), row]));
    for (const candidate of candidates) {
      const current = existingByKey.get(secFactKey(candidate)) ?? null;
      if (!current) counts.inserted += 1;
      else if (businessPayloadEqual(current, candidate)) counts.unchanged_identical += 1;
      else {
        const incomingFiled = normalizeDate(candidate.filed);
        const existingFiled = normalizeDate(current.filed);
        if (current.validation_status === "valid" && existingFiled && incomingFiled && incomingFiled > existingFiled) {
          counts.updated += 1;
        } else if (
          current.validation_status === "valid" &&
          existingFiled &&
          incomingFiled &&
          existingFiled === incomingFiled
        ) {
          counts.retained_equal_filed_conflict += 1;
        } else {
          counts.retained_older_or_invalid += 1;
        }
      }
    }
    return toRecordAccounting(counts);
  }
  for (const candidate of manifest.candidates) {
    if (candidate.expectedOutcome === "records_inserted") counts.inserted += 1;
    else if (candidate.expectedOutcome === "records_updated") counts.updated += 1;
    else if (candidate.expectedOutcome === "records_unchanged") counts.unchanged_identical += 1;
    else if (candidate.expectedOutcome === "records_retained_conflict") counts.retained_equal_filed_conflict += 1;
    else counts.retained_older_or_invalid += 1;
  }
  return toRecordAccounting(counts);
}

export function dryRunProductionTickerIngest(options: {
  ticker: string;
  cik: string;
  factsTree: unknown;
  rawManifest: unknown;
  expectedHash?: string | null;
  existing?: SecIngestRow[];
}): ProductionDryRunReport {
  const verification = verifyProductionManifest({
    rawManifest: options.rawManifest,
    ticker: options.ticker,
    cik: options.cik,
    factsTree: options.factsTree,
    expectedHash: options.expectedHash,
  });
  const manifest = options.rawManifest as SecTickerManifest;
  return {
    mode: "dry-run",
    status: verification.ok ? "ok" : "rejected",
    ticker: parseAuthorizedTicker(options.ticker),
    cik: padCik(options.cik),
    manifestHash: verification.recalculatedHash,
    candidateCount: verification.sendable.length,
    candidateKeys: verification.sendable.map((row) => secFactKey(row)).sort(),
    expectedAccounting: verification.ok
      ? predictAccounting(verification.sendable, options.existing ?? [], manifest)
      : toRecordAccounting(emptySecIngestCounts()),
    manifestVerification: {
      ok: verification.ok,
      errors: verification.errors,
      recalculatedHash: verification.recalculatedHash,
    },
    writesAttempted: 0,
    retried: false,
  };
}

export function assertProductionExecutionGate(options: {
  execute: boolean;
  authorizeProduction: boolean;
  manifestHash: string | null;
  verifiedHash: string;
  databaseUrl: string;
  caPath: string | undefined;
}): void {
  if (!options.execute) throw new Error("execution requires the explicit --execute flag");
  if (!options.authorizeProduction) throw new Error("production execution requires --authorize-production");
  if (!options.manifestHash) throw new Error("explicit manifest hash verification is required");
  if (options.manifestHash !== options.verifiedHash) throw new Error("manifest hash mismatch");
  if (!options.databaseUrl) throw new Error("restricted ingest identity is unavailable");
  if (options.databaseUrl.includes("service_role") || options.databaseUrl.includes("postgres.")) {
    throw new Error("service_role and owner logins are rejected");
  }
  if (!options.databaseUrl.includes(PRODUCTION_PROJECT_REF)) {
    throw new Error("production execution requires the production project ref");
  }
  if (!options.caPath) throw new Error("TLS CA certificate is unavailable");
  loadRestrictedIngestCa(options.caPath);
  assertRestrictedIngestUrl(options.databaseUrl, { allowProduction: true });
}

export async function createAuthorizedProductionClient(options: {
  databaseUrl: string;
  manifestHash: string;
  gatePassed: boolean;
}) {
  if (!options.gatePassed) throw new Error("production permission was not granted");
  return createRestrictedIngestClient({
    databaseUrl: options.databaseUrl,
    manifestHash: options.manifestHash,
    allowProduction: true,
  });
}

function applyAuthorization(authorization: ProductionAuthorization | undefined, hash: string, rows: SecIngestRow[]) {
  if (!authorization || !authorization.enabled) throw new Error("unauthorized ticker");
  if (authorization.manifestHash !== hash) throw new Error("unauthorized manifest hash");
  const allowed = new Set(authorization.keys);
  for (const row of rows) {
    if (row.ticker !== authorization.ticker) throw new Error("unauthorized ticker");
    if (!allowed.has(secFactKey(row))) throw new Error("unauthorized candidate key");
    const filed = normalizeDate(row.filed);
    if (!filed || filed > authorization.filingCutoff) throw new Error("filing cutoff rejected");
    if (!row.accession) throw new Error("unauthorized accession");
    assertUpsertFields(row);
  }
}

export async function executeProductionTickerIngest(options: {
  ticker: string;
  cik: string;
  factsTree: unknown;
  rawManifest: unknown;
  expectedHash: string;
  client: SecTickerFactsClient;
  executeFlag: boolean;
  authorizeProduction: boolean;
  authorization?: ProductionAuthorization;
}): Promise<ProductionExecuteReport> {
  const ticker = parseAuthorizedTicker(options.ticker);
  const cik = padCik(options.cik);
  const empty = toRecordAccounting(emptySecIngestCounts());
  const rejected = (error: string): ProductionExecuteReport => ({
    mode: "execute",
    status: "rejected",
    ticker,
    cik,
    manifestHash: options.expectedHash,
    candidateCount: 0,
    writesAttempted: 0,
    accounting: empty,
    categories: {},
    stoppedOnError: true,
    retried: false,
    error,
  });

  if (!options.executeFlag) return rejected("execution requires the explicit --execute flag");
  if (!options.authorizeProduction) return rejected("production execution requires --authorize-production");
  if (options.client.kind !== "isolated-test" && options.client.kind !== "restricted-ingest") {
    return rejected("production execution is blocked");
  }

  const verification = verifyProductionManifest({
    rawManifest: options.rawManifest,
    ticker,
    cik,
    factsTree: options.factsTree,
    expectedHash: options.expectedHash,
  });
  if (!verification.ok) return rejected(`manifest verification failed: ${verification.errors.join("; ")}`);

  const sendable = verification.sendable;
  try {
    assertNoMetricRows(sendable);
    assertSingleTicker(sendable, ticker);
    if (options.authorization) {
      applyAuthorization(options.authorization, verification.recalculatedHash, sendable);
    } else if (options.client.kind === "isolated-test") {
      throw new Error("unauthorized ticker");
    }
  } catch (error) {
    return rejected(error instanceof Error ? error.message : "authorization rejected");
  }

  let existing: SecIngestRow[];
  try {
    existing = await options.client.fetchTickerFacts(ticker);
  } catch (error) {
    return rejected(error instanceof Error ? error.message : "client authorization failure");
  }

  let writesAttempted = 0;
  try {
    writesAttempted = 1;
    const { data, error } = await options.client.upsertFacts(sendable);
    if (error || !data) {
      return {
        mode: "execute",
        status: "ambiguous",
        ticker,
        cik,
        manifestHash: verification.recalculatedHash,
        candidateCount: sendable.length,
        writesAttempted,
        accounting: toRecordAccounting(
          classifySecIngestBatch({ submitted: sendable, existing, returned: null, databaseError: true }).counts,
        ),
        categories: {},
        stoppedOnError: true,
        retried: false,
        error: error ? formatPostgrestError(error) : "restricted upsert failed",
      };
    }
    if (!representationComplete(sendable, data) || data.some((row) => row.ticker !== ticker)) {
      return {
        mode: "execute",
        status: "ambiguous",
        ticker,
        cik,
        manifestHash: verification.recalculatedHash,
        candidateCount: sendable.length,
        writesAttempted,
        accounting: toRecordAccounting(emptySecIngestCounts()),
        categories: {},
        stoppedOnError: true,
        retried: false,
        error: "returned rows did not prove the stored outcome",
      };
    }
    const classified = classifySecIngestBatch({ submitted: sendable, existing, returned: data });
    return {
      mode: "execute",
      status: "ok",
      ticker,
      cik,
      manifestHash: verification.recalculatedHash,
      candidateCount: sendable.length,
      writesAttempted,
      accounting: toRecordAccounting(classified.counts),
      categories: classified.categories,
      stoppedOnError: false,
      retried: false,
      error: null,
    };
  } catch (error) {
    return {
      mode: "execute",
      status: writesAttempted > 0 ? "ambiguous" : "stopped",
      ticker,
      cik,
      manifestHash: verification.recalculatedHash,
      candidateCount: sendable.length,
      writesAttempted,
      accounting: toRecordAccounting(emptySecIngestCounts()),
      categories: {},
      stoppedOnError: true,
      retried: false,
      error: error instanceof Error ? error.message : "production execution failed",
    };
  }
}

export function applyIsolatedTrigger(existing: SecIngestRow | undefined, incoming: SecIngestRow): SecIngestRow {
  if (!existing) return incoming;
  if (incoming.value == null && existing.value != null && existing.validation_status === "valid") return existing;
  if (existing.validation_status === "valid") {
    if (incoming.filed == null || incoming.filed === "") return existing;
    const oldFiled = normalizeDate(existing.filed);
    const newFiled = normalizeDate(incoming.filed);
    if (oldFiled && newFiled && oldFiled >= newFiled) return existing;
  }
  return incoming;
}

export function createIsolatedProductionClient(
  seed: SecIngestRow[] = [],
  options: {
    authorization?: ProductionAuthorization;
    failFetch?: boolean;
    failUpsert?: boolean;
    throwOnUpsert?: boolean;
    incompleteReturn?: boolean;
  } = {},
): SecTickerFactsClient & { writes: number; store: Map<string, SecIngestRow> } {
  const store = new Map(seed.map((item) => [secFactKey(item), { ...item }]));
  return {
    kind: "isolated-test",
    writes: 0,
    store,
    async fetchTickerFacts(ticker: string) {
      if (options.failFetch) throw new Error("permission denied for table sec_statement_facts");
      return [...store.values()].filter((item) => item.ticker === ticker && !item.concept.startsWith("metric:"));
    },
    async upsertFacts(rows: SecIngestRow[]) {
      this.writes += 1;
      if (options.throwOnUpsert) throw new Error("connection lost after write start");
      if (options.failUpsert) return { data: null, error: { message: "simulated database error", code: "57014" } };
      if (options.authorization) {
        try {
          applyAuthorization(options.authorization, options.authorization.manifestHash, rows);
        } catch (error) {
          return { data: null, error: { message: error instanceof Error ? error.message : "authorization rejected" } };
        }
      }
      const returned: SecIngestRow[] = [];
      for (const incoming of rows) {
        const key = secFactKey(incoming);
        const stored = applyIsolatedTrigger(store.get(key), incoming);
        store.set(key, stored);
        returned.push(stored);
      }
      if (options.incompleteReturn) return { data: returned.slice(0, Math.max(returned.length - 1, 0)), error: null };
      return { data: returned, error: null };
    },
  };
}

export function toIngestRow(row: Record<string, unknown>): SecIngestRow {
  return {
    ticker: String(row.ticker),
    concept: String(row.concept),
    period_end: String(row.period_end).slice(0, 10),
    method: String(row.method),
    value: row.value == null ? null : Number(row.value),
    unit: (row.unit as string | null) ?? null,
    form: (row.form as string | null) ?? null,
    accession: (row.accession as string | null) ?? null,
    filed: row.filed == null ? null : String(row.filed).slice(0, 10),
    retrieved_at: row.retrieved_at == null ? null : String(row.retrieved_at),
    validation_status: (row.validation_status as string | null) ?? null,
    limitation: (row.limitation as string | null) ?? null,
  };
}

export type { SecTickerManifestCandidate };
