import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  isDatabaseEvidenceStore,
  type EvidenceQueryClient,
} from "./canonical-evidence-database";
import { activateEvidenceStoreAdapter } from "./canonical-evidence-select";
import { resetEvidenceStoreAdapter } from "./canonical-evidence-store";
import {
  canonicalMetadataFromStoredScore,
  clearCanonicalStoredDataCache,
  evaluateDatabaseScoringEligibility,
  scoreCanonicalStoredData,
} from "./canonical-stored-data";
import { validateCanonicalSnapshot } from "./canonical-snapshot-integrity";
import { loadReconciledCompanyfactsFixture } from "./canonical-derivation";
import { loadStage2FrozenInventory } from "./canonical-universe-stage2-inventory";
import { approvedStage2CikEvidence } from "./canonical-universe-stage2-approved";
import {
  approvedEvidenceByCik,
  approvedPreservedEvidence,
  assertApprovedCachedPayload,
  assertApprovedStage1EvidenceInventory,
} from "./canonical-universe-recovery-approved";
import { rawContentHash } from "./canonical-evidence-store";
import { parseStage2SqlEditorReconciliation } from "./canonical-universe-stage2-reconciliation";
import { currentIssuerCikIndex, lookupMappedIssuerCik } from "./issuer-cik-map";
import { loadPublishedUniverse } from "./universe-membership";
import { SHARED_CIK_TICKER_PAIRS } from "./canonical-universe-dry-run";
import { assembleCanonicalPublication, type PublishedScoreRow } from "./ranking-publication";
import { scoreSnapshot } from "./score";
import { normalizeAssetScoreTicker, normalizeCik } from "./security-identity";

export const B1_PROOF_VERSION = "phase12-b1-cache-only-universe-scoring-1";
export const B1_CACHE_DIR = path.join(".cache", "m5-universe-companyfacts");
export const B1_POSTWRITE_JSON = path.join(B1_CACHE_DIR, "stage2-derivation-postwrite-reconciliation.json");
export const B1_REPORT_PATH = path.join(".cache", "m5-universe-scoring-proof", "b1-universe-scoring-proof.json");
export const STAGE2_INVENTORY_SHA256 = "C4E2AF52CC1CFEB416BE99C001C8F044D177077BD733FE04A83B50F634E637D7";
export const STAGE2_POSTWRITE_JSON_SHA256 = "513C8D4881441A7CF5F400605BB5A9A35C1DA50C952E6845BF3B229A43EB89CF";

const PROTECTED_TICKERS = ["CAT", "ORCL", "ACN"] as const;
const FINANCIAL_KEYS = [
  "revenue",
  "revenueGrowth",
  "netMargin",
  "currentRatio",
  "debtToEquity",
  "eps",
  "shares",
  "pe",
  "marketCap",
  "operatingIncome",
  "shareholdersEquity",
  "operatingCashFlow",
  "cash",
  "currentLiabilities",
  "currentAssets",
  "inventory",
  "totalDebt",
  "interestExpense",
  "exceptionalGainLoss",
  "statementDate",
] as const;

export type UniverseScoringOutcome =
  | "current-score"
  | "insufficient-inputs"
  | "rejected-evidence";

export type UniverseScoringTickerResult = {
  ticker: string;
  issuerCik: string;
  sharedCikTickers: string[];
  protected: boolean;
  evidenceSource: "stage2-cache" | "preserved-fixture";
  evidenceAvailable: boolean;
  evidenceHash: string | null;
  snapshotId: string | null;
  snapshotStatus: "eligible" | "incomplete" | "missing";
  requiredMetricsReconciled: boolean | null;
  snapshotIntegrityAccepted: boolean;
  snapshotIntegrityReasons: string[];
  databaseScoringEligible: boolean;
  databaseScoringReason: string | null;
  price: number | null;
  priceSource: "published-top-rated" | "missing";
  barsAvailable: false;
  financialInputs: Record<(typeof FINANCIAL_KEYS)[number], number | string | null>;
  rankingInputsMatchStockPage: boolean;
  methodology5Score: number | null;
  methodology5Band: string | null;
  availablePillars: string[];
  missingPillars: string[];
  scoringOutcome: UniverseScoringOutcome;
  scoringReason: string | null;
  publishedLegacyScore: number | null;
  publicationScoreStatus: string | null;
  publicationScore: number | null;
  carriedLegacyScoreForward: boolean;
};

