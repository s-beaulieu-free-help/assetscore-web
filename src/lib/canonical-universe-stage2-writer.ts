import { readFileSync } from "node:fs";
import { checkServerIdentity, type ConnectionOptions as TlsConnectionOptions } from "node:tls";
import { Client, type ClientConfig } from "pg";
import {
  EVIDENCE_INGEST_DATABASE_SSL_CA_ENV,
  EVIDENCE_INGEST_DATABASE_URL_ENV,
  FULL_UNIVERSE_OPT_IN_ENV,
  FULL_UNIVERSE_OPT_IN_VALUE,
  redactEvidenceIngestText,
  THREE_CIK_CANARY_OPT_IN_ENV,
  THREE_CIK_CANARY_OPT_IN_VALUE,
  type CanaryQueryClient,
} from "./canonical-evidence-ingest-writer";
import {
  STAGE1_RECOVERY_OPT_IN_ENV,
  STAGE1_RECOVERY_OPT_IN_VALUE,
} from "./canonical-universe-recovery-writer";
import { STAGE2_TICKER_COUNT, stage2TickerAllowlist } from "./canonical-universe-stage2-approved";
import { COMPANYFACTS_PARSER_VERSION } from "./canonical-versions";
import type { Stage2DerivedWriter } from "./canonical-universe-stage2";

export const STAGE2_OPT_IN_ENV = "ASSETSCORE_EVIDENCE_INGEST_STAGE2_DERIVATION";
export const STAGE2_OPT_IN_VALUE = "phase12-stage2-derivation-515";
export const STAGE2_EXECUTE_FLAG = "--execute-stage2-derivation";

// Derived-metric and snapshot writes are small JSON payloads, unlike Stage 1 Companyfacts inserts.
// 30s is twice the original 15s writer timeout and remains conservative for sequential single-row function calls.
export const STAGE2_STATEMENT_TIMEOUT_MS = 30_000;
// Client wait is longer than the server timeout so a server cancel can be observed instead of racing it.
export const STAGE2_QUERY_TIMEOUT_MS = 45_000;

const INGEST_ROLE = "sec_ticker_ingest";
const PROD_DIRECT_HOST = "db.egmjrygfanjnsfldzmsy.supabase.co";
const PROD_POOLER_HOST = "aws-1-us-east-2.pooler.supabase.com";
const PROD_DIRECT_USER = "sec_ticker_ingest";
const PROD_POOLER_USER = "sec_ticker_ingest.egmjrygfanjnsfldzmsy";
const SSL_QUERY_KEYS = new Set([
  "ssl",
  "sslmode",
  "sslcert",
  "sslkey",
  "sslrootcert",
  "sslcrl",
  "sslcompression",
  "sslnegotiation",
  "uselibpqcompat",
]);
const INSECURE_SSLMODES = new Set(["disable", "allow", "prefer", "no-verify"]);

function stripSslQueryParams(url: string) {
  const parsed = new URL(url);
  for (const key of [...parsed.searchParams.keys()]) {
    if (SSL_QUERY_KEYS.has(key.toLowerCase())) parsed.searchParams.delete(key);
  }
  return parsed.toString();
}

function loadCa(caPath: string | undefined) {
  if (!caPath || !caPath.trim()) return null;
  const pem = readFileSync(caPath, "utf8").trim();
  if (!pem.includes("-----BEGIN CERTIFICATE-----")) {
    throw new Error("evidence ingest TLS CA certificate is malformed");
  }
  return pem;
}

function tlsOptions(caPem: string | null): TlsConnectionOptions {
  return {
    rejectUnauthorized: true,
    ...(caPem ? { ca: caPem } : {}),
    checkServerIdentity,
  };
}

function isTimeoutOrConnectionFailure(reason: string) {
  return /timeout|ECONN|connection terminated|connection reset|server closed the connection|Query read timeout|canceling statement due to statement timeout/i.test(reason);
}

