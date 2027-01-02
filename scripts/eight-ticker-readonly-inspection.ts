/**
 * Protected GitHub Actions read-only inspection of eight latest_prices rows.
 * Never prints secret values, connection URLs, or certificate contents.
 */
import { checkServerIdentity, type TLSSocket } from "node:tls";
import { Pool, type PoolClient } from "pg";
import { marketDataDatabasePoolConfig } from "../src/lib/market-data-query-client";
import {
  RESTRICTED_DATABASE_IDENTITY_SQL,
  RESTRICTED_DATABASE_READ_ONLY_SQL,
} from "../src/lib/restricted-database-identity";
import {
  RESTRICTED_ADAPTER_SMOKE_HOST,
  RESTRICTED_ADAPTER_SMOKE_REF,
  assertApprovedCaFingerprint,
  assertApprovedSmokeDatabaseUrl,
  sanitizeSmokeError,
} from "../src/lib/restricted-adapter-smoke";

const TICKERS = ["AAPL", "CAT", "DELL", "KO", "MSFT", "ORCL", "REGN", "XOM"] as const;
const REQUIRED_COLUMNS = [
  "ticker",
  "trading_date",
  "close",
  "currency",
  "exchange",
  "retrieved_at",
  "validation_status",
] as const;

type IdentityRow = {
  current_user?: string;
  current_database?: string;
  transaction_read_only?: string;
};

type ColumnRow = {
  column_name?: string;
};

type QuoteRow = {
  ticker?: string;
  trading_date?: string | Date;
  close?: string | number;
  currency?: string | null;
  exchange?: string | null;
  retrieved_at?: string | Date | null;
  validation_status?: string;
};

function inspectTls(client: PoolClient) {
  const stream = (client as unknown as { connection?: { stream?: TLSSocket } }).connection?.stream;
  if (!stream || stream.encrypted !== true) throw new Error("TLS session is not active");
  if (stream.authorized !== true || stream.authorizationError) {
    throw new Error("TLS certificate validation failed");
  }
  const peer = stream.getPeerCertificate();
  if (!peer || !peer.raw || peer.raw.length === 0) throw new Error("TLS peer certificate is unavailable");
  const protocol = stream.getProtocol();
  if (protocol !== "TLSv1.2" && protocol !== "TLSv1.3") throw new Error("TLS protocol is not active");
  const hostnameError = checkServerIdentity(RESTRICTED_ADAPTER_SMOKE_HOST, peer);
  if (hostnameError) throw new Error("TLS hostname verification failed");
}

function assertInspectionEnvironment(env: NodeJS.ProcessEnv = process.env) {
  if (env.GITHUB_ACTIONS === "true") {
    if (env.GITHUB_EVENT_NAME !== "workflow_dispatch") {
      throw new Error("eight-ticker inspection requires workflow_dispatch");
    }
    if (env.GITHUB_REF !== RESTRICTED_ADAPTER_SMOKE_REF) {
      throw new Error("eight-ticker inspection may run only on the release branch");
    }
  } else {
    throw new Error("eight-ticker inspection may run only in GitHub Actions");
  }
  if (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_URL) {
    throw new Error("service-role credentials are forbidden for the eight-ticker inspection");
  }
  if (env.ASSETSCORE_EVIDENCE_DATABASE_URL || env.ASSETSCORE_EVIDENCE_DATABASE_SSL_CA) {
    throw new Error("canonical database credentials are forbidden for the eight-ticker inspection");
  }
  if ((env.ASSETSCORE_MARKET_DATA_ADAPTER || "").trim()) {
    throw new Error("market adapter must remain unset during the eight-ticker inspection");
  }
  if (!env.ASSETSCORE_MARKET_DATA_DATABASE_URL || !String(env.ASSETSCORE_MARKET_DATA_DATABASE_URL).trim()) {
    throw new Error("market database URL is missing");
  }
  if (!env.ASSETSCORE_MARKET_DATA_DATABASE_SSL_CA || !String(env.ASSETSCORE_MARKET_DATA_DATABASE_SSL_CA).trim()) {
    throw new Error("market CA secret is missing");
  }
}

