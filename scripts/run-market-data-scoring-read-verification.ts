/**
 * Read-only production verification for market_data_scoring_read.
 * Password is read from stdin and is never printed, logged, or written.
 * This runner is not authorized to execute until a later owner step.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { checkServerIdentity, type TLSSocket } from "node:tls";
import { Pool, type PoolClient } from "pg";
import { barHistorySinceDate } from "../src/lib/scoring-inputs";
import {
  C1_SQL_TIMEOUT_MS,
  endPoolBounded,
  readStdinPassword,
  redactC1Text,
  withTimeout,
} from "../src/lib/c1-readonly-runtime";

const EXPECTED_HOST = "aws-1-us-east-2.pooler.supabase.com";
const EXPECTED_PORT = 5432;
const EXPECTED_DATABASE = "postgres";
const EXPECTED_USER = "market_data_scoring_read.egmjrygfanjnsfldzmsy";
const EXPECTED_ROLE = "market_data_scoring_read";
const CA_FILE = "C:\\Users\\Admin\\supabase-cert\\prod-ca-2021.crt";
const TIMEOUT_MS = C1_SQL_TIMEOUT_MS;
const REPORT_DIR = path.join(".cache", "m5-market-data-scoring-read");
const REPORT_PATH = path.join(REPORT_DIR, "market-data-scoring-read-verification.json");
const SAMPLE_TICKERS = ["CAT", "ORCL", "ACN"] as const;

const LATEST_PRICE_SELECT =
  "select ticker, trading_date, close, currency, exchange, validation_status, retrieved_at from public.latest_prices where ticker = $1 and validation_status = 'valid'";
const BARS_SELECT =
  "select trading_date, high, low, close from public.normalized_price_bars where ticker = $1 and validation_status = 'valid' and normalization_version = '1' and trading_date >= $2 order by trading_date asc";
const ACTIONS_SELECT =
  "select action_date, factor from public.corporate_actions where ticker = $1";
const DECISIONS_SELECT =
  "select published_date, action from public.normalization_decisions where ticker = $1 and normalization_version = '1'";

function fail(reason: string): never {
  throw new Error(reason);
}

function inspectTls(client: { connection?: { stream?: unknown } }) {
  const stream = client.connection?.stream as TLSSocket | undefined;
  if (!stream || stream.encrypted !== true) fail("TLS session is not active");
  if (stream.authorized !== true || stream.authorizationError) fail("TLS certificate validation failed");
  const peer = stream.getPeerCertificate();
  if (!peer || !peer.raw || peer.raw.length === 0) fail("TLS peer certificate is unavailable");
  const protocol = stream.getProtocol();
  if (protocol !== "TLSv1.2" && protocol !== "TLSv1.3") fail("TLS protocol is not active");
  const hostnameError = checkServerIdentity(EXPECTED_HOST, peer);
  if (hostnameError) fail("TLS hostname verification failed");
  return {
    encrypted: true,
    authorized: true,
    protocol,
    peerCertificatePresent: true,
    rejectUnauthorized: true,
    hostnameVerification: true,
    caFile: CA_FILE,
    certificateContentsLogged: false,
  };
}

async function timedQuery<T extends Record<string, unknown>>(
  client: PoolClient,
  category: string,
  target: string,
  sql: string,
  params: unknown[] = [],
) {
  const started = Date.now();
  const result = await withTimeout(client.query<T>(sql, params), TIMEOUT_MS, category);
  const elapsedMs = Date.now() - started;
  return {
    rows: result.rows,
    sample: {
      category,
      target,
      returnedRecords: result.rows.length,
      elapsedMs,
      withinFiveSeconds: elapsedMs <= TIMEOUT_MS,
    },
  };
}

async function main() {
  if (process.argv.some((arg) => /password|postgres(?:ql)?:\/\//i.test(arg))) {
    fail("market-data verification does not accept credentials on the command line");
  }
  const password = await readStdinPassword();
  const ca = readFileSync(CA_FILE, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----") || !ca.includes("-----END CERTIFICATE-----")) {
    fail("TLS CA certificate is malformed");
  }

  const pool = new Pool({
    host: EXPECTED_HOST,
    port: EXPECTED_PORT,
    database: EXPECTED_DATABASE,
    user: EXPECTED_USER,
    password,
    ssl: {
      rejectUnauthorized: true,
      ca,
      checkServerIdentity,
    },
    max: 1,
    connectionTimeoutMillis: TIMEOUT_MS,
    statement_timeout: TIMEOUT_MS,
    query_timeout: TIMEOUT_MS,
  });

  let client: PoolClient | null = null;
  try {
    const pendingConnect = pool.connect();
    try {
      client = await withTimeout(pendingConnect, TIMEOUT_MS, "database connection");
    } catch (error) {
      void pendingConnect.then((lateClient) => lateClient.release()).catch(() => undefined);
      throw error;
    }
    const tls = inspectTls(client);
    await withTimeout(client.query("set session characteristics as transaction read only"), TIMEOUT_MS, "session read-only");

    const identity = await withTimeout(client.query<{
      current_user: string;
      session_user: string;
      database_name: string;
      transaction_read_only: string;
      default_transaction_read_only: string;
    }>(`
      select
        current_user,
        session_user,
        current_database() as database_name,
        current_setting('transaction_read_only') as transaction_read_only,
        current_setting('default_transaction_read_only') as default_transaction_read_only
    `), TIMEOUT_MS, "session identity");
    const session = identity.rows[0];
    if (!session) fail("identity query returned no row");
    if (session.current_user !== EXPECTED_ROLE || session.session_user !== EXPECTED_ROLE) {
      fail("session identity is not market_data_scoring_read");
    }
    if (session.database_name !== EXPECTED_DATABASE) fail("database is not postgres");
    if (session.transaction_read_only !== "on" || session.default_transaction_read_only !== "on") {
      fail("session is not read-only");
    }

    const role = await client.query<{
      rolcanlogin: boolean;
      rolinherit: boolean;
      rolsuper: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      rolbypassrls: boolean;
      rolreplication: boolean;
    }>(`
      select rolcanlogin, rolinherit, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolreplication
      from pg_catalog.pg_roles
      where rolname = current_user
    `);
    const roleRow = role.rows[0];
    if (!roleRow?.rolcanlogin) fail("market_data_scoring_read LOGIN is not enabled");
    if (roleRow.rolinherit || roleRow.rolsuper || roleRow.rolcreatedb || roleRow.rolcreaterole || roleRow.rolbypassrls || roleRow.rolreplication) {
      fail("market_data_scoring_read attributes are not the approved least-privilege set");
    }

    const privileges = await client.query<Record<string, boolean>>(`
      select
        has_table_privilege(current_user, 'public.latest_prices', 'SELECT') as latest_prices_select,
        has_table_privilege(current_user, 'public.normalized_price_bars', 'SELECT') as normalized_price_bars_select,
        has_table_privilege(current_user, 'public.corporate_actions', 'SELECT') as corporate_actions_select,
        has_table_privilege(current_user, 'public.normalization_decisions', 'SELECT') as normalization_decisions_select,
        has_table_privilege(current_user, 'public.latest_prices', 'INSERT') as latest_prices_insert,
        has_table_privilege(current_user, 'public.normalized_price_bars', 'UPDATE') as normalized_price_bars_update,
        has_table_privilege(current_user, 'public.corporate_actions', 'DELETE') as corporate_actions_delete,
        has_table_privilege(current_user, 'public.raw_price_bars', 'SELECT') as raw_price_bars_select,
        has_table_privilege(current_user, 'public.sec_statement_facts', 'SELECT') as sec_statement_facts_select,
        has_table_privilege(current_user, 'public.sec_companyfacts_raw', 'SELECT') as sec_companyfacts_raw_select
    `);
    const privilegeRow = privileges.rows[0];
    if (
      !privilegeRow?.latest_prices_select
      || !privilegeRow.normalized_price_bars_select
      || !privilegeRow.corporate_actions_select
      || !privilegeRow.normalization_decisions_select
    ) {
      fail("market_data_scoring_read is missing required SELECT privileges");
    }
    if (
      privilegeRow.latest_prices_insert
      || privilegeRow.normalized_price_bars_update
      || privilegeRow.corporate_actions_delete
      || privilegeRow.raw_price_bars_select
      || privilegeRow.sec_statement_facts_select
      || privilegeRow.sec_companyfacts_raw_select
    ) {
      fail("market_data_scoring_read privileges are broader than the approved SELECT boundary");
    }

    const since = barHistorySinceDate();
    const samples = [];
    for (const ticker of SAMPLE_TICKERS) {
      samples.push((await timedQuery(client, "latest-price", ticker, LATEST_PRICE_SELECT, [ticker])).sample);
      samples.push((await timedQuery(client, "normalized-bars", ticker, BARS_SELECT, [ticker, since])).sample);
      samples.push((await timedQuery(client, "corporate-actions", ticker, ACTIONS_SELECT, [ticker])).sample);
      samples.push((await timedQuery(client, "normalization-decisions", ticker, DECISIONS_SELECT, [ticker])).sample);
    }
    if (samples.some((sample) => !sample.withinFiveSeconds)) {
      fail("a representative market-data query exceeded five seconds");
    }

    const report = {
      result: "MARKET DATA READ ROLE VERIFY PASS",
      session,
      role: roleRow,
      privileges: privilegeRow,
      tls,
      samples,
      prohibitedActions: {
        writes: false,
        publication: false,
        secretChanges: false,
      },
    };
    mkdirSync(path.join(process.cwd(), REPORT_DIR), { recursive: true });
    writeFileSync(path.join(process.cwd(), REPORT_PATH), `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify({ result: report.result, reportPath: REPORT_PATH }, null, 2));
  } catch (error) {
    const message = redactC1Text(error instanceof Error ? error.message : String(error));
    fail(message);
  } finally {
    try { client?.release(); } catch { /* already released */ }
    await endPoolBounded(pool);
  }
}

void main();
