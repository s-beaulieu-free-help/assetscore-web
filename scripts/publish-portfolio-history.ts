import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { planPortfolioHistorySnapshot, type JobPrice } from "../src/lib/portfolio-history-job";

const PAGE_SIZE = 1000;
const PUBLISH_ATTEMPTS = 3;
const RETRYABLE_PUBLISH_CODES = new Set(["40P01", "55P03"]);

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export type PortfolioHistoryJobOptions = {
  url: string;
  key: string;
  snapshotDate: string;
  fetch?: Fetch;
  log?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
};

class RestError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
  ) {
    super(message);
  }
}

function errorCode(body: string) {
  try {
    const code = (JSON.parse(body) as { code?: unknown } | null)?.code;
    return typeof code === "string" ? code : null;
  } catch {
    return null;
  }
}

function projectUrl(raw: string) {
  return raw.replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
}

function contentRange(response: Response, label: string) {
  const header = response.headers.get("content-range") ?? "";
  const match = /^(?:(\d+)-(\d+)|\*)\/(\d+)$/.exec(header);
  if (!match) throw new Error(`${label} returned no exact row count.`);
  return {
    start: match[1] === undefined ? null : Number(match[1]),
    end: match[2] === undefined ? null : Number(match[2]),
    total: Number(match[3]),
  };
}

function text(value: unknown, label: string) {
  if (typeof value !== "string" || value === "") throw new Error(`${label} returned an invalid row.`);
  return value;
}

