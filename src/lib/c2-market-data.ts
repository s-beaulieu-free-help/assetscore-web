import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { finitePrice, historyEligibility } from "./data-eligibility";
import { quoteFreshnessStatus } from "./quote-freshness";
import { assembleCanonicalPublication, currentSessionPriceFields, type PublishedScoreRow } from "./ranking-publication";
import { industryGroupFor, scoreSnapshot, type IndustryGroup } from "./score";
import {
  barHistorySinceDate,
  historyIsBlocked,
  priceScoringInputs,
  type ScoringBarRow,
} from "./scoring-inputs";
import { lookupMappedIssuerCik } from "./issuer-cik-map";
import { loadPublishedUniverse } from "./universe-membership";
import { lastExpectedUsSession } from "./us-market-calendar";
import { normalizeAssetScoreTicker } from "./security-identity";

export const C2_MARKET_DATA_VERSION = "phase12-c2-local-market-data-1";
export const C2_MARKET_REPORT_PATH = path.join(".cache", "m5-c2-scoring-preview", "c2-market-data-access.json");
export const C2_LOCAL_NORMALIZED_BAR_ROOT = path.join(".cache", "m5-c2-market-data", "normalized-price-bars");

export const C2_REQUIRED_MARKET_TABLES = [
  "latest_prices",
  "normalized_price_bars",
  "corporate_actions",
  "normalization_decisions",
] as const;

export const C2_MARKET_READ_ROLE = "market_data_scoring_read";

export const C2_FORBIDDEN_MARKET_ROLES = [
  "postgres",
  "service_role",
  "sec_ticker_ingest",
  "canonical_scoring_read",
  "anon",
  "authenticated",
  "authenticator",
  "supabase_admin",
] as const;

export const C2_EVIDENCE_TABLES = [
  "sec_companyfacts_raw",
  "sec_canonical_derived_metrics",
  "sec_canonical_snapshot_integrity",
] as const;

type PublishedUniverseRow = {
  symbol: string;
  name?: string;
  score?: number | null;
  price?: number | null;
  sector?: string | null;
  industry?: string | null;
};

type CoverageCsvRow = {
  ticker: string;
  latest_status: string;
  latest_date: string;
  history_status: string;
  history_bars: string;
};

export type C2LatestPriceInput = {
  ticker: string;
  close: number | null;
  tradingDate: string | null;
  retrievedAt: string | null;
  validationStatus: string | null;
  source: "published-top-rated" | "validated-latest-price" | "missing";
};

export type C2MarketTickerCoverage = {
  ticker: string;
  issuerCik: string | null;
  publishedPrice: number | null;
  publishedPriceAvailable: boolean;
  publishedAt: string | null;
  publishedPriceFreshness: "current" | "stale" | "unavailable";
  localNormalizedBarsAvailable: boolean;
  localNormalizedBarCount: number;
  coverageReportLatestDate: string | null;
  coverageReportHistoryBars: number | null;
  coverageReportHistoryStatus: string | null;
  historyBlocked: boolean;
  momentumRunnable: boolean;
  missingInputs: string[];
  failClosedReason: string | null;
};

export type C2MarketCoverageReport = {
  version: typeof C2_MARKET_DATA_VERSION;
  generatedAt: string;
  asOfSession: string;
  universeCount: number;
  publishedPricesAvailable: number;
  localNormalizedBarsAvailable: number;
  momentumRunnable: number;
  historyBlocked: number;
  stalePublishedPrices: number;
  missingPublishedPrices: number;
  productionQueriesExecuted: false;
  marketstackQueriesExecuted: false;
  requiredMarketTables: typeof C2_REQUIRED_MARKET_TABLES;
  evidenceTablesRemainOnCanonicalScoringRead: typeof C2_EVIDENCE_TABLES;
  forbiddenMarketRoles: typeof C2_FORBIDDEN_MARKET_ROLES;
  localBarCachePresent: boolean;
  coverageReportIsMetadataOnly: true;
  tickers: C2MarketTickerCoverage[];
};

function sha256File(filePath: string) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex").toUpperCase();
}

function asFinite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readCsv(filePath: string): CoverageCsvRow[] {
  if (!existsSync(filePath)) return [];
  const lines = readFileSync(filePath, "utf8").trim().split(/\r?\n/);
  const header = lines[0]?.split(",") ?? [];
  return lines.slice(1).map((line) => {
    const cells = line.split(",");
    return Object.fromEntries(header.map((name, index) => [name, cells[index] ?? ""])) as CoverageCsvRow;
  });
}

export function databaseRoleFromUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    const user = decodeURIComponent(parsed.username || "").trim();
    if (!user) return null;
    return user.split(".")[0] ?? user;
  } catch {
    return null;
  }
}

