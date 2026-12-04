import { createHash } from "node:crypto";

export const SELECTION_RULE_VERSION = "sec-fact-selection-2";

export const DECISION_STATUSES = ["accepted", "rejected", "pending", "superseded", "missing-provenance", "invalid"] as const;
export type DecisionStatus = (typeof DECISION_STATUSES)[number];

export type FactObservation = {
  sourceId: string;
  fingerprint: string;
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
  dimensions: string | null;
  ingestedAt: string;
};

export type FactDecision = {
  id: number;
  sourceId: string;
  decidedAt: string;
  ruleVersion: string;
  status: DecisionStatus;
  reason: string;
  previousDecisionId: number | null;
  previousStatus: DecisionStatus | null;
};

export type FactConflict = {
  sourceId: string;
  storedFingerprint: string;
  incomingFingerprint: string;
  detectedAt: string;
};

export type FactSelection = {
  id: number;
  scope: "current" | "historical";
  cik: string;
  taxonomy: string;
  concept: string;
  unit: string;
  periodStart: string | null;
  periodEnd: string;
  cutoff: string | null;
  sourceId: string;
  ruleVersion: string;
  selectedAt: string;
};

export type FactStore = {
  observations: Map<string, FactObservation>;
  decisions: FactDecision[];
  conflicts: FactConflict[];
  selections: FactSelection[];
  nextDecisionId: number;
  nextSelectionId: number;
  ingestionLock: boolean;
};

export type SelectionQuery = {
  cik: string;
  taxonomy: string;
  concept: string;
  periodEnd: string;
  unit?: string | null;
  periodStart?: string | null;
};

type IdentityInput = Omit<FactObservation, "sourceId" | "fingerprint" | "ingestedAt"> & { ingestedAt?: string };

export function emptyStore(): FactStore {
  return { observations: new Map(), decisions: [], conflicts: [], selections: [], nextDecisionId: 1, nextSelectionId: 1, ingestionLock: false };
}

function canonical(value: string | number | null | undefined) {
  return value == null ? "" : String(value);
}

export function identityParts(input: IdentityInput) {
  return [
    input.cik,
    input.taxonomy,
    input.concept,
    canonical(input.accession),
    canonical(input.filed).slice(0, 10),
    canonical(input.form),
    canonical(input.fiscalYear),
    canonical(input.fiscalPeriod),
    canonical(input.periodStart),
    input.periodEnd,
    canonical(input.unit),
    canonical(input.frame),
    canonical(input.dimensions),
  ];
}

export function sourceIdentity(input: IdentityInput) {
  return createHash("sha256").update(identityParts(input).join("|")).digest("hex");
}

export function observationFingerprint(input: IdentityInput, sourceId = sourceIdentity(input)) {
  return createHash("sha256").update([sourceId, canonical(input.value)].join("|")).digest("hex");
}

export function observation(input: Omit<FactObservation, "sourceId" | "fingerprint">): FactObservation {
  const sourceId = sourceIdentity(input);
  return { ...input, sourceId, fingerprint: observationFingerprint(input, sourceId) };
}

export function isCalculatedMetric(concept: string) {
  return concept.startsWith("metric:");
}

export function storeObservation(store: FactStore, incoming: FactObservation, detectedAt = incoming.ingestedAt) {
  if (isCalculatedMetric(incoming.concept)) return { inserted: false, outcome: "calculated-metric" as const, observation: null };
  const existing = store.observations.get(incoming.sourceId);
  if (!existing) {
    store.observations.set(incoming.sourceId, incoming);
    return { inserted: true, outcome: "inserted" as const, observation: incoming };
  }
  if (existing.fingerprint === incoming.fingerprint) return { inserted: false, outcome: "duplicate" as const, observation: existing };
  store.conflicts.push({ sourceId: incoming.sourceId, storedFingerprint: existing.fingerprint, incomingFingerprint: incoming.fingerprint, detectedAt });
  return { inserted: false, outcome: "conflict" as const, observation: existing };
}