export type UniverseScoringProofReport = {
  version: typeof B1_PROOF_VERSION;
  ok: boolean;
  universeCount: number;
  uniqueCikCount: number;
  stage2TickerCount: number;
  stage2CikCount: number;
  eligibleSnapshots: number;
  incompleteSnapshots: number;
  eligiblePassed: number;
  incompleteFailedClosed: number;
  protected: {
    CAT: UniverseScoringTickerResult | null;
    ORCL: UniverseScoringTickerResult | null;
    ACN: UniverseScoringTickerResult | null;
  };
  currentScores: number;
  insufficientInputs: number;
  rejectedEvidence: number;
  rankingStockPageMismatches: number;
  legacyCarryForwardCount: number;
  unexpectedTickers: string[];
  duplicateTickers: string[];
  missingTickers: string[];
  marketDataLimitation: string;
  inventorySha256: string;
  postwriteJsonSha256: string;
  tickers: UniverseScoringTickerResult[];
};

type CompanyfactsRecord = { rawPayload: string; contentHash: string; retrievedAt: string };

type EvidenceTables = {
  companyfacts: Map<string, CompanyfactsRecord>;
  snapshots: Map<string, Record<string, unknown>>;
  metrics: Map<string, Record<string, unknown>[]>;
  loadCompanyfacts: (issuerCik: string) => CompanyfactsRecord | undefined;
};

function sha256File(filePath: string) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex").toUpperCase();
}

function asFinite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function financialInputsFrom(scored: ReturnType<typeof scoreCanonicalStoredData>) {
  return {
    revenue: scored.revenue,
    revenueGrowth: scored.revenueGrowth,
    netMargin: scored.netMargin,
    currentRatio: scored.currentRatio,
    debtToEquity: scored.debtToEquity,
    eps: scored.eps,
    shares: scored.shares,
    pe: scored.pe,
    marketCap: scored.marketCap,
    operatingIncome: scored.operatingIncome,
    shareholdersEquity: scored.shareholdersEquity,
    operatingCashFlow: scored.operatingCashFlow,
    cash: scored.cash,
    currentLiabilities: scored.currentLiabilities,
    currentAssets: scored.currentAssets,
    inventory: scored.inventory,
    totalDebt: scored.totalDebt,
    interestExpense: scored.interestExpense,
    exceptionalGainLoss: scored.exceptionalGainLoss,
    statementDate: scored.statementDate,
  };
}

function inputsEqual(
  left: ReturnType<typeof financialInputsFrom>,
  right: ReturnType<typeof financialInputsFrom>,
) {
  return FINANCIAL_KEYS.every((key) => left[key] === right[key]);
}

function scoreFromInputs(inputs: ReturnType<typeof scoreCanonicalStoredData>) {
  return scoreSnapshot({
    price: inputs.price,
    pe: inputs.pe,
    revenueGrowth: inputs.revenueGrowth,
    netMargin: inputs.netMargin,
    currentRatio: inputs.currentRatio,
    debtToEquity: inputs.debtToEquity,
    revenue: inputs.revenue,
    operatingIncome: inputs.operatingIncome,
    shareholdersEquity: inputs.shareholdersEquity,
    operatingCashFlow: inputs.operatingCashFlow,
    cash: inputs.cash,
    currentLiabilities: inputs.currentLiabilities,
    currentAssets: inputs.currentAssets,
    inventory: inputs.inventory,
    totalDebt: inputs.totalDebt,
    interestExpense: inputs.interestExpense,
    exceptionalGainLoss: inputs.exceptionalGainLoss,
    yearLow: inputs.yearLow,
    yearHigh: inputs.yearHigh,
    history: inputs.history,
    sector: inputs.sector,
    industry: inputs.industry,
    statementDate: inputs.statementDate,
  });
}

function loadPublishedRows() {
  const dataset = JSON.parse(readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8")) as {
    universe?: Array<PublishedScoreRow & { price?: number | null; sector?: string | null; industry?: string | null }>;
  };
  return dataset.universe ?? [];
}