export function assertAuthorizedC2MarketReadRole(role: string | null | undefined) {
  const normalized = (role ?? "").trim().toLowerCase();
  if (!normalized) throw new Error("C2 market-data reads require a dedicated read-only market role.");
  if ((C2_FORBIDDEN_MARKET_ROLES as readonly string[]).includes(normalized)) {
    throw new Error(`C2 market-data reads cannot use ${normalized}.`);
  }
  if (normalized !== C2_MARKET_READ_ROLE) {
    throw new Error("C2 market-data reads require market_data_scoring_read.");
  }
  return normalized;
}

export function assertAuthorizedC2MarketDatabaseUrl(url: string) {
  return assertAuthorizedC2MarketReadRole(databaseRoleFromUrl(url));
}

export type C2SectorMetricReportingClass =
  | "sector-metrics-unavailable"
  | "optional-general-health-metric-missing"
  | "none";

export type C2SectorMetricDiagnosis = {
  industryGroup: IndustryGroup;
  nonGeneralIndustryGroup: boolean;
  methodology5SectorMetricsUnavailable: boolean;
  optionalGeneralHealthMetricMissing: boolean;
  reportingClass: C2SectorMetricReportingClass;
};

/**
 * Reporting-only sector diagnostic.
 * Methodology 5 leaves banks, insurers, and REITs unscored with
 * sector-metrics-unavailable after canonical evidence is accepted.
 * A missing current ratio or debt-to-equity on a general company is optional
 * and does not by itself make the ticker sector-metrics-unavailable.
 */
export function diagnoseC2SectorMetrics(input: {
  sector?: string | null;
  industry?: string | null;
  industryGroup?: string | null;
  scoringReason?: string | null;
  currentRatio?: number | null;
  debtToEquity?: number | null;
}): C2SectorMetricDiagnosis {
  const industryGroup = input.industryGroup === "bank" || input.industryGroup === "insurance" || input.industryGroup === "reit"
    ? input.industryGroup
    : industryGroupFor(input.sector, input.industry);
  const nonGeneralIndustryGroup = industryGroup !== "general";
  const methodology5SectorMetricsUnavailable = input.scoringReason != null
    ? input.scoringReason === "sector-metrics-unavailable"
    : nonGeneralIndustryGroup;
  const optionalGeneralHealthMetricMissing =
    industryGroup === "general" && (input.currentRatio == null || input.debtToEquity == null);
  return {
    industryGroup,
    nonGeneralIndustryGroup,
    methodology5SectorMetricsUnavailable,
    optionalGeneralHealthMetricMissing,
    reportingClass: methodology5SectorMetricsUnavailable
      ? "sector-metrics-unavailable"
      : optionalGeneralHealthMetricMissing
        ? "optional-general-health-metric-missing"
        : "none",
  };
}

export function diagnoseC2PriceSessionCoverage(tradingDate: string | null | undefined, lastExpectedSession: string) {
  if (!tradingDate) return "missing" as const;
  return tradingDate >= lastExpectedSession ? "covers-last-session" as const : "before-last-session" as const;
}

export function validateLatestPriceInput(input: C2LatestPriceInput) {
  const price = finitePrice(input.close);
  if (price == null) {
    return { accepted: false as const, price: null, reason: "latest-price-invalid" };
  }
  if (input.validationStatus && input.validationStatus !== "valid") {
    return { accepted: false as const, price: null, reason: "latest-price-unvalidated" };
  }
  return { accepted: true as const, price, reason: null };
}

export function validateNormalizedBars(bars: ScoringBarRow[], sinceDate = barHistorySinceDate()) {
  const accepted: ScoringBarRow[] = [];
  for (const bar of bars) {
    const close = finitePrice(bar.close);
    if (!bar.trading_date || close == null) continue;
    if (bar.trading_date < sinceDate) continue;
    accepted.push({
      trading_date: bar.trading_date,
      high: asFinite(bar.high),
      low: asFinite(bar.low),
      close,
    });
  }
  accepted.sort((left, right) => left.trading_date.localeCompare(right.trading_date));
  return accepted;
}

export function momentumInputsRunnable(
  ticker: string,
  price: number,
  bars: ScoringBarRow[],
  options: {
    actions?: Array<{ action_date?: string; date?: string; factor: number | null }>;
    decisions?: Array<{ published_date?: string; publishedDate?: string; action: string }>;
  } = {},
) {
  const historyBlocked = historyIsBlocked(ticker, bars, options.actions ?? [], options.decisions ?? [], { coverageGates: true });
  const inputs = priceScoringInputs(ticker, bars, { coverageGates: true, historyBlocked });
  if (
    inputs.yearLow != null
    && inputs.yearHigh != null
    && Number.isFinite(inputs.yearLow)
    && Number.isFinite(inputs.yearHigh)
    && inputs.yearHigh > inputs.yearLow
    && Number.isFinite(price)
  ) {
    return true;
  }
  return inputs.history.length >= 40;
}

