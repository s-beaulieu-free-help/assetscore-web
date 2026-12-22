export type Member = { symbol: string; name: string };

export const INDEX_LISTS = [
  { id: "sp500", name: "S&P 500", endpoint: "sp500-constituent", min: 450, max: 520 },
  { id: "nasdaq100", name: "Nasdaq 100", endpoint: "nasdaq-constituent", min: 90, max: 110 },
  { id: "dow", name: "Dow Jones", endpoint: "dowjones-constituent", min: 25, max: 35 },
] as const;

export type IndexList = (typeof INDEX_LISTS)[number];

const TICKER = /^[A-Z][A-Z0-9.-]{0,9}$/;

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export function validateConstituents(rows: unknown, list: Pick<IndexList, "name" | "min" | "max">): Member[] {
  if (!Array.isArray(rows)) throw new Error(`${list.name} constituent response was not a list.`);
  const members: Member[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object") throw new Error(`${list.name} constituent list contains an invalid row.`);
    const record = row as { symbol?: unknown; name?: unknown };
    const symbol = typeof record.symbol === "string" ? record.symbol.trim().toUpperCase() : "";
    const name = typeof record.name === "string" ? record.name.trim() : "";
    if (!TICKER.test(symbol) || !name) throw new Error(`${list.name} constituent list contains an invalid ticker.`);
    if (seen.has(symbol)) throw new Error(`${list.name} constituent list contains a duplicate ticker.`);
    seen.add(symbol);
    members.push({ symbol, name });
  }
  if (members.length < list.min || members.length > list.max) {
    throw new Error(`${list.name} has ${members.length} constituents, outside ${list.min}-${list.max}.`);
  }
  return members;
}

export function membersFromDataset(raw: string | null, list: IndexList): Member[] {
  if (!raw) throw new Error("No last-known-good dataset is stored.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("The stored dataset could not be read.");
  }
  const published = parsed as { membership?: unknown; universe?: unknown };
  const source = Array.isArray(published.membership) && published.membership.length > 0 ? published.membership : published.universe;
  if (!Array.isArray(source)) throw new Error("The stored dataset has no constituent universe.");
  const rows = [];
  for (const row of source) {
    if (!row || typeof row !== "object") continue;
    const record = row as { symbol?: unknown; name?: unknown; indexes?: unknown };
    if (!Array.isArray(record.indexes) || !record.indexes.includes(list.id)) continue;
    rows.push({ symbol: record.symbol, name: record.name });
  }
  return validateConstituents(rows, list);
}

/**
 * Live index membership is no longer retrieved from FMP.
 * SEC and Marketstack do not currently supply these membership lists.
 */
export async function requestConstituents(_options: {
  endpoint: string;
  apiKey: string;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}): Promise<unknown> {
  throw new Error("Live index membership retrieval is retired. Use the last-known-good published dataset.");
}

export async function loadIndexMembers(options: {
  list: IndexList;
  apiKey?: string;
  cachedRaw: string | null;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}): Promise<{ members: Member[]; source: string; detail: string | null }> {
  void options.apiKey;
  void options.fetchImpl;
  void options.sleep;
  void options.timeoutMs;
  try {
    return {
      members: membersFromDataset(options.cachedRaw, options.list),
      source: "last-known-good cache",
      detail: "Live index membership retrieval is retired.",
    };
  } catch (error) {
    const cached = error instanceof Error ? error.message : "The stored dataset could not be used.";
    throw new Error(
      `${options.list.name} could not be loaded from last-known-good cache. ${cached} The previous dataset was left in place.`,
    );
  }
}