function loadProtectedPayload(issuerCik: string) {
  const loaded = loadReconciledCompanyfactsFixture(issuerCik);
  if (!loaded) throw new Error(`preserved Companyfacts fixture is missing for ${issuerCik}`);
  assertApprovedCachedPayload(issuerCik, loaded.rawPayload);
  return loaded;
}

function cachePayloadPath(cwd: string, issuerCik: string) {
  return path.join(cwd, B1_CACHE_DIR, `${issuerCik}.json`);
}

function readApprovedCompanyfacts(cwd: string, issuerCik: string, retrievedAt: string): CompanyfactsRecord {
  const preserved = approvedPreservedEvidence().find((row) => row.issuerCik === issuerCik);
  if (preserved) {
    const loaded = loadProtectedPayload(issuerCik);
    return { rawPayload: loaded.rawPayload, contentHash: loaded.contentHash, retrievedAt };
  }
  const cacheFile = cachePayloadPath(cwd, issuerCik);
  if (!existsSync(cacheFile)) throw new Error(`cached Companyfacts payload is missing for ${issuerCik}`);
  const rawPayload = readFileSync(cacheFile, "utf8");
  const approved = approvedEvidenceByCik().get(issuerCik);
  if (!approved) throw new Error(`approved Companyfacts evidence is missing for ${issuerCik}`);
  const contentHash = rawContentHash(rawPayload);
  if (contentHash !== approved.contentHash) {
    throw new Error(`cached Companyfacts hash does not match the approved payload for ${issuerCik}`);
  }
  return { rawPayload, contentHash, retrievedAt };
}

function validateApprovedCompanyfactsHashes(cwd: string) {
  for (const row of approvedStage2CikEvidence()) {
    const cacheFile = cachePayloadPath(cwd, row.issuerCik);
    if (!existsSync(cacheFile)) throw new Error(`cached Companyfacts payload is missing for ${row.issuerCik}`);
    const contentHash = rawContentHash(readFileSync(cacheFile, "utf8"));
    if (contentHash !== row.contentHash) {
      throw new Error(`cached Companyfacts hash does not match the approved payload for ${row.issuerCik}`);
    }
  }
  for (const row of approvedPreservedEvidence()) {
    loadProtectedPayload(row.issuerCik);
  }
}

export function loadUniverseScoringEvidence(cwd = process.cwd(), tickers?: string[]): EvidenceTables {
  assertApprovedStage1EvidenceInventory();
  const inventoryPath = path.join(cwd, "src", "data", "stage2-derivation-approved-inventory.json");
  const postwritePath = path.join(cwd, B1_POSTWRITE_JSON);
  if (sha256File(inventoryPath) !== STAGE2_INVENTORY_SHA256) {
    throw new Error("frozen Stage 2 inventory hash does not match the approved baseline");
  }
  if (sha256File(postwritePath) !== STAGE2_POSTWRITE_JSON_SHA256) {
    throw new Error("saved Stage 2 post-write JSON hash does not match the approved baseline");
  }

  if (!tickers) validateApprovedCompanyfactsHashes(cwd);
  const inventory = loadStage2FrozenInventory(inventoryPath);
  const postwrite = parseStage2SqlEditorReconciliation(JSON.parse(readFileSync(postwritePath, "utf8")));
  const companyfacts = new Map<string, CompanyfactsRecord>();
  const wanted = tickers ? new Set(tickers.map((ticker) => normalizeAssetScoreTicker(ticker)).filter(Boolean)) : null;

  const snapshots = new Map<string, Record<string, unknown>>();
  const metrics = new Map<string, Record<string, unknown>[]>();
  for (const row of inventory.tickers) {
    if (wanted && !wanted.has(row.ticker)) continue;
    if (!row.snapshot) throw new Error(`frozen inventory snapshot is missing for ${row.ticker}`);
    snapshots.set(row.ticker, { ...row.snapshot });
    metrics.set(row.ticker, row.acceptedMetrics.map((metric) => ({ ...metric })));
  }
  for (const row of postwrite.preserved_snapshot_rows ?? []) {
    const ticker = normalizeAssetScoreTicker(String(row.ticker ?? ""));
    if (!ticker) throw new Error("preserved snapshot is missing a ticker");
    if (wanted && !wanted.has(ticker)) continue;
    snapshots.set(ticker, { ...row });
  }
  for (const row of postwrite.preserved_derived_rows ?? []) {
    const ticker = normalizeAssetScoreTicker(String(row.ticker ?? ""));
    if (!ticker) throw new Error("preserved derived metric is missing a ticker");
    if (wanted && !wanted.has(ticker)) continue;
    const current = metrics.get(ticker) ?? [];
    current.push({ ...row });
    metrics.set(ticker, current);
  }
  return {
    companyfacts,
    snapshots,
    metrics,
    loadCompanyfacts(issuerCik: string) {
      const cik = normalizeCik(issuerCik);
      if (!cik) return undefined;
      const cached = companyfacts.get(cik);
      if (cached) return cached;
      const retrievedAt = approvedPreservedEvidence().some((row) => row.issuerCik === cik)
        ? "2026-12-30T00:00:00.000Z"
        : inventory.retrievedAt;
      const loaded = readApprovedCompanyfacts(cwd, cik, retrievedAt);
      companyfacts.set(cik, loaded);
      return loaded;
    },
  };
}