export function localNormalizedBarCachePath(ticker: string, cwd = process.cwd()) {
  return path.join(cwd, C2_LOCAL_NORMALIZED_BAR_ROOT, `${normalizeAssetScoreTicker(ticker)}.json`);
}

export function loadLocalNormalizedBars(ticker: string, cwd = process.cwd()): ScoringBarRow[] {
  const filePath = localNormalizedBarCachePath(ticker, cwd);
  if (!existsSync(filePath)) return [];
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { bars?: ScoringBarRow[] };
  return validateNormalizedBars(Array.isArray(parsed.bars) ? parsed.bars : []);
}

export function loadPublishedMarketRows(cwd = process.cwd()) {
  const dataset = JSON.parse(readFileSync(path.join(cwd, "src", "data", "top-rated.json"), "utf8")) as {
    publishedAt?: string;
    universe?: PublishedUniverseRow[];
  };
  return {
    publishedAt: dataset.publishedAt ?? null,
    rows: dataset.universe ?? [],
  };
}

export function scoreWithValidatedMarketInputs(options: {
  ticker: string;
  price: number | null;
  bars: ScoringBarRow[];
  sector?: string | null;
  industry?: string | null;
  financials?: {
    pe?: number | null;
    revenueGrowth?: number | null;
    netMargin?: number | null;
    currentRatio?: number | null;
    debtToEquity?: number | null;
    revenue?: number | null;
    operatingIncome?: number | null;
    shareholdersEquity?: number | null;
    operatingCashFlow?: number | null;
    cash?: number | null;
    currentLiabilities?: number | null;
    currentAssets?: number | null;
    inventory?: number | null;
    totalDebt?: number | null;
    interestExpense?: number | null;
    exceptionalGainLoss?: number | null;
    statementDate?: string | null;
  };
}) {
  const validatedPrice = validateLatestPriceInput({
    ticker: options.ticker,
    close: options.price,
    tradingDate: null,
    retrievedAt: null,
    validationStatus: "valid",
    source: options.price == null ? "missing" : "validated-latest-price",
  });
  const bars = validateNormalizedBars(options.bars);
  if (!validatedPrice.accepted || validatedPrice.price == null) {
    return {
      price: null,
      bars,
      yearLow: null,
      yearHigh: null,
      history: [] as Array<{ date: string; price: number }>,
      scored: scoreSnapshot({
        price: Number.NaN,
        pe: null,
        revenueGrowth: null,
        netMargin: null,
        currentRatio: null,
        debtToEquity: null,
        yearLow: null,
        yearHigh: null,
        history: [],
        sector: options.sector,
        industry: options.industry,
      }),
      failClosedReason: validatedPrice.reason,
    };
  }
  const market = priceScoringInputs(options.ticker, bars, { coverageGates: true });
  const financials = options.financials ?? {};
  const scored = scoreSnapshot({
    price: validatedPrice.price,
    pe: financials.pe ?? null,
    revenueGrowth: financials.revenueGrowth ?? null,
    netMargin: financials.netMargin ?? null,
    currentRatio: financials.currentRatio ?? null,
    debtToEquity: financials.debtToEquity ?? null,
    revenue: financials.revenue ?? null,
    operatingIncome: financials.operatingIncome ?? null,
    shareholdersEquity: financials.shareholdersEquity ?? null,
    operatingCashFlow: financials.operatingCashFlow ?? null,
    cash: financials.cash ?? null,
    currentLiabilities: financials.currentLiabilities ?? null,
    currentAssets: financials.currentAssets ?? null,
    inventory: financials.inventory ?? null,
    totalDebt: financials.totalDebt ?? null,
    interestExpense: financials.interestExpense ?? null,
    exceptionalGainLoss: financials.exceptionalGainLoss ?? null,
    yearLow: market.yearLow,
    yearHigh: market.yearHigh,
    history: market.history,
    sector: options.sector,
    industry: options.industry,
    statementDate: financials.statementDate ?? null,
  });
  return {
    price: validatedPrice.price,
    bars,
    yearLow: market.yearLow,
    yearHigh: market.yearHigh,
    history: market.history,
    scored,
    failClosedReason: scored.score == null ? scored.unscoredReason : null,
  };
}

export function publicationNeverCarriesLegacyScore(previousScore: number, current: PublishedScoreRow | undefined) {
  const assembled = assembleCanonicalPublication({
    members: [{ symbol: "TEST", name: "Test", indexes: ["sp500"] }],
    previous: new Map([["TEST", {
      symbol: "TEST",
      name: "Test",
      score: previousScore,
      band: "Mixed",
      indexes: ["sp500"],
      price: 10,
      ...currentSessionPriceFields(),
      marketCap: null,
      pe: null,
      annualPe: null,
      revenueGrowth: null,
      netMargin: null,
      currentRatio: null,
      debtToEquity: null,
      value: 50,
      growth: 50,
      quality: 50,
      health: 50,
      momentum: 50,
      sector: null,
      industry: null,
      industryGroup: "general",
      methodologyVersion: "4",
      scoreStatus: "current",
    }]]),
    current: current ? new Map([["TEST", current]]) : new Map(),
  });
  return assembled[0];
}

