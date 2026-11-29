export type Member = { symbol: string; name: string };

export const INDEX_LISTS = [
  { id: "sp500", name: "S&P 500", endpoint: "sp500-constituent", min: 450, max: 520 },
  { id: "nasdaq100", name: "Nasdaq 100", endpoint: "nasdaq-constituent", min: 90, max: 110 },
  { id: "dow", name: "Dow Jones", endpoint: "dowjones-constituent", min: 25, max: 35 },
] as const;

export type IndexList = (typeof INDEX_LISTS)[number];

const BASE = "https://financialmodelingprep.com/stable";
const ATTEMPTS = 4;
const TEMPORARY = new Set([408, 425, 429, 500, 502, 503, 504]);
const TICKER = /^[A-Z][A-Z0-9.-]{0,9}$/;

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

function delayFor(response: Response, attempt: number) {
  const backoff = Math.min(1000 * 2 ** attempt, 30_000);
  const retryAfter = Number(response.headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(Math.max(retryAfter * 1000, backoff), 120_000);
  return backoff;
}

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
  const universe = (parsed as { universe?: unknown }).universe;
  if (!Array.isArray(universe)) throw new Error("The stored dataset has no constituent universe.");
  const rows = [];
  for (const row of universe) {
    if (!row || typeof row !== "object") continue;
    const record = row as { symbol?: unknown; name?: unknown; indexes?: unknown };
    if (!Array.isArray(record.indexes) || !record.indexes.includes(list.id)) continue;
    rows.push({ symbol: record.symbol, name: record.name });
  }
  return validateConstituents(rows, list);
}

export async function requestConstituents(options: {
  endpoint: string;
  apiKey: string;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}): Promise<unknown> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = options.timeoutMs ?? 20_000;
  const url = `${BASE}/${options.endpoint}`;
  let lastStatus = "could not be reached";
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        headers: { apikey: options.apiKey },
        signal: controller.signal,
      });
      if (response.ok) return await response.json();
      lastStatus = `returned ${response.status}`;
      if (!TEMPORARY.has(response.status) || attempt === ATTEMPTS - 1) break;
      await sleep(delayFor(response, attempt));
    } catch (error) {
      lastStatus = error instanceof Error && error.name === "AbortError" ? "timed out" : "could not be reached";
      if (attempt === ATTEMPTS - 1) break;
      await sleep(Math.min(1000 * 2 ** attempt, 30_000));
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`${options.endpoint} ${lastStatus}.`);
}

export async function loadIndexMembers(options: {
  list: IndexList;
  apiKey: string;
  cachedRaw: string | null;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}): Promise<{ members: Member[]; source: string; detail: string | null }> {
  try {
    const rows = await requestConstituents({
      endpoint: options.list.endpoint,
      apiKey: options.apiKey,
      fetchImpl: options.fetchImpl,
      sleep: options.sleep,
      timeoutMs: options.timeoutMs,
    });
    return { members: validateConstituents(rows, options.list), source: options.list.endpoint, detail: null };
  } catch (error) {
    const primary = error instanceof Error ? error.message : `${options.list.endpoint} failed.`;
    try {
      return {
        members: membersFromDataset(options.cachedRaw, options.list),
        source: "last-known-good cache",
        detail: primary,
      };
    } catch (cacheError) {
      const cached = cacheError instanceof Error ? cacheError.message : "The stored dataset could not be used.";
      throw new Error(
        `${options.list.name} could not be loaded from ${options.list.endpoint}. ${primary} Last-known-good cache was not used: ${cached} The previous dataset was left in place.`,
      );
    }
  }
}