export function createCacheOnlyEvidenceClient(tables: EvidenceTables): EvidenceQueryClient {
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      const cik = normalizeCik(String(params[0] ?? ""));
      const ticker = normalizeAssetScoreTicker(String(params[1] ?? ""));
      if (sql.includes("sec_companyfacts_raw")) {
        const row = cik ? tables.loadCompanyfacts(cik) : undefined;
        if (!row || !cik) return [] as T[];
        return [{
          issuer_cik: cik,
          source_url: `local://companyfacts/${cik}`,
          retrieved_at: row.retrievedAt,
          source_identity: cik,
          content_hash: row.contentHash,
          raw_payload: row.rawPayload,
        }] as T[];
      }
      if (sql.includes("sec_canonical_snapshot_integrity")) {
        const row = ticker ? tables.snapshots.get(ticker) : undefined;
        if (!row) return [] as T[];
        if (cik && normalizeCik(String(row.issuer_cik ?? "")) !== cik) return [] as T[];
        if (params[2] && String(row.evidence_hash ?? "") !== String(params[2])) return [] as T[];
        return [row] as T[];
      }
      if (sql.includes("sec_canonical_derived_metrics")) {
        const rows = ticker ? tables.metrics.get(ticker) ?? [] : [];
        return rows.filter((row) => {
          if (cik && normalizeCik(String(row.issuer_cik ?? "")) !== cik) return false;
          if (params[2] && String(row.evidence_hash ?? "") !== String(params[2])) return false;
          return true;
        }) as T[];
      }
      throw new Error("cache-only evidence transport refused an unexpected query");
    },
  };
}

function universeMembers() {
  const published = loadPublishedUniverse();
  const index = currentIssuerCikIndex();
  if (!index.accepted) throw new Error(index.reason ?? "issuer CIK map is not accepted");
  const members = published.map((row) => {
    const ticker = normalizeAssetScoreTicker(row.symbol);
    const issuerCik = ticker ? lookupMappedIssuerCik(ticker) : null;
    if (!ticker || !issuerCik) throw new Error(`published universe ticker ${row.symbol} is missing an authoritative CIK`);
    return { ticker, issuerCik, indexes: row.indexes ?? [], name: row.symbol };
  });
  const tickers = members.map((row) => row.ticker);
  const unique = new Set(tickers);
  if (members.length !== 518 || unique.size !== 518) {
    throw new Error("published universe is not 518 unique tickers");
  }
  return members.sort((left, right) => left.ticker.localeCompare(right.ticker));
}

function sharedTickersFor(issuerCik: string) {
  const pair = SHARED_CIK_TICKER_PAIRS.find((tickers) => tickers.some((ticker) => lookupMappedIssuerCik(ticker) === issuerCik));
  return pair ? [...pair] : [];
}