export function ingestResponse(store: FactStore, incoming: FactObservation[] | null) {
  if (!incoming?.length) return { stored: 0, conflicts: 0 };
  let stored = 0;
  let conflicts = 0;
  for (const row of incoming) {
    const result = storeObservation(store, row);
    if (result.inserted) stored += 1;
    if (result.outcome === "conflict") conflicts += 1;
  }
  return { stored, conflicts };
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
    id: store.nextDecisionId,
    sourceId,
    decidedAt,
    ruleVersion: SELECTION_RULE_VERSION,
    status: next,
    reason: nextReason,
    previousDecisionId: previous?.id ?? null,
    previousStatus: previous?.status ?? null,
  };
  store.nextDecisionId += 1;
  store.decisions.push(decision);
  return decision;
}

export function latestDecision(store: FactStore, sourceId: string) {
  return store.decisions.filter((decision) => decision.sourceId === sourceId).sort((left, right) => left.decidedAt.localeCompare(right.decidedAt) || left.id - right.id).at(-1) ?? null;
}

function eligible(store: FactStore, row: FactObservation, cutoff: string | null) {
  if (isCalculatedMetric(row.concept) || provenanceGap(row)) return false;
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

export function recordSelection(store: FactStore, scope: FactSelection["scope"], query: SelectionQuery & { unit: string }, sourceId: string, selectedAt: string, cutoff: string | null = null) {
  const row = store.observations.get(sourceId);
  const decision = row ? latestDecision(store, sourceId) : null;
  if (!row || !decision || decision.status !== "accepted" || provenanceGap(row)) return null;
  if (scope === "historical" && (!cutoff || row.filed!.slice(0, 10) > cutoff)) return null;
  const prior = [...store.selections].reverse().find((item) => item.scope === scope && item.cik === query.cik && item.concept === query.concept && item.periodEnd === query.periodEnd && item.unit === query.unit && item.cutoff === cutoff);
  const priorRow = prior ? store.observations.get(prior.sourceId) : null;
  if (prior && priorRow?.filed && row.filed && row.filed < priorRow.filed) return prior;
  const selection: FactSelection = {
    id: store.nextSelectionId,
    scope,
    cik: query.cik,
    taxonomy: query.taxonomy,
    concept: query.concept,
    unit: query.unit,
    periodStart: query.periodStart ?? null,
    periodEnd: query.periodEnd,
    cutoff,
    sourceId,
    ruleVersion: SELECTION_RULE_VERSION,
    selectedAt,
  };
  store.nextSelectionId += 1;
  store.selections.push(selection);
  return selection;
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

export function ingestBatch(store: FactStore, incoming: FactObservation[] | null, options: { failAfter?: number } = {}) {
  if (store.ingestionLock) return { stored: 0, conflicts: 0, failed: true, reason: "another ingestion holds the lock" };
  store.ingestionLock = true;
  const observations = new Map(store.observations);
  const decisions = store.decisions.slice();
  const conflicts = store.conflicts.slice();
  const selections = store.selections.slice();
  const nextDecisionId = store.nextDecisionId;
  const nextSelectionId = store.nextSelectionId;
  const draft: FactStore = { observations, decisions, conflicts, selections, nextDecisionId, nextSelectionId, ingestionLock: false };
  try {
    if (!incoming?.length) return { stored: 0, conflicts: 0, failed: false, reason: "empty response leaves stored facts unchanged" };
    let stored = 0;
    let conflictsFound = 0;
    for (let index = 0; index < incoming.length; index += 1) {
      if (options.failAfter != null && index >= options.failAfter) throw new Error("partial ingestion failure");
      const result = storeObservation(draft, incoming[index]);
      if (result.inserted) stored += 1;
      if (result.outcome === "conflict") conflictsFound += 1;
    }
    store.observations = draft.observations;
    store.decisions = draft.decisions;
    store.conflicts = draft.conflicts;
    store.selections = draft.selections;
    store.nextDecisionId = draft.nextDecisionId;
    store.nextSelectionId = draft.nextSelectionId;
    return { stored, conflicts: conflictsFound, failed: false, reason: "" };
  } catch (error) {
    return { stored: 0, conflicts: 0, failed: true, reason: error instanceof Error ? error.message : "failed" };
  } finally {
    store.ingestionLock = false;
  }
}