export function buildLocalMarketCoverage(options: { cwd?: string; now?: Date } = {}): C2MarketCoverageReport {
  const cwd = options.cwd ?? process.cwd();
  const now = options.now ?? new Date();
  const published = loadPublishedMarketRows(cwd);
  const universe = loadPublishedUniverse(cwd);
  const coverageRows = new Map(
    readCsv(path.join(cwd, "shadow", "marketstack", "reports", "validated-coverage.csv"))
      .map((row) => [normalizeAssetScoreTicker(row.ticker), row]),
  );
  const publishedByTicker = new Map(
    published.rows.map((row) => [normalizeAssetScoreTicker(row.symbol), row]),
  );
  const tickers = universe.map((member) => {
    const ticker = normalizeAssetScoreTicker(member.symbol);
    const publishedRow = publishedByTicker.get(ticker);
    const publishedPrice = finitePrice(asFinite(publishedRow?.price ?? null));
    const bars = loadLocalNormalizedBars(ticker, cwd);
    const coverage = coverageRows.get(ticker);
    const historyBlocked = historyEligibility(ticker) === "BLOCKED";
    const momentumRunnable = publishedPrice != null && momentumInputsRunnable(ticker, publishedPrice, bars);
    const freshness = quoteFreshnessStatus(
      publishedPrice == null
        ? null
        : {
            trading_date: published.publishedAt?.slice(0, 10) ?? "",
            close: publishedPrice,
            retrieved_at: published.publishedAt,
            validation_status: "valid",
          },
      now,
    );
    const missingInputs: string[] = [];
    if (publishedPrice == null) missingInputs.push("latest-price");
    if (bars.length === 0) missingInputs.push("normalized-price-bars");
    if (!momentumRunnable) missingInputs.push("momentum");
    missingInputs.push("corporate-actions", "normalization-decisions");
    return {
      ticker,
      issuerCik: lookupMappedIssuerCik(ticker),
      publishedPrice,
      publishedPriceAvailable: publishedPrice != null,
      publishedAt: published.publishedAt,
      publishedPriceFreshness: freshness,
      localNormalizedBarsAvailable: bars.length > 0,
      localNormalizedBarCount: bars.length,
      coverageReportLatestDate: coverage?.latest_date || null,
      coverageReportHistoryBars: coverage?.history_bars ? Number(coverage.history_bars) : null,
      coverageReportHistoryStatus: coverage?.history_status || null,
      historyBlocked,
      momentumRunnable,
      missingInputs,
      failClosedReason: momentumRunnable ? null : bars.length === 0 ? "normalized-price-bars-missing" : "momentum-inputs-unavailable",
    } satisfies C2MarketTickerCoverage;
  });

  return {
    version: C2_MARKET_DATA_VERSION,
    generatedAt: now.toISOString(),
    asOfSession: lastExpectedUsSession(now),
    universeCount: tickers.length,
    publishedPricesAvailable: tickers.filter((row) => row.publishedPriceAvailable).length,
    localNormalizedBarsAvailable: tickers.filter((row) => row.localNormalizedBarsAvailable).length,
    momentumRunnable: tickers.filter((row) => row.momentumRunnable).length,
    historyBlocked: tickers.filter((row) => row.historyBlocked).length,
    stalePublishedPrices: tickers.filter((row) => row.publishedPriceFreshness === "stale").length,
    missingPublishedPrices: tickers.filter((row) => !row.publishedPriceAvailable).length,
    productionQueriesExecuted: false,
    marketstackQueriesExecuted: false,
    requiredMarketTables: C2_REQUIRED_MARKET_TABLES,
    evidenceTablesRemainOnCanonicalScoringRead: C2_EVIDENCE_TABLES,
    forbiddenMarketRoles: C2_FORBIDDEN_MARKET_ROLES,
    localBarCachePresent: existsSync(path.join(cwd, C2_LOCAL_NORMALIZED_BAR_ROOT)),
    coverageReportIsMetadataOnly: true,
    tickers,
  };
}

export function writeLocalMarketCoverageReport(report: C2MarketCoverageReport, cwd = process.cwd()) {
  const destination = path.join(cwd, C2_MARKET_REPORT_PATH);
  mkdirSync(path.dirname(destination), { recursive: true });
  writeFileSync(destination, `${JSON.stringify(report, null, 2)}\n`);
  return { path: destination, sha256: sha256File(destination) };
}
