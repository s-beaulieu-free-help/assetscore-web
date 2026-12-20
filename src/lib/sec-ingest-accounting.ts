/** Row-level SEC ingest accounting. Classification never decides writes. */

export const SEC_FACT_ACCOUNTING_COLUMNS =
  "ticker,concept,period_end,method,value,unit,form,accession,filed,retrieved_at,validation_status,limitation";

export type SecIngestRow = {
  ticker: string;
  concept: string;
  period_end: string;
  method: string;
  value?: number | string | null;
  unit?: string | null;
  form?: string | null;
  accession?: string | null;
  filed?: string | null;
  retrieved_at?: string | null;
  validation_status?: string | null;
  limitation?: string | null;
};

export type SecIngestCategory =
  | "inserted"
  | "updated"
  | "unchanged_identical"
  | "retained_equal_filed_conflict"
  | "retained_older_or_invalid"
  | "database_errors";

export type SecIngestCounts = Record<SecIngestCategory, number>;

export function emptySecIngestCounts(): SecIngestCounts {
  return {
    inserted: 0,
    updated: 0,
    unchanged_identical: 0,
    retained_equal_filed_conflict: 0,
    retained_older_or_invalid: 0,
    database_errors: 0,
  };
}

export function addSecIngestCounts(target: SecIngestCounts, extra: SecIngestCounts): SecIngestCounts {
  for (const key of Object.keys(target) as SecIngestCategory[]) {
    target[key] += extra[key];
  }
  return target;
}

export function secFactKey(row: Pick<SecIngestRow, "ticker" | "concept" | "period_end" | "method">): string {
  return `${row.ticker}|${row.concept}|${normalizeDate(row.period_end) ?? row.period_end}|${row.method}`;
}

export function collapseDuplicateSubmittedKeys<T extends SecIngestRow>(rows: T[]): T[] {
  const collapsed = new Map<string, T>();
  for (const row of rows) collapsed.set(secFactKey(row), row);
  return [...collapsed.values()];
}

/** Missing/blank filed is sent as null. Malformed non-empty filed is invalid input. */
export function isInvalidFiled(value: string | null | undefined): boolean {
  if (value == null) return false;
  const text = String(value).trim();
  if (!text) return false;
  return normalizeDate(text) == null;
}

export function partitionInvalidFiledCandidates<T extends SecIngestRow>(rows: T[]): {
  sendable: T[];
  invalidFiled: T[];
} {
  const sendable: T[] = [];
  const invalidFiled: T[] = [];
  for (const row of rows) {
    if (isInvalidFiled(row.filed)) invalidFiled.push(row);
    else sendable.push(row);
  }
  return { sendable, invalidFiled };
}

export function classifyInvalidFiledCandidates(rows: SecIngestRow[]): {
  counts: SecIngestCounts;
  categories: Record<string, SecIngestCategory>;
} {
  const counts = emptySecIngestCounts();
  const categories: Record<string, SecIngestCategory> = {};
  for (const row of rows) {
    const key = secFactKey(row);
    categories[key] = "retained_older_or_invalid";
    counts.retained_older_or_invalid += 1;
  }
  return { counts, categories };
}

export function representationComplete(submitted: SecIngestRow[], returned: SecIngestRow[] | null): boolean {
  if (!returned) return false;
  const returnedKeys = new Set(returned.map((row) => secFactKey(row)));
  return collapseDuplicateSubmittedKeys(submitted).every((row) => returnedKeys.has(secFactKey(row)));
}

export function normalizeDate(value: string | null | undefined): string | null {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  const date = text.includes("T") ? text.slice(0, 10) : text.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const [year, month, day] = date.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

function normalizeText(value: unknown): string | null {
  if (value == null) return null;
  const text = String(value).trim();
  return text ? text : null;
}

function normalizeNumber(value: unknown): string | null {
  if (value == null || value === "") return null;
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number)) return String(value);
  return String(number);
}

export function businessPayloadEqual(left: SecIngestRow, right: SecIngestRow): boolean {
  return (
    left.ticker === right.ticker &&
    left.concept === right.concept &&
    (normalizeDate(left.period_end) ?? left.period_end) === (normalizeDate(right.period_end) ?? right.period_end) &&
    left.method === right.method &&
    normalizeNumber(left.value) === normalizeNumber(right.value) &&
    normalizeText(left.unit) === normalizeText(right.unit) &&
    normalizeText(left.form) === normalizeText(right.form) &&
    normalizeText(left.accession) === normalizeText(right.accession) &&
    normalizeDate(left.filed) === normalizeDate(right.filed) &&
    normalizeText(left.validation_status) === normalizeText(right.validation_status) &&
    normalizeText(left.limitation) === normalizeText(right.limitation)
  );
}

