import { businessPayloadEqual, secFactKey, type SecIngestRow } from "./sec-ingest-accounting";
import { cacheKey, expiresAtFor, type CacheRecord, type DataCategory } from "./data-freshness-policy";
import type { FilingObservation } from "./xbrl-observation";

export type PersistedRawFilingDocument = {
  issuerCik: string;
  accession: string;
  document: string;
  contentHash: string;
  html: string;
  storedAt: string;
};

export type PersistedFilingEvidence = {
  issuerCik: string;
  ticker: string;
  accession: string;
  document: string;
  form: string | null;
  filingDate: string | null;
  reportDate: string | null;
  parserVersion: string;
  contentHash: string;
  sourceHash: string;
  observations: FilingObservation[];
  storedAt: string;
  amendmentOfAccession: string | null;
  supersedesAccession: string | null;
  evidenceStatus: "preserved" | "rejected" | "review_required";
};

export type LatestPrice = {
  ticker: string;
  trading_date: string;
  close: number;
  currency: string | null;
  exchange: string | null;
  validation_status: string;
};

export type PriceBar = {
  ticker: string;
  trading_date: string;
  high: number | null;
  low: number | null;
  close: number;
};

export type StoredScore = {
  ticker: string;
  score: number | null;
  retrievedAt: string;
};

function normalizeDate(value: string | null | undefined): string | null {
  if (!value) return null;
  return String(value).slice(0, 10);
}

/** Isolated in-memory store. Never connects to production. */
export class IsolatedMarketStore {
  latest = new Map<string, LatestPrice>();
  bars = new Map<string, PriceBar[]>();
  facts = new Map<string, SecIngestRow>();
  filingEvidence = new Map<string, PersistedFilingEvidence>();
  rawFilingDocuments = new Map<string, PersistedRawFilingDocument>();
  cache = new Map<string, CacheRecord>();
  scores = new Map<string, StoredScore>();
  writes = 0;
  factWrites = 0;
  priceWrites = 0;

  getLatest(ticker: string): LatestPrice | null {
    return this.latest.get(ticker) ?? null;
  }

  getBars(ticker: string): PriceBar[] {
    return [...(this.bars.get(ticker) ?? [])];
  }

  getFacts(ticker: string): SecIngestRow[] {
    return [...this.facts.values()].filter((row) => row.ticker === ticker);
  }

  filingEvidenceKey(row: Pick<PersistedFilingEvidence, "issuerCik" | "accession" | "document" | "parserVersion" | "contentHash">) {
    return `${row.issuerCik}|${row.accession}|${row.document}|${row.parserVersion}|${row.contentHash}`;
  }

  rawFilingDocumentKey(row: Pick<PersistedRawFilingDocument, "issuerCik" | "accession" | "document" | "contentHash">) {
    return `${row.issuerCik}|${row.accession}|${row.document}|${row.contentHash}`;
  }

  persistRawFilingDocument(row: PersistedRawFilingDocument): "inserted" | "unchanged_identical" {
    const key = this.rawFilingDocumentKey(row);
    const existing = this.rawFilingDocuments.get(key);
    if (existing) return "unchanged_identical";
    this.rawFilingDocuments.set(key, row);
    this.writes += 1;
    return "inserted";
  }

  findRawFilingDocument(row: Pick<PersistedRawFilingDocument, "issuerCik" | "accession" | "document" | "contentHash">) {
    return this.rawFilingDocuments.get(this.rawFilingDocumentKey(row)) ?? null;
  }

  persistFilingEvidence(row: PersistedFilingEvidence): "inserted" | "unchanged_identical" | "conflict_preserved" {
    const key = this.filingEvidenceKey(row);
    const existing = this.filingEvidence.get(key);
    if (existing) {
      const same = existing.contentHash === row.contentHash
        && existing.parserVersion === row.parserVersion
        && JSON.stringify(existing.observations) === JSON.stringify(row.observations);
      return same ? "unchanged_identical" : "conflict_preserved";
    }
    this.filingEvidence.set(key, row);
    this.writes += 1;
    return "inserted";
  }

  findFilingEvidence(row: Pick<PersistedFilingEvidence, "issuerCik" | "accession" | "document" | "parserVersion" | "contentHash">) {
    return this.filingEvidence.get(this.filingEvidenceKey(row)) ?? null;
  }

  getFilingEvidence(issuerCik: string, parserVersion?: string): PersistedFilingEvidence[] {
    return [...this.filingEvidence.values()].filter((row) => row.issuerCik === issuerCik && (!parserVersion || row.parserVersion === parserVersion));
  }

  getCache(ticker: string, category: DataCategory): CacheRecord | null {
    return this.cache.get(cacheKey(ticker, category)) ?? null;
  }

  putCache(record: CacheRecord) {
    this.cache.set(cacheKey(record.ticker, record.category), record);
  }

  markCache(options: {
    ticker: string;
    provider: CacheRecord["provider"];
    category: DataCategory;
    retrievedAt: Date;
    asOf: string | null;
    status: CacheRecord["status"];
  }) {
    this.putCache({
      ticker: options.ticker,
      provider: options.provider,
      category: options.category,
      retrievedAt: options.retrievedAt.toISOString(),
      asOf: options.asOf,
      expiresAt: expiresAtFor(options.category, options.retrievedAt),
      status: options.status,
    });
  }

  upsertFact(row: SecIngestRow): "inserted" | "updated" | "unchanged_identical" | "retained_equal_filed_conflict" | "retained_older_or_invalid" {
    const key = secFactKey(row);
    const existing = this.facts.get(key);
    if (!existing) {
      this.facts.set(key, row);
      this.writes += 1;
      this.factWrites += 1;
      return "inserted";
    }
    if (businessPayloadEqual(existing, row)) return "unchanged_identical";
    const incomingFiled = normalizeDate(row.filed);
    const existingFiled = normalizeDate(existing.filed);
    if (!incomingFiled) return "retained_older_or_invalid";
    if (existing.validation_status === "valid" && existingFiled && incomingFiled && existingFiled >= incomingFiled) {
      return existingFiled === incomingFiled ? "retained_equal_filed_conflict" : "retained_older_or_invalid";
    }
    this.facts.set(key, row);
    this.writes += 1;
    this.factWrites += 1;
    return "updated";
  }

  upsertLatest(row: LatestPrice) {
    this.latest.set(row.ticker, row);
    this.writes += 1;
    this.priceWrites += 1;
  }

  upsertBars(ticker: string, rows: PriceBar[]) {
    const current = new Map((this.bars.get(ticker) ?? []).map((bar) => [bar.trading_date, bar]));
    for (const row of rows) current.set(row.trading_date, row);
    this.bars.set(
      ticker,
      [...current.values()].sort((left, right) => left.trading_date.localeCompare(right.trading_date)),
    );
    this.writes += rows.length;
    this.priceWrites += rows.length;
  }
}
