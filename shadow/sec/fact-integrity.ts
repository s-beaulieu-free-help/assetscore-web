import { createHash } from "node:crypto";

export const SELECTION_RULE_VERSION = "sec-fact-selection-1";

export const DECISION_STATUSES = ["accepted", "rejected", "pending", "superseded", "missing-provenance", "invalid"] as const;
export type DecisionStatus = (typeof DECISION_STATUSES)[number];

export type FactObservation = {
  sourceId: string;
  cik: string;
  ticker: string | null;
  taxonomy: string;
  concept: string;
  value: number | null;
  unit: string | null;
  periodStart: string | null;
  periodEnd: string;
  filed: string | null;
  accession: string | null;
  form: string | null;
  fiscalYear: number | null;
  fiscalPeriod: string | null;
  frame: string | null;
  ingestedAt: string;
};

export type FactDecision = {
  sourceId: string;
  decidedAt: string;
  ruleVersion: string;
  status: DecisionStatus;
  reason: string;
  previousStatus: DecisionStatus | null;
};

export type FactStore = {
  observations: Map<string, FactObservation>;
  decisions: FactDecision[];
};

export type SelectionQuery = {
  cik: string;
  taxonomy: string;
  concept: string;
  periodEnd: string;
  unit?: string | null;
  periodStart?: string | null;
};

export function emptyStore(): FactStore {
  return { observations: new Map(), decisions: [] };
}

export function sourceIdentity(input: Omit<FactObservation, "sourceId" | "ingestedAt"> & { ingestedAt?: string }) {
  const canonical = [
    input.cik,
    input.taxonomy,
    input.concept,
    input.unit ?? "",
    input.periodStart ?? "",
    input.periodEnd,
    input.accession ?? "",
    input.form ?? "",
    input.filed ?? "",
    input.frame ?? "",
    input.fiscalYear ?? "",
    input.fiscalPeriod ?? "",
    input.value == null ? "" : String(input.value),
  ].join("|");
  return createHash("sha256").update(canonical).digest("hex");
}

export function observation(input: Omit<FactObservation, "sourceId">): FactObservation {
  const sourceId = sourceIdentity(input);
  return { ...input, sourceId };
}

export function storeObservation(store: FactStore, incoming: FactObservation) {
  const existing = store.observations.get(incoming.sourceId);
  if (existing) return { inserted: false, observation: existing };
  store.observations.set(incoming.sourceId, incoming);
  return { inserted: true, observation: incoming };
}

export function ingestResponse(store: FactStore, incoming: FactObservation[] | null) {
  if (!incoming?.length) return { stored: 0 };
  let stored = 0;
  for (const row of incoming) {
    if (storeObservation(store, row).inserted) stored += 1;
  }
  return { stored };
}

function provenanceGap(row: FactObservation) {
  return row.value == null || !Number.isFinite(row.value) || !row.accession || !row.filed;
}

export function decide(store: FactStore, sourceId: string, status: DecisionStatus, reason: string, decidedAt: string): FactDecision {
  const row = store.observations.get(sourceId);
  if (!row) throw new Error("A decision requires a stored observation.");
  let next = status;
  let nextReason = reason;
  if (status === "accepted" && provenanceGap(row)) {
    next = row.value == null || !Number.isFinite(row.value) ? "invalid" : "missing-provenance";
    nextReason = "Accepted selection requires a value, an accession, and a filing date.";
  }
  const previous = latestDecision(store, sourceId);
  if (previous && previous.status === next && previous.reason === nextReason && previous.ruleVersion === SELECTION_RULE_VERSION) return previous;
  const decision: FactDecision = {
    sourceId,
    decidedAt,
    ruleVersion: SELECTION_RULE_VERSION,
    status: next,
    reason: nextReason,
    previousStatus: previous?.status ?? null,
  };
  store.decisions.push(decision);
  return decision;
}

export function latestDecision(store: FactStore, sourceId: string) {
  return store.decisions.filter((decision) => decision.sourceId === sourceId).sort((left, right) => left.decidedAt.localeCompare(right.decidedAt) || left.status.localeCompare(right.status)).at(-1) ?? null;
}

function eligible(store: FactStore, row: FactObservation, cutoff: string | null) {
  if (provenanceGap(row)) return false;
  if (latestDecision(store, row.sourceId)?.status !== "accepted") return false;
  if (cutoff && row.filed!.slice(0, 10) > cutoff) return false;
  return true;
}

function choose(rows: FactObservation[]) {
  return [...rows].sort((left, right) => {
    const filed = right.filed!.localeCompare(left.filed!);
    if (filed !== 0) return filed;
    const amendment = Number(right.form?.endsWith("/A")) - Number(left.form?.endsWith("/A"));
    if (amendment !== 0) return amendment;
    const accession = (right.accession ?? "").localeCompare(left.accession ?? "");
    if (accession !== 0) return accession;
    return right.sourceId.localeCompare(left.sourceId);
  })[0] ?? null;
}

function select(store: FactStore, query: SelectionQuery, cutoff: string | null) {
  const rows = [...store.observations.values()].filter((row) => row.cik === query.cik && row.taxonomy === query.taxonomy && row.concept === query.concept && row.periodEnd === query.periodEnd && eligible(store, row, cutoff));
  const units = query.unit ? rows.filter((row) => row.unit === query.unit) : rows;
  if (!query.unit && new Set(units.map((row) => row.unit)).size > 1) return null;
  const starts = query.periodStart ? units.filter((row) => row.periodStart === query.periodStart) : units;
  if (!query.periodStart && new Set(starts.map((row) => row.periodStart ?? "")).size > 1) return null;
  return choose(starts);
}

export function selectCurrent(store: FactStore, query: SelectionQuery) {
  return select(store, query, null);
}

export function selectHistorical(store: FactStore, query: SelectionQuery, cutoff: string) {
  return select(store, query, cutoff);
}

export function coverageCheckpoint(input: { symbol: string; observationsStored: number; requiredMetrics: string[]; acceptedMetrics: string[] }) {
  const missing = input.requiredMetrics.filter((metric) => !input.acceptedMetrics.includes(metric));
  return {
    symbol: input.symbol,
    observationsStored: input.observationsStored,
    acceptedMetrics: input.acceptedMetrics.length,
    missingMetrics: missing,
    complete: missing.length === 0,
  };
}