export function assertStage2EvidenceIngestUrl(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (env[STAGE2_OPT_IN_ENV] !== STAGE2_OPT_IN_VALUE) {
    throw new Error("stage 2 derivation opt-in is required");
  }
  if (env[THREE_CIK_CANARY_OPT_IN_ENV] === THREE_CIK_CANARY_OPT_IN_VALUE) {
    throw new Error("three-CIK canary opt-in cannot authorize stage 2 derivation");
  }
  if (env[FULL_UNIVERSE_OPT_IN_ENV] === FULL_UNIVERSE_OPT_IN_VALUE) {
    throw new Error("full-universe opt-in cannot authorize stage 2 derivation");
  }
  if (env[STAGE1_RECOVERY_OPT_IN_ENV] === STAGE1_RECOVERY_OPT_IN_VALUE) {
    throw new Error("stage 1 recovery opt-in cannot authorize stage 2 derivation");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("evidence ingest database URL is invalid");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("evidence ingest requires a Postgres login URL");
  }
  const sslmode = (parsed.searchParams.get("sslmode") || "").toLowerCase();
  if (sslmode && INSECURE_SSLMODES.has(sslmode)) {
    throw new Error("evidence ingest rejects insecure TLS modes");
  }
  const ssl = (parsed.searchParams.get("ssl") || "").toLowerCase();
  if (ssl === "0" || ssl === "false" || ssl === "no-verify") {
    throw new Error("evidence ingest rejects insecure TLS modes");
  }
  const user = decodeURIComponent(parsed.username || "");
  const host = parsed.hostname.toLowerCase();
  const database = parsed.pathname.replace(/^\//, "");
  const direct = host === PROD_DIRECT_HOST && user === PROD_DIRECT_USER;
  const pooler = host === PROD_POOLER_HOST && user === PROD_POOLER_USER;
  if (database !== "postgres" || (!direct && !pooler)) {
    throw new Error("stage 2 derivation requires the production sec_ticker_ingest target");
  }
}

export function stage2EvidenceIngestClientConfig(
  databaseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): ClientConfig {
  assertStage2EvidenceIngestUrl(databaseUrl, env);
  const caPath = env[EVIDENCE_INGEST_DATABASE_SSL_CA_ENV];
  if (!caPath || !caPath.trim()) {
    throw new Error("evidence ingest TLS CA certificate is unavailable");
  }
  if (STAGE2_QUERY_TIMEOUT_MS <= STAGE2_STATEMENT_TIMEOUT_MS) {
    throw new Error("stage 2 client timeout must be longer than the statement timeout");
  }
  return {
    connectionString: stripSslQueryParams(databaseUrl),
    connectionTimeoutMillis: 5_000,
    statement_timeout: STAGE2_STATEMENT_TIMEOUT_MS,
    query_timeout: STAGE2_QUERY_TIMEOUT_MS,
    ssl: tlsOptions(loadCa(caPath)),
  };
}

export function createStage2DerivedWriterFromClient(
  client: CanaryQueryClient,
  allowedTickers: ReadonlyArray<{ ticker: string; issuerCik: string }> = stage2TickerAllowlist(),
): Stage2DerivedWriter & { close(): Promise<void> } {
  if (allowedTickers.length !== STAGE2_TICKER_COUNT) {
    throw new Error("stage 2 derivation allowlist must contain exactly 515 tickers");
  }
  const allowed = new Map(allowedTickers.map((row) => [row.ticker, row.issuerCik]));
  if (allowed.size !== STAGE2_TICKER_COUNT) {
    throw new Error("stage 2 derivation allowlist contains duplicate tickers");
  }
  if (allowed.has("CAT") || allowed.has("ORCL") || allowed.has("ACN")) {
    throw new Error("stage 2 derivation allowlist cannot include CAT, ORCL, or ACN");
  }

  const requireIdentity = (ticker: unknown, issuerCik: unknown) => {
    if (typeof ticker !== "string" || typeof issuerCik !== "string") {
      throw new Error("derived identity is missing");
    }
    if (allowed.get(ticker) !== issuerCik) {
      throw new Error("derived ticker CIK is outside the authorized Stage 2 allowlist");
    }
  };

  let connected = false;
  let closed = false;
  let chain = Promise.resolve();
  const runExclusive = <T>(work: () => Promise<T>) => {
    const run = chain.then(work, work);
    chain = run.then(() => undefined, () => undefined);
    return run;
  };
  const ensureSession = async () => {
    if (closed) throw new Error("restricted evidence writer is unavailable");
    if (!connected) {
      await client.connect();
      connected = true;
    }
    const identity = await client.query<{ current_user: string; session_user: string }>(
      "select current_user, session_user",
    );
    const current = identity.rows[0];
    if (current?.current_user !== INGEST_ROLE || current.session_user !== INGEST_ROLE) {
      throw new Error("evidence ingest session is not sec_ticker_ingest");
    }
  };

  return {
    async insertDerivedMetrics(metrics) {
      if (!metrics.length) throw new Error("accepted derived metrics are required");
      requireIdentity(metrics[0]?.ticker, metrics[0]?.issuer_cik);
      for (const metric of metrics) requireIdentity(metric.ticker, metric.issuer_cik);
      return runExclusive(async () => {
        let writeStarted = false;
        try {
          await ensureSession();
          writeStarted = true;
          const result = await client.query<{ status: string | null }>(
            "select public.insert_sec_canonical_derived_metrics($1::jsonb) as status",
            [JSON.stringify(metrics)],
          );
          const status = result.rows[0]?.status;
          if (!status) throw new Error("restricted derived-metric writer returned no status");
          return status;
        } catch (error) {
          const message = redactEvidenceIngestText(error instanceof Error ? error.message : "derived writer failed");
          if (writeStarted && isTimeoutOrConnectionFailure(message)) {
            throw new Error(`ambiguous evidence write; hash reconciliation is required: ${message}`);
          }
          throw new Error(message);
        }
      });
    },
    async insertSnapshot(snapshot) {
      requireIdentity(snapshot.ticker, snapshot.issuer_cik);
      if (snapshot.required_metrics_reconciled === true && snapshot.parser_version !== COMPANYFACTS_PARSER_VERSION) {
        throw new Error("incomplete or inconsistent snapshot cannot be marked valid");
      }
      return runExclusive(async () => {
        let writeStarted = false;
        try {
          await ensureSession();
          writeStarted = true;
          const result = await client.query<{ status: string | null }>(
            "select public.insert_sec_canonical_snapshot_integrity($1::jsonb) as status",
            [JSON.stringify(snapshot)],
          );
          const status = result.rows[0]?.status;
          if (!status) throw new Error("restricted snapshot writer returned no status");
          return status;
        } catch (error) {
          const message = redactEvidenceIngestText(error instanceof Error ? error.message : "snapshot writer failed");
          if (writeStarted && isTimeoutOrConnectionFailure(message)) {
            throw new Error(`ambiguous evidence write; hash reconciliation is required: ${message}`);
          }
          throw new Error(message);
        }
      });
    },
    async close() {
      closed = true;
      connected = false;
      await client.end();
    },
  };
}

export function createStage2DerivedWriterFromEnvironment(
  allowedTickers: ReadonlyArray<{ ticker: string; issuerCik: string }> = stage2TickerAllowlist(),
  env: NodeJS.ProcessEnv = process.env,
): (Stage2DerivedWriter & { close(): Promise<void> }) | null {
  const databaseUrl = env[EVIDENCE_INGEST_DATABASE_URL_ENV];
  if (!databaseUrl || !databaseUrl.trim()) return null;
  const client = new Client(stage2EvidenceIngestClientConfig(databaseUrl, env));
  return createStage2DerivedWriterFromClient(client, allowedTickers);
}