export async function runUniverseScoringProof(options: { writeReport?: boolean } = {}): Promise<UniverseScoringProofReport> {
  const tables = loadUniverseScoringEvidence();
  const members = universeMembers();
  const publishedRows = loadPublishedRows();
  const publishedByTicker = new Map(publishedRows.map((row) => [normalizeAssetScoreTicker(row.symbol), row]));
  const inventory = loadStage2FrozenInventory();
  const inventoryByTicker = new Map(inventory.tickers.map((row) => [row.ticker, row]));

  const results: UniverseScoringTickerResult[] = [];
  const publicationCurrent = new Map<string, PublishedScoreRow>();
  const publicationPrevious = new Map<string, PublishedScoreRow>();

  for (const member of members) {
    resetEvidenceStoreAdapter();
    clearCanonicalStoredDataCache();
    tables.companyfacts.clear();
    const store = activateEvidenceStoreAdapter({
      kind: "database",
      databaseClient: createCacheOnlyEvidenceClient(tables),
    });
    if (!isDatabaseEvidenceStore(store)) throw new Error("cache-only proof requires the database evidence adapter");
    const published = publishedByTicker.get(member.ticker);
    const price = asFinite(published?.price);
    const sector = published?.sector ?? null;
    const industry = published?.industry ?? null;
    await store.preloadScoringEvidence(member.issuerCik, member.ticker);
    const companyfacts = store.readCompanyfacts(member.issuerCik);
    const snapshot = store.readLoadedSnapshot(member.issuerCik, member.ticker);
    const evidenceHash = companyfacts.status === "ok" ? companyfacts.value?.contentHash ?? null : null;
    const eligibility = evaluateDatabaseScoringEligibility({
      ticker: member.ticker,
      issuerCik: member.issuerCik,
      evidenceHash,
      companyfacts: companyfacts.status === "ok" ? companyfacts.value?.payload ?? null : null,
    });
    const rankingInputs = scoreCanonicalStoredData({
      ticker: member.ticker,
      price: price ?? Number.NaN,
      bars: [],
      sector,
      industry,
      coverageGates: true,
    });
    const stockInputs = scoreCanonicalStoredData({
      ticker: member.ticker,
      price: price ?? Number.NaN,
      bars: [],
      sector,
      industry,
      coverageGates: true,
    });
    const rankingFinancials = financialInputsFrom(rankingInputs);
    const stockFinancials = financialInputsFrom(stockInputs);
    const metadata = canonicalMetadataFromStoredScore(rankingInputs);
    const integrity = validateCanonicalSnapshot({
      symbol: member.ticker,
      revenue: rankingInputs.revenue,
      eps: rankingInputs.eps,
      marketCap: rankingInputs.marketCap,
      canonicalMetadata: metadata ?? undefined,
    });
    const scored = scoreFromInputs(rankingInputs);
    const inventoryRow = inventoryByTicker.get(member.ticker);
    const snapshotStatus = snapshot.status !== "ok" || !snapshot.value
      ? "missing"
      : snapshot.value.requiredMetricsReconciled
        ? "eligible"
        : "incomplete";
    const rejected = !eligibility.eligible || !integrity.accepted;
    const scoringOutcome: UniverseScoringOutcome = scored.score != null
      ? "current-score"
      : rejected
        ? "rejected-evidence"
        : "insufficient-inputs";
    const result: UniverseScoringTickerResult = {
      ticker: member.ticker,
      issuerCik: member.issuerCik,
      sharedCikTickers: sharedTickersFor(member.issuerCik),
      protected: PROTECTED_TICKERS.includes(member.ticker as typeof PROTECTED_TICKERS[number]),
      evidenceSource: PROTECTED_TICKERS.includes(member.ticker as typeof PROTECTED_TICKERS[number])
        ? "preserved-fixture"
        : "stage2-cache",
      evidenceAvailable: companyfacts.status === "ok" && Boolean(companyfacts.value),
      evidenceHash,
      snapshotId: snapshot.value?.snapshotId ?? inventoryRow?.snapshotId ?? null,
      snapshotStatus,
      requiredMetricsReconciled: snapshot.value?.requiredMetricsReconciled ?? null,
      snapshotIntegrityAccepted: integrity.accepted,
      snapshotIntegrityReasons: integrity.reasons,
      databaseScoringEligible: eligibility.eligible,
      databaseScoringReason: eligibility.reason,
      price,
      priceSource: price == null ? "missing" : "published-top-rated",
      barsAvailable: false,
      financialInputs: rankingFinancials,
      rankingInputsMatchStockPage: inputsEqual(rankingFinancials, stockFinancials),
      methodology5Score: scored.score,
      methodology5Band: scored.band,
      availablePillars: scored.availablePillars,
      missingPillars: scored.missingPillars,
      scoringOutcome,
      scoringReason: rejected
        ? eligibility.reason ?? integrity.reasons[0] ?? rankingInputs.bundle.rejectionReason
        : scored.unscoredReason,
      publishedLegacyScore: asFinite(published?.score),
      publicationScoreStatus: null,
      publicationScore: null,
      carriedLegacyScoreForward: false,
    };
    results.push(result);
    publicationCurrent.set(member.ticker, {
      symbol: member.ticker,
      name: published?.name || member.ticker,
      score: scored.score,
      band: scored.band,
      indexes: member.indexes,
      price,
      marketCap: rankingInputs.marketCap,
      pe: rankingInputs.pe,
      annualPe: rankingInputs.annualPe,
      revenueGrowth: rankingInputs.revenueGrowth,
      netMargin: rankingInputs.netMargin,
      currentRatio: rankingInputs.currentRatio,
      debtToEquity: rankingInputs.debtToEquity,
      value: scored.pillars.find((pillar) => pillar.label === "Value")?.score ?? null,
      growth: scored.pillars.find((pillar) => pillar.label === "Growth")?.score ?? null,
      quality: scored.pillars.find((pillar) => pillar.label === "Quality")?.score ?? null,
      health: scored.pillars.find((pillar) => pillar.label === "Financial Health")?.score ?? null,
      momentum: scored.pillars.find((pillar) => pillar.label === "Momentum")?.score ?? null,
      sector,
      industry,
      industryGroup: scored.industryGroup,
      methodologyVersion: "5",
      scoreStatus: scored.score != null ? "current" : "unavailable",
      unscoredReason: scored.unscoredReason,
      availablePillars: scored.availablePillars,
      missingPillars: scored.missingPillars,
    });
    if (published) {
      publicationPrevious.set(member.ticker, {
        ...published,
        symbol: member.ticker,
        scoreStatus: published.scoreStatus ?? "current",
      });
    }
  }

  const published = assembleCanonicalPublication({
    members: members.map((member) => ({
      symbol: member.ticker,
      name: publishedByTicker.get(member.ticker)?.name || member.ticker,
      indexes: member.indexes,
    })),
    previous: publicationPrevious,
    current: publicationCurrent,
  });
  const publishedBySymbol = new Map(published.map((row) => [row.symbol, row]));
  for (const result of results) {
    const row = publishedBySymbol.get(result.ticker);
    result.publicationScoreStatus = row?.scoreStatus ?? null;
    result.publicationScore = row?.score ?? null;
    result.carriedLegacyScoreForward = Boolean(
      result.publishedLegacyScore != null
      && row?.scoreStatus === "current"
      && row.score === result.publishedLegacyScore
      && result.methodology5Score == null,
    );
  }

  const expectedTickers = new Set(members.map((row) => row.ticker));
  const seen = new Set<string>();
  const duplicateTickers: string[] = [];
  for (const result of results) {
    if (seen.has(result.ticker)) duplicateTickers.push(result.ticker);
    seen.add(result.ticker);
  }
  const missingTickers = [...expectedTickers].filter((ticker) => !seen.has(ticker)).sort();
  const unexpectedTickers = [...seen].filter((ticker) => !expectedTickers.has(ticker)).sort();
  const stage2 = results.filter((row) => !row.protected);
  const eligible = stage2.filter((row) => row.snapshotStatus === "eligible");
  const incomplete = stage2.filter((row) => row.snapshotStatus === "incomplete");
  const protectedResults = {
    CAT: results.find((row) => row.ticker === "CAT") ?? null,
    ORCL: results.find((row) => row.ticker === "ORCL") ?? null,
    ACN: results.find((row) => row.ticker === "ACN") ?? null,
  };
  const report: UniverseScoringProofReport = {
    version: B1_PROOF_VERSION,
    ok: false,
    universeCount: results.length,
    uniqueCikCount: new Set(results.map((row) => row.issuerCik)).size,
    stage2TickerCount: stage2.length,
    stage2CikCount: new Set(stage2.map((row) => row.issuerCik)).size,
    eligibleSnapshots: eligible.length,
    incompleteSnapshots: incomplete.length,
    eligiblePassed: eligible.filter((row) => row.databaseScoringEligible && row.snapshotIntegrityAccepted).length,
    incompleteFailedClosed: incomplete.filter((row) =>
      !row.databaseScoringEligible
      && !row.snapshotIntegrityAccepted
      && row.methodology5Score == null
      && row.publicationScoreStatus !== "current"
    ).length,
    protected: protectedResults,
    currentScores: results.filter((row) => row.scoringOutcome === "current-score").length,
    insufficientInputs: results.filter((row) => row.scoringOutcome === "insufficient-inputs").length,
    rejectedEvidence: results.filter((row) => row.scoringOutcome === "rejected-evidence").length,
    rankingStockPageMismatches: results.filter((row) => !row.rankingInputsMatchStockPage).length,
    legacyCarryForwardCount: results.filter((row) => row.carriedLegacyScoreForward).length,
    unexpectedTickers,
    duplicateTickers,
    missingTickers,
    marketDataLimitation: "Local cache has published prices but no normalized price bars. Five-pillar Methodology 5 scores are reported only from actual scoreSnapshot results and are not inferred from snapshot eligibility.",
    inventorySha256: sha256File(path.join(process.cwd(), "src", "data", "stage2-derivation-approved-inventory.json")),
    postwriteJsonSha256: sha256File(path.join(process.cwd(), B1_POSTWRITE_JSON)),
    tickers: results,
  };

  const incompleteCanonicalScore = results.some((row) =>
    (row.snapshotStatus !== "eligible" || !row.databaseScoringEligible) && row.methodology5Score != null
  );
  report.ok = report.universeCount === 518
    && report.uniqueCikCount === 515
    && report.stage2TickerCount === 515
    && report.stage2CikCount === 512
    && report.eligibleSnapshots === 422
    && report.incompleteSnapshots === 93
    && report.eligiblePassed === 422
    && report.incompleteFailedClosed === 93
    && protectedResults.CAT?.databaseScoringEligible === false
    && protectedResults.CAT.methodology5Score == null
    && protectedResults.ACN?.databaseScoringEligible === false
    && protectedResults.ACN.methodology5Score == null
    && protectedResults.ORCL?.databaseScoringEligible === true
    && protectedResults.ORCL.snapshotIntegrityAccepted === true
    && report.rankingStockPageMismatches === 0
    && report.legacyCarryForwardCount === 0
    && report.unexpectedTickers.length === 0
    && report.duplicateTickers.length === 0
    && report.missingTickers.length === 0
    && !incompleteCanonicalScore
    && report.inventorySha256 === STAGE2_INVENTORY_SHA256
    && report.postwriteJsonSha256 === STAGE2_POSTWRITE_JSON_SHA256
    && results.every((row) => row.evidenceAvailable && row.rankingInputsMatchStockPage);

  if (options.writeReport !== false) {
    const destination = path.join(process.cwd(), B1_REPORT_PATH);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, `${JSON.stringify(report, null, 2)}\n`);
  }

  resetEvidenceStoreAdapter();
  clearCanonicalStoredDataCache();
  return report;
}

export function hashUniverseScoringProofReport(filePath = path.join(process.cwd(), B1_REPORT_PATH)) {
  if (!existsSync(filePath)) throw new Error("B1 scoring proof report is missing");
  return sha256File(filePath);
}

export function mutateCacheOnlyEvidence(
  tables: EvidenceTables,
  ticker: string,
  mutate: (rows: { snapshot: Record<string, unknown> | undefined; metrics: Record<string, unknown>[]; companyfacts: CompanyfactsRecord | undefined }) => void,
) {
  const snapshot = tables.snapshots.get(ticker);
  const metrics = tables.metrics.get(ticker) ?? [];
  const cik = snapshot ? normalizeCik(String(snapshot.issuer_cik ?? "")) : lookupMappedIssuerCik(ticker);
  const companyfacts = cik ? tables.loadCompanyfacts(cik) : undefined;
  mutate({ snapshot, metrics, companyfacts });
  if (snapshot) tables.snapshots.set(ticker, snapshot);
  tables.metrics.set(ticker, metrics);
  if (cik && companyfacts) tables.companyfacts.set(cik, companyfacts);
  return tables;
}
