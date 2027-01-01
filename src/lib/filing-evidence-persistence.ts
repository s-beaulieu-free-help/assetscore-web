import { createHash } from "node:crypto";
import type { IsolatedMarketStore, PersistedFilingEvidence } from "./isolated-market-store";
import { canonicalMetricBundle, type CompanyIdentity } from "./on-demand-sec";
import {
  filingObservationMatchesIssuer,
  identityAllowsFilingEvidence,
  normalizeCik,
  registrantIdentity,
  resolveSecurityIdentity,
} from "./security-identity";
import { XBRL_PARSER_VERSION, type FilingObservation } from "./xbrl-observation";

export function filingContentHash(html: string) {
  return createHash("sha256").update(html).digest("hex");
}

function persistenceIdentityAllows(ticker: string, issuerCik: string) {
  const resolved = resolveSecurityIdentity(ticker, issuerCik);
  if (resolved.validationStatus === "conflicting" || resolved.validationStatus === "ambiguous") {
    const registrant = registrantIdentity(issuerCik);
    return Boolean(registrant && registrant.cik === issuerCik);
  }
  return identityAllowsFilingEvidence(resolved);
}

export function persistParsedFilingEvidence(input: {
  store: IsolatedMarketStore;
  ticker: string;
  issuerCik: string;
  accession: string;
  document: string;
  form: string | null;
  filingDate: string | null;
  reportDate: string | null;
  html: string;
  observations: FilingObservation[];
  parserVersion?: string;
  storedAt: string;
  amendmentOfAccession?: string | null;
  supersedesAccession?: string | null;
  evidenceStatus?: PersistedFilingEvidence["evidenceStatus"];
}): { outcome: "inserted" | "unchanged_identical" | "conflict_preserved" | "rejected_identity" | "persistence_failed"; record: PersistedFilingEvidence | null; reason: string } {
  const issuerCik = normalizeCik(input.issuerCik);
  if (!issuerCik) return { outcome: "rejected_identity", record: null, reason: "issuer CIK is missing" };
  if (!persistenceIdentityAllows(input.ticker, issuerCik)) {
    return { outcome: "rejected_identity", record: null, reason: "issuer identity does not allow filing evidence" };
  }
  const observations = input.observations.filter((row) => filingObservationMatchesIssuer(row, issuerCik));
  if (!observations.length) {
    return { outcome: "rejected_identity", record: null, reason: "filing entity CIK does not match the issuer" };
  }
  const contentHash = filingContentHash(input.html);
  input.store.persistRawFilingDocument({
    issuerCik,
    accession: input.accession,
    document: input.document,
    contentHash,
    html: input.html,
    storedAt: input.storedAt,
  });
  const record: PersistedFilingEvidence = {
    issuerCik,
    ticker: input.ticker,
    accession: input.accession,
    document: input.document,
    form: input.form,
    filingDate: input.filingDate,
    reportDate: input.reportDate,
    parserVersion: input.parserVersion ?? XBRL_PARSER_VERSION,
    contentHash,
    sourceHash: contentHash,
    observations,
    storedAt: input.storedAt,
    amendmentOfAccession: input.amendmentOfAccession ?? null,
    supersedesAccession: input.supersedesAccession ?? null,
    evidenceStatus: input.evidenceStatus ?? "preserved",
  };
  try {
    return { outcome: input.store.persistFilingEvidence(record), record, reason: "filing evidence stored separately from canonical metrics" };
  } catch (error) {
    const message = error instanceof Error ? error.message : "filing evidence persistence failed";
    return { outcome: "persistence_failed", record: null, reason: message };
  }
}

export function loadPersistedFilingObservations(store: IsolatedMarketStore, issuerCik: string, parserVersion = XBRL_PARSER_VERSION) {
  const cik = normalizeCik(issuerCik);
  if (!cik) return [];
  return store.getFilingEvidence(cik, parserVersion).flatMap((row) => row.observations);
}

export function reloadOrParseFilingEvidence(input: {
  store: IsolatedMarketStore;
  issuerCik: string;
  accession: string;
  document: string;
  html: string;
  parserVersion?: string;
  parse: () => FilingObservation[];
}): { observations: FilingObservation[]; parsed: boolean; reused: boolean } {
  const issuerCik = normalizeCik(input.issuerCik);
  const parserVersion = input.parserVersion ?? XBRL_PARSER_VERSION;
  if (!issuerCik) return { observations: [], parsed: false, reused: false };
  const existing = input.store.findFilingEvidence({
    issuerCik,
    accession: input.accession,
    document: input.document,
    parserVersion,
    contentHash: filingContentHash(input.html),
  });
  if (existing) return { observations: existing.observations, parsed: false, reused: true };
  return { observations: input.parse(), parsed: true, reused: false };
}

export function reconcilePersistedEvidence(input: {
  store: IsolatedMarketStore;
  ticker: string;
  identity: CompanyIdentity;
  companyfacts: unknown;
  retrievedAt: string;
  splits?: Array<{ date: string; factor: number }>;
}) {
  const observations = loadPersistedFilingObservations(input.store, input.identity.cik);
  return canonicalMetricBundle(
    input.ticker,
    input.companyfacts,
    input.identity,
    input.retrievedAt,
    input.splits ?? [],
    observations,
  );
}