function retentionCategory(existing: SecIngestRow, candidate: SecIngestRow): SecIngestCategory {
  const incomingFiled = normalizeDate(candidate.filed);
  const existingFiled = normalizeDate(existing.filed);
  if (!incomingFiled) return "retained_older_or_invalid";
  if (candidate.value == null && existing.value != null && existing.validation_status === "valid") {
    return "retained_older_or_invalid";
  }
  if (existingFiled && existingFiled > incomingFiled) return "retained_older_or_invalid";
  if (existingFiled && existingFiled === incomingFiled && !businessPayloadEqual(existing, candidate)) {
    return "retained_equal_filed_conflict";
  }
  if (existing.validation_status === "valid") return "retained_older_or_invalid";
  return "retained_equal_filed_conflict";
}

export function classifySecIngestRow(options: {
  candidate: SecIngestRow;
  existing: SecIngestRow | null;
  returned: SecIngestRow | null;
  databaseError?: boolean;
}): SecIngestCategory {
  if (options.databaseError || !options.returned) return "database_errors";
  const { candidate, returned } = options;
  const existing = options.existing;
  const returnedMatchesCandidate = businessPayloadEqual(returned, candidate);
  const returnedMatchesExisting = existing ? businessPayloadEqual(returned, existing) : false;

  if (!existing) {
    return returnedMatchesCandidate ? "inserted" : retentionCategory(returned, candidate);
  }
  if (returnedMatchesCandidate && !returnedMatchesExisting) return "updated";
  if (returnedMatchesExisting && businessPayloadEqual(existing, candidate)) return "unchanged_identical";
  if (returnedMatchesExisting) return retentionCategory(existing, candidate);
  if (returnedMatchesCandidate) return "updated";
  return "database_errors";
}

export function classifySecIngestBatch(options: {
  submitted: SecIngestRow[];
  existing: SecIngestRow[];
  returned: SecIngestRow[] | null;
  databaseError?: boolean;
}): { counts: SecIngestCounts; categories: Record<string, SecIngestCategory> } {
  const submitted = collapseDuplicateSubmittedKeys(options.submitted);
  const counts = emptySecIngestCounts();
  const categories: Record<string, SecIngestCategory> = {};
  if (options.databaseError || options.returned == null) {
    counts.database_errors = submitted.length;
    for (const row of submitted) categories[secFactKey(row)] = "database_errors";
    return { counts, categories };
  }
  const existingByKey = new Map(options.existing.map((row) => [secFactKey(row), row]));
  const returnedByKey = new Map(options.returned.map((row) => [secFactKey(row), row]));
  for (const candidate of submitted) {
    const key = secFactKey(candidate);
    const category = classifySecIngestRow({
      candidate,
      existing: existingByKey.get(key) ?? null,
      returned: returnedByKey.get(key) ?? null,
    });
    categories[key] = category;
    counts[category] += 1;
  }
  return { counts, categories };
}

export function formatSecIngestCounts(counts: SecIngestCounts): string {
  return (
    `inserted=${counts.inserted} updated=${counts.updated} ` +
    `unchanged_identical=${counts.unchanged_identical} ` +
    `retained_equal_filed_conflict=${counts.retained_equal_filed_conflict} ` +
    `retained_older_or_invalid=${counts.retained_older_or_invalid} ` +
    `database_errors=${counts.database_errors}`
  );
}

export type SecIngestRecordCounts = {
  records_inserted: number;
  records_updated: number;
  records_unchanged: number;
  records_retained_conflict: number;
  records_retained_older_or_invalid: number;
  database_errors: number;
};

export function toRecordAccounting(counts: SecIngestCounts): SecIngestRecordCounts {
  return {
    records_inserted: counts.inserted,
    records_updated: counts.updated,
    records_unchanged: counts.unchanged_identical,
    records_retained_conflict: counts.retained_equal_filed_conflict,
    records_retained_older_or_invalid: counts.retained_older_or_invalid,
    database_errors: counts.database_errors,
  };
}

export function formatSecIngestRunSummary(options: {
  symbolsProcessed: number;
  symbolsSeen: number;
  counts: SecIngestCounts;
}): string {
  const records = toRecordAccounting(options.counts);
  return (
    `symbols_processed=${options.symbolsProcessed} symbols_seen=${options.symbolsSeen} ` +
    `records_inserted=${records.records_inserted} records_updated=${records.records_updated} ` +
    `records_unchanged=${records.records_unchanged} ` +
    `records_retained_conflict=${records.records_retained_conflict} ` +
    `records_retained_older_or_invalid=${records.records_retained_older_or_invalid} ` +
    `database_errors=${records.database_errors}`
  );
}

export function formatPostgrestError(error: { message?: string; code?: string; details?: string; hint?: string } | null | undefined): string {
  if (!error) return "unknown PostgREST error";
  return [error.message, error.code ? `code=${error.code}` : null, error.details ? `details=${error.details}` : null, error.hint ? `hint=${error.hint}` : null]
    .filter(Boolean)
    .join(" | ");
}
