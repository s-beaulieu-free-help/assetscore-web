import issuerCikMap from "../data/issuer-cik-map.json";
import {
  CANONICAL_IDENTITY_MAP_VERSION,
  CANONICAL_UNIVERSE_VERSION,
} from "./canonical-versions";
import {
  diagnosticIdentity,
  normalizeAssetScoreTicker,
  normalizeCik,
} from "./security-identity";

export type IssuerCikMapMember = {
  ticker: string;
  cik: string;
};

export type IssuerCikMapDataset = {
  version?: string;
  universeVersion?: string;
  members?: Array<{ ticker?: unknown; cik?: unknown }>;
};

export type IssuerCikIndex = {
  accepted: boolean;
  reason: string | null;
  byTicker: Map<string, string>;
  conflicts: string[];
};

export function buildIssuerCikIndex(dataset: IssuerCikMapDataset | null | undefined): IssuerCikIndex {
  if (!dataset || typeof dataset !== "object") {
    return { accepted: false, reason: "issuer CIK map is missing", byTicker: new Map(), conflicts: [] };
  }
  if (dataset.version !== CANONICAL_IDENTITY_MAP_VERSION) {
    return { accepted: false, reason: "issuer CIK map version is incompatible", byTicker: new Map(), conflicts: [] };
  }
  if (dataset.universeVersion !== CANONICAL_UNIVERSE_VERSION) {
    return { accepted: false, reason: "issuer CIK map universe version is incompatible", byTicker: new Map(), conflicts: [] };
  }
  if (!Array.isArray(dataset.members) || dataset.members.length === 0) {
    return { accepted: false, reason: "issuer CIK map is empty", byTicker: new Map(), conflicts: [] };
  }

  const byTicker = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const member of dataset.members) {
    const ticker = typeof member?.ticker === "string" ? normalizeAssetScoreTicker(member.ticker) : "";
    const cik = normalizeCik(typeof member?.cik === "string" || typeof member?.cik === "number" ? member.cik : null);
    if (!ticker || !cik) {
      return { accepted: false, reason: "issuer CIK map contains a malformed identity", byTicker: new Map(), conflicts: [] };
    }
    const existing = byTicker.get(ticker);
    if (existing) {
      conflicts.add(ticker);
      continue;
    }
    byTicker.set(ticker, cik);
  }
  if (conflicts.size) {
    for (const ticker of conflicts) byTicker.delete(ticker);
    return {
      accepted: false,
      reason: "issuer CIK map contains conflicting ticker identities",
      byTicker,
      conflicts: [...conflicts].sort(),
    };
  }
  if (byTicker.size !== 518) {
    return { accepted: false, reason: "issuer CIK map does not cover the published universe", byTicker: new Map(), conflicts: [] };
  }
  return { accepted: true, reason: null, byTicker, conflicts: [] };
}

const loadedIndex = buildIssuerCikIndex(issuerCikMap as IssuerCikMapDataset);

export function currentIssuerCikIndex() {
  return loadedIndex;
}

export function lookupMappedIssuerCik(ticker: string, index: IssuerCikIndex = loadedIndex): string | null {
  const normalized = normalizeAssetScoreTicker(ticker);
  if (!normalized) return null;
  if (index.conflicts.includes(normalized)) return null;
  return index.byTicker.get(normalized) ?? null;
}

export function resolveAuthoritativeIssuerCik(ticker: string, index: IssuerCikIndex = loadedIndex): string | null {
  const normalized = normalizeAssetScoreTicker(ticker);
  if (!normalized) return null;
  if (index.conflicts.includes(normalized)) return null;
  const mapped = lookupMappedIssuerCik(normalized, index);
  const diagnostic = diagnosticIdentity(normalized);
  if (diagnostic?.validationStatus === "ambiguous" || diagnostic?.validationStatus === "conflicting") {
    return null;
  }
  if (diagnostic?.cik) {
    const diagnosticCik = normalizeCik(diagnostic.cik);
    if (!diagnosticCik) return null;
    if (mapped && mapped !== diagnosticCik) return null;
    if (!mapped) return index.accepted ? null : diagnosticCik;
    return diagnosticCik;
  }
  if (!index.accepted) return null;
  return mapped;
}