function isoDate(value: string | Date | null | undefined) {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function isoTimestamp(value: string | Date | null | undefined) {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : String(value);
}

async function main() {
  if (process.argv.some((arg) => /postgres(?:ql)?:\/\//i.test(arg))) {
    throw new Error("credentials are not accepted on the command line");
  }
  assertInspectionEnvironment(process.env);

  const marketUrl = process.env.ASSETSCORE_MARKET_DATA_DATABASE_URL;
  const marketCa = process.env.ASSETSCORE_MARKET_DATA_DATABASE_SSL_CA;

  assertApprovedCaFingerprint(marketCa, "market");
  console.log("market CA fingerprint PASS");
  assertApprovedSmokeDatabaseUrl(marketUrl, "market");

  const pool = new Pool({
    ...marketDataDatabasePoolConfig(marketUrl!, {
      NODE_ENV: "production",
      ASSETSCORE_MARKET_DATA_DATABASE_URL: marketUrl,
      ASSETSCORE_MARKET_DATA_DATABASE_SSL_CA: marketCa,
    }),
    max: 1,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 5_000,
    query_timeout: 5_000,
  });

  let client: PoolClient | undefined;
  try {
    client = await pool.connect();
    inspectTls(client);
    console.log("market TLS PASS");
    console.log("market hostname PASS");

    await client.query(RESTRICTED_DATABASE_READ_ONLY_SQL);
    const identity = await client.query(RESTRICTED_DATABASE_IDENTITY_SQL);
    const row = identity.rows[0] as IdentityRow | undefined;
    const currentUser = row?.current_user ?? "";
    const currentDatabase = row?.current_database ?? "";
    const transactionReadOnly = String(row?.transaction_read_only ?? "").toLowerCase();

    console.log(`current_user=${currentUser}`);
    console.log(`current_database=${currentDatabase}`);
    console.log(`transaction_read_only=${transactionReadOnly}`);

    if (currentUser !== "market_data_scoring_read") {
      throw new Error("market current_user mismatch");
    }
    if (currentDatabase !== "postgres") {
      throw new Error("market database mismatch");
    }
    if (transactionReadOnly !== "on") {
      throw new Error("market session is not read-only");
    }
    console.log("market identity PASS");

    await client.query("select 1 as ok from public.latest_prices limit 1");
    console.log("latest_prices SELECT PASS");

    const columns = await client.query(
      `select column_name
         from information_schema.columns
        where table_schema = 'public'
          and table_name = 'latest_prices'
        order by ordinal_position`,
    );
    const columnNames = (columns.rows as ColumnRow[]).map((item) => String(item.column_name ?? ""));
    console.log(`latest_prices columns=${columnNames.join(",")}`);
    for (const required of REQUIRED_COLUMNS) {
      if (!columnNames.includes(required)) {
        throw new Error(`latest_prices is missing required column ${required}`);
      }
    }

    const quotes = await client.query(
      `select ticker, trading_date, close, currency, exchange, retrieved_at, validation_status
         from public.latest_prices
        where ticker = any($1::text[])
        order by ticker`,
      [TICKERS],
    );
    const rows = quotes.rows as QuoteRow[];
    console.log(`quote_row_count=${rows.length}`);
    for (const quote of rows) {
      console.log(
        JSON.stringify({
          ticker: quote.ticker ?? null,
          close: quote.close == null ? null : Number(quote.close),
          trading_date: isoDate(quote.trading_date),
          retrieved_at: isoTimestamp(quote.retrieved_at),
          validation_status: quote.validation_status ?? null,
          currency: quote.currency ?? null,
          exchange: quote.exchange ?? null,
        }),
      );
    }
    const found = new Set(rows.map((quote) => String(quote.ticker ?? "")));
    for (const ticker of TICKERS) {
      if (!found.has(ticker)) console.log(`missing_ticker=${ticker}`);
    }
    console.log("eight-ticker read-only inspection PASS");
  } finally {
    client?.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(sanitizeSmokeError(error));
  process.exit(1);
});