export async function publishPortfolioHistory(options: PortfolioHistoryJobOptions) {
  const { key, snapshotDate } = options;
  const url = projectUrl(options.url);
  const send: Fetch = options.fetch ?? fetch;
  const log = options.log ?? console.log;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  if (!url || !key) throw new Error("Supabase credentials are missing.");

  async function rest(path: string, init?: RequestInit) {
    const label = path.split("?")[0];
    const response = await send(`${url}/rest/v1/${path}`, {
      ...init,
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!response.ok) {
      const body = await response.text();
      throw new RestError(`${label}: Supabase returned ${response.status}: ${body.slice(0, 240)}`, errorCode(body));
    }
    return response;
  }

  function rpcInit(body: Record<string, unknown>, headers: Record<string, string> = {}): RequestInit {
    return { method: "POST", body: JSON.stringify(body), headers };
  }

  async function readAll<T>(path: string, order: string, keyOf: (row: T) => string, init: RequestInit = {}) {
    const label = path.split("?")[0];
    const separator = path.includes("?") ? "&" : "?";
    const rows: T[] = [];
    const seen = new Set<string>();
    let total: number | null = null;
    for (;;) {
      const offset = rows.length;
      const response = await rest(`${path}${separator}order=${order}&limit=${PAGE_SIZE}&offset=${offset}`, {
        ...init,
        headers: { ...(init.headers ?? {}), Prefer: "count=exact" },
      });
      const range = contentRange(response, label);
      const chunk = (await response.json()) as unknown;
      if (!Array.isArray(chunk)) throw new Error(`${label} did not return a list of rows.`);
      if (total === null) total = range.total;
      else if (range.total !== total) throw new Error(`${label} changed while it was being read.`);
      if (chunk.length === 0) {
        if (offset === total) return rows;
        throw new Error(`${label} ended after ${offset} of ${total} rows.`);
      }
      if (range.start !== offset || range.end !== offset + chunk.length - 1 || offset + chunk.length > total) {
        throw new Error(`${label} returned an inconsistent page at offset ${offset}.`);
      }
      for (const row of chunk as T[]) {
        const id = keyOf(row);
        if (seen.has(id)) throw new Error(`${label} returned a duplicate row.`);
        seen.add(id);
        rows.push(row);
      }
      if (rows.length === total) return rows;
    }
  }

  function readRpc<T>(name: string, order: string, keyOf: (row: T) => string) {
    return readAll<T>(`rpc/${name}`, order, keyOf, rpcInit({}));
  }

  async function closesFor(ticker: string) {
    const from = new Date(`${snapshotDate}T00:00:00Z`);
    from.setUTCDate(from.getUTCDate() - 14);
    const query = new URLSearchParams({
      select: "trading_date,close",
      ticker: `eq.${ticker}`,
      validation_status: "eq.valid",
      normalization_version: "eq.1",
      trading_date: `gte.${from.toISOString().slice(0, 10)}`,
      order: "trading_date.asc",
    });
    const response = await rest(`normalized_price_bars?${query.toString()}`);
    const rows = (await response.json()) as Array<{ trading_date?: string; close?: number }>;
    if (!Array.isArray(rows)) throw new Error("normalized_price_bars did not return a list of rows.");
    return rows.flatMap((row) =>
      row.trading_date && row.close != null && row.close > 0 ? [{ date: row.trading_date, price: Number(row.close) }] : [],
    );
  }

  const portfolioIds = (
    await readRpc<{ id: string }>("portfolio_history_job_portfolios", "id.asc", (row) =>
      text(row?.id, "rpc/portfolio_history_job_portfolios"),
    )
  ).map((row) => row.id);
  if (portfolioIds.length === 0) {
    log("No portfolios are available for history publication.");
    return;
  }
  const known = new Set(
    (
      await readAll<{ portfolio_id: string; snapshot_date: string }>(
        "portfolio_history_days?select=portfolio_id,snapshot_date",
        "portfolio_id.asc,snapshot_date.asc",
        (row) => JSON.stringify([text(row?.portfolio_id, "portfolio_history_days"), text(row?.snapshot_date, "portfolio_history_days")]),
      )
    ).map((row) => row.portfolio_id),
  );
  const holdings = (
    await readRpc<{ portfolio_id: string; ticker: string; shares: number | string | null }>(
      "portfolio_history_job_holdings",
      "portfolio_id.asc,ticker.asc",
      (row) =>
        JSON.stringify([
          text(row?.portfolio_id, "rpc/portfolio_history_job_holdings"),
          text(row?.ticker, "rpc/portfolio_history_job_holdings"),
        ]),
    )
  ).flatMap((row) => {
    const shares = Number(row.shares);
    return shares > 0 ? [{ portfolioId: row.portfolio_id, ticker: row.ticker.toUpperCase(), shares }] : [];
  });
  const tickers = [...new Set(holdings.map((row) => row.ticker))];
  const prices = new Map<string, JobPrice[]>();
  for (const ticker of tickers) {
    prices.set(ticker, await closesFor(ticker));
  }
  const planned = planPortfolioHistorySnapshot({
    snapshotDate,
    portfolioIds,
    holdings,
    knownPortfolioIds: known,
    prices,
  });
  for (const skip of planned.skipped) {
    log(`${skip.portfolioId}: skipped because a close was unavailable.`);
  }
  if (planned.days.length === 0 && planned.rows.length === 0) {
    log("No complete portfolio snapshot was available.");
    return;
  }
  const payload = rpcInit({
    p_days: planned.days,
    p_holdings: planned.rows.map((row) => ({
      portfolio_id: row.portfolioId,
      snapshot_date: row.snapshotDate,
      ticker: row.ticker,
      shares: row.shares,
      close_price: row.closePrice,
      price_date: row.priceDate,
      market_value: row.marketValue,
      allocation_percent: row.allocationPercent,
      currency: row.currency,
    })),
  });
  let response: Response;
  for (let attempt = 1; ; attempt += 1) {
    try {
      response = await rest("rpc/publish_portfolio_history_snapshot", payload);
      break;
    } catch (error) {
      if (!(error instanceof RestError) || error.code === null || !RETRYABLE_PUBLISH_CODES.has(error.code)) throw error;
      if (attempt >= PUBLISH_ATTEMPTS) throw error;
      log(`rpc/publish_portfolio_history_snapshot hit ${error.code}; retrying.`);
      await sleep(attempt * 1000);
    }
  }
  const result = (await response.json()) as { days_inserted?: unknown; holdings_inserted?: unknown } | null;
  if (typeof result?.days_inserted !== "number" || typeof result.holdings_inserted !== "number") {
    throw new Error("rpc/publish_portfolio_history_snapshot returned an invalid result.");
  }
  log(
    `Stored ${result.holdings_inserted} holding rows across ${result.days_inserted} portfolios for ${snapshotDate}. Existing rows were left unchanged.`,
  );
  return { daysInserted: result.days_inserted, holdingsInserted: result.holdings_inserted };
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  publishPortfolioHistory({
    url: process.env.SUPABASE_URL ?? "",
    key: process.env.SUPABASE_SERVICE_ROLE_KEY ?? "",
    snapshotDate: new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date()),
  }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Portfolio history failed.");
    process.exit(1);
  });
}
