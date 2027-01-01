import { readFileSync } from "node:fs";
import { checkServerIdentity, type ConnectionOptions as TlsConnectionOptions } from "node:tls";
import { Client, Pool, type ClientConfig, type PoolConfig } from "pg";
import { parseCompanyfactsPayload } from "./canonical-evidence-store";
import { normalizeCik } from "./security-identity";

export const EVIDENCE_INGEST_DATABASE_URL_ENV = "ASSETSCORE_EVIDENCE_INGEST_DATABASE_URL";
export const EVIDENCE_INGEST_DATABASE_SSL_CA_ENV = "ASSETSCORE_EVIDENCE_INGEST_DATABASE_SSL_CA";

const INGEST_ROLE = "sec_ticker_ingest";
const PROD_REF = "egmjrygfanjnsfldzmsy";
export const THREE_CIK_CANARY_OPT_IN_ENV = "ASSETSCORE_EVIDENCE_INGEST_THREE_CIK_CANARY";
export const THREE_CIK_CANARY_OPT_IN_VALUE = "phase12-three-cik";
export const THREE_CIK_CANARY_ALLOWLIST = ["0000018230", "0001341439", "0001467373"] as const;
const THREE_CIK_CANARY_ALLOWLIST_SET = new Set<string>(THREE_CIK_CANARY_ALLOWLIST);
export const FULL_UNIVERSE_OPT_IN_ENV = "ASSETSCORE_EVIDENCE_INGEST_FULL_UNIVERSE";
export const FULL_UNIVERSE_OPT_IN_VALUE = "phase12-full-universe-512";
export const FULL_UNIVERSE_EXECUTE_FLAG = "--execute-full-universe";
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

export type EvidenceWriter = {
  insertCompanyfacts(raw: Record<string, unknown>, observations: Record<string, unknown>[]): Promise<string>;
  insertFiling(document: Record<string, unknown>, observations: Record<string, unknown>[]): Promise<string>;
};

export function redactEvidenceIngestText(message: string) {
  return message
    .replace(/postgres(?:ql)?:\/\/[^@\s]+@/gi, "postgresql://***@")
    .replace(/authorization:[^\s]+/gi, "authorization:[redacted]")
    .replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g, "[certificate redacted]");
}

function isLocalDatabaseHost(hostname: string) {
  return hostname === "127.0.0.1" || hostname === "localhost";
}

function stripSslQueryParams(url: string) {
  const parsed = new URL(url);
  for (const key of [...parsed.searchParams.keys()]) {
    if (SSL_QUERY_KEYS.has(key.toLowerCase())) parsed.searchParams.delete(key);
  }
  return parsed.toString();
}

export function assertSecureEvidenceIngestUrl(url: string) {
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
  if (user !== INGEST_ROLE && !user.startsWith(`${INGEST_ROLE}.`)) {
    throw new Error("evidence ingest requires the sec_ticker_ingest login");
  }
  if (url.includes(PROD_REF) || parsed.hostname.includes(PROD_REF)) {
    throw new Error("production evidence ingestion is blocked");
  }
  if (!isLocalDatabaseHost(parsed.hostname)) {
    throw new Error("evidence ingest is limited to a local database in this stage");
  }
}

function requireAllowlistedCik(value: unknown, label: string) {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error(`${label} is missing`);
  }
  const cik = normalizeCik(value);
  if (!cik) throw new Error(`${label} is malformed`);
  if (!THREE_CIK_CANARY_ALLOWLIST_SET.has(cik)) {
    throw new Error("canary evidence CIK is outside the authorized allowlist");
  }
  return cik;
}

function requireMatchingCik(actual: unknown, expected: string, label: string) {
  const cik = normalizeCik(typeof actual === "string" || typeof actual === "number" ? actual : null);
  if (!cik) throw new Error(`${label} is missing or malformed`);
  if (cik !== expected) throw new Error(`${label} does not match the issuer`);
  return cik;
}

function assertCanaryCompanyfactsPayload(
  raw: Record<string, unknown>,
  observations: Record<string, unknown>[],
) {
  const cik = requireAllowlistedCik(raw.issuer_cik, "Companyfacts issuer CIK");
  if (typeof raw.raw_payload !== "string" || !raw.raw_payload.trim()) {
    throw new Error("Companyfacts raw payload is missing");
  }
  const parsed = parseCompanyfactsPayload(raw.raw_payload, cik);
  if (parsed.status !== "ok" || !parsed.value) {
    throw new Error(parsed.reason ?? "Companyfacts payload is malformed");
  }
  requireMatchingCik(raw.source_identity ?? cik, cik, "Companyfacts source identity");
  if (!observations.length) throw new Error("Companyfacts observations are required");
  for (const row of observations) {
    requireMatchingCik(row.issuer_cik, cik, "Companyfacts observation CIK");
  }
}

function assertCanaryFilingPayload(
  document: Record<string, unknown>,
  observations: Record<string, unknown>[],
) {
  const cik = requireAllowlistedCik(document.issuer_cik, "filing issuer CIK");
  if (typeof document.raw_document !== "string" || !document.raw_document.trim()) {
    throw new Error("filing raw document is missing");
  }
  if (!observations.length) throw new Error("filing evidence observations are required");
  for (const row of observations) {
    requireMatchingCik(row.issuer_cik, cik, "filing observation CIK");
    requireMatchingCik(row.entity_identifier, cik, "filing entity CIK");
  }
}

export function assertThreeCikCanaryEvidenceIngestUrl(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (env[THREE_CIK_CANARY_OPT_IN_ENV] !== THREE_CIK_CANARY_OPT_IN_VALUE) {
    throw new Error("three-CIK canary opt-in is required");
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
    throw new Error("three-CIK canary requires the production sec_ticker_ingest target");
  }
}

export function threeCikCanaryEvidenceIngestPoolConfig(
  databaseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): PoolConfig {
  assertThreeCikCanaryEvidenceIngestUrl(databaseUrl, env);
  const caPath = env[EVIDENCE_INGEST_DATABASE_SSL_CA_ENV];
  if (!caPath || !caPath.trim()) {
    throw new Error("evidence ingest TLS CA certificate is unavailable");
  }
  return {
    connectionString: stripSslQueryParams(databaseUrl),
    max: 1,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    query_timeout: 15_000,
    ssl: tlsOptions(loadCa(caPath)),
  };
}

export function threeCikCanaryEvidenceIngestClientConfig(
  databaseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): ClientConfig {
  const pool = threeCikCanaryEvidenceIngestPoolConfig(databaseUrl, env);
  return {
    connectionString: pool.connectionString,
    connectionTimeoutMillis: pool.connectionTimeoutMillis,
    statement_timeout: pool.statement_timeout,
    query_timeout: pool.query_timeout,
    ssl: pool.ssl,
  };
}

export function isCanaryConnectionLimitError(reason: string) {
  return /too many connections for role/i.test(reason);
}

export function isCanaryAmbiguousWriteError(reason: string) {
  return /ambiguous evidence write|hash reconciliation is required/i.test(reason);
}

function isTimeoutOrConnectionFailure(reason: string) {
  return /timeout|ECONN|connection terminated|connection reset|server closed the connection|Query read timeout/i.test(reason);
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

export function evidenceIngestPoolConfig(
  databaseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): PoolConfig {
  assertSecureEvidenceIngestUrl(databaseUrl);
  const parsed = new URL(databaseUrl);
  const sanitized = stripSslQueryParams(databaseUrl);
  const base: PoolConfig = {
    connectionString: sanitized,
    max: 4,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    query_timeout: 15_000,
  };
  if (isLocalDatabaseHost(parsed.hostname)) return base;
  return {
    ...base,
    ssl: tlsOptions(loadCa(env[EVIDENCE_INGEST_DATABASE_SSL_CA_ENV])),
  };
}

async function callWriter(
  query: (sql: string, params: unknown[]) => Promise<Array<{ key: string | null }>>,
  sql: string,
  payload: unknown,
  observations: unknown,
) {
  const rows = await query(sql, [JSON.stringify(payload), JSON.stringify(observations)]);
  const key = rows[0]?.key;
  if (!key) throw new Error("restricted evidence writer returned no key");
  return key;
}

export function createEvidenceWriterFromQuery(
  query: (sql: string, params?: unknown[]) => Promise<Array<{ key: string | null }>>,
): EvidenceWriter {
  return {
    insertCompanyfacts(raw, observations) {
      return callWriter(
        query,
        "select public.insert_sec_companyfacts_evidence($1::jsonb, $2::jsonb) as key",
        raw,
        observations,
      );
    },
    insertFiling(document, observations) {
      return callWriter(
        query,
        "select public.insert_sec_filing_evidence($1::jsonb, $2::jsonb) as key",
        document,
        observations,
      );
    },
  };
}

export function bindThreeCikCanaryWriter(writer: EvidenceWriter): EvidenceWriter {
  return {
    insertCompanyfacts(raw, observations) {
      assertCanaryCompanyfactsPayload(raw, observations);
      return writer.insertCompanyfacts(raw, observations);
    },
    insertFiling(document, observations) {
      assertCanaryFilingPayload(document, observations);
      return writer.insertFiling(document, observations);
    },
  };
}

export function createEvidenceWriterFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): (EvidenceWriter & { close(): Promise<void> }) | null {
  const databaseUrl = env[EVIDENCE_INGEST_DATABASE_URL_ENV];
  if (!databaseUrl || !databaseUrl.trim()) return null;
  const pool = new Pool(evidenceIngestPoolConfig(databaseUrl, env));
  const writer = createEvidenceWriterFromQuery(async (sql, params = []) => {
    try {
      const identity = await pool.query<{ current_user: string; session_user: string }>(
        "select current_user, session_user",
      );
      const current = identity.rows[0];
      if (current?.current_user !== INGEST_ROLE || current.session_user !== INGEST_ROLE) {
        throw new Error("evidence ingest session is not sec_ticker_ingest");
      }
      const result = await pool.query<{ key: string | null }>(sql, params);
      return result.rows;
    } catch (error) {
      const message = error instanceof Error ? error.message : "evidence writer failed";
      throw new Error(redactEvidenceIngestText(message));
    }
  });
  return {
    ...writer,
    async close() {
      await pool.end();
    },
  };
}

export type CanaryQueryClient = {
  connect(): Promise<unknown>;
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
  end(): Promise<void>;
};

export function createThreeCikCanaryEvidenceWriterFromClient(
  client: CanaryQueryClient,
): EvidenceWriter & { close(): Promise<void> } {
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
      try {
        await client.connect();
        connected = true;
      } catch (error) {
        await client.end().catch(() => undefined);
        throw error;
      }
    }
    const identity = await client.query<{ current_user: string; session_user: string }>(
      "select current_user, session_user",
    );
    const current = identity.rows[0];
    if (current?.current_user !== INGEST_ROLE || current.session_user !== INGEST_ROLE) {
      throw new Error("evidence ingest session is not sec_ticker_ingest");
    }
  };

  const writer = bindThreeCikCanaryWriter(createEvidenceWriterFromQuery(async (sql, params = []) => {
    return runExclusive(async () => {
      let writeStarted = false;
      try {
        await ensureSession();
        writeStarted = true;
        const result = await client.query<{ key: string | null }>(sql, params);
        return result.rows;
      } catch (error) {
        const message = redactEvidenceIngestText(error instanceof Error ? error.message : "evidence writer failed");
        if (isCanaryConnectionLimitError(message)) {
          throw new Error(message);
        }
        if (writeStarted && isTimeoutOrConnectionFailure(message)) {
          throw new Error(`ambiguous evidence write; hash reconciliation is required: ${message}`);
        }
        throw new Error(message);
      }
    });
  }));

  return {
    ...writer,
    async close() {
      closed = true;
      connected = false;
      await client.end();
    },
  };
}

export function createThreeCikCanaryEvidenceWriterFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): (EvidenceWriter & { close(): Promise<void> }) | null {
  const databaseUrl = env[EVIDENCE_INGEST_DATABASE_URL_ENV];
  if (!databaseUrl || !databaseUrl.trim()) return null;
  const client = new Client(threeCikCanaryEvidenceIngestClientConfig(databaseUrl, env));
  return createThreeCikCanaryEvidenceWriterFromClient(client);
}

function requireFullUniverseCik(value: unknown, allowlist: Set<string>, label: string) {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error(`${label} is missing`);
  }
  const cik = normalizeCik(value);
  if (!cik) throw new Error(`${label} is malformed`);
  if (THREE_CIK_CANARY_ALLOWLIST_SET.has(cik)) {
    throw new Error("preserved CAT/ORCL/ACN evidence cannot be rewritten");
  }
  if (!allowlist.has(cik)) {
    throw new Error("full-universe evidence CIK is outside the authorized allowlist");
  }
  return cik;
}

function assertFullUniverseCompanyfactsPayload(
  raw: Record<string, unknown>,
  observations: Record<string, unknown>[],
  allowlist: Set<string>,
) {
  const cik = requireFullUniverseCik(raw.issuer_cik, allowlist, "Companyfacts issuer CIK");
  if (typeof raw.raw_payload !== "string" || !raw.raw_payload.trim()) {
    throw new Error("Companyfacts raw payload is missing");
  }
  const parsed = parseCompanyfactsPayload(raw.raw_payload, cik);
  if (parsed.status !== "ok" || !parsed.value) {
    throw new Error(parsed.reason ?? "Companyfacts payload is malformed");
  }
  requireMatchingCik(raw.source_identity ?? cik, cik, "Companyfacts source identity");
  if (!observations.length) throw new Error("Companyfacts observations are required");
  const seen = new Set<string>();
  for (const row of observations) {
    requireMatchingCik(row.issuer_cik, cik, "Companyfacts observation CIK");
    const identity = [
      row.taxonomy,
      row.concept,
      row.unit,
      row.period_start ?? "",
      row.period_end,
      row.accession ?? "",
      JSON.stringify(row.dimensions ?? []),
    ].join("|");
    if (seen.has(identity)) throw new Error("duplicate Companyfacts observation identity");
    seen.add(identity);
  }
}

export function assertFullUniverseEvidenceIngestUrl(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (env[FULL_UNIVERSE_OPT_IN_ENV] !== FULL_UNIVERSE_OPT_IN_VALUE) {
    throw new Error("full-universe opt-in is required");
  }
  if (env[THREE_CIK_CANARY_OPT_IN_ENV] === THREE_CIK_CANARY_OPT_IN_VALUE) {
    throw new Error("three-CIK canary opt-in cannot authorize full-universe ingestion");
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
    throw new Error("full-universe ingestion requires the production sec_ticker_ingest target");
  }
}

export function fullUniverseEvidenceIngestPoolConfig(
  databaseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): PoolConfig {
  assertFullUniverseEvidenceIngestUrl(databaseUrl, env);
  const caPath = env[EVIDENCE_INGEST_DATABASE_SSL_CA_ENV];
  if (!caPath || !caPath.trim()) {
    throw new Error("evidence ingest TLS CA certificate is unavailable");
  }
  return {
    connectionString: stripSslQueryParams(databaseUrl),
    max: 1,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    query_timeout: 15_000,
    ssl: tlsOptions(loadCa(caPath)),
  };
}

export function fullUniverseEvidenceIngestClientConfig(
  databaseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): ClientConfig {
  const pool = fullUniverseEvidenceIngestPoolConfig(databaseUrl, env);
  return {
    connectionString: pool.connectionString,
    connectionTimeoutMillis: pool.connectionTimeoutMillis,
    statement_timeout: pool.statement_timeout,
    query_timeout: pool.query_timeout,
    ssl: pool.ssl,
  };
}

export function bindFullUniverseCompanyfactsWriter(
  writer: EvidenceWriter,
  allowlist: readonly string[],
): EvidenceWriter {
  if (allowlist.length !== 512) {
    throw new Error("full-universe allowlist must contain exactly 512 missing CIKs");
  }
  const allowed = new Set(allowlist);
  if (allowed.size !== 512) {
    throw new Error("full-universe allowlist contains duplicate CIKs");
  }
  for (const cik of THREE_CIK_CANARY_ALLOWLIST) {
    if (allowed.has(cik)) throw new Error("full-universe allowlist cannot include preserved canary CIKs");
  }
  return {
    insertCompanyfacts(raw, observations) {
      assertFullUniverseCompanyfactsPayload(raw, observations, allowed);
      return writer.insertCompanyfacts(raw, observations);
    },
    insertFiling() {
      throw new Error("full-universe ingestion is Companyfacts only");
    },
  };
}

export function createFullUniverseEvidenceWriterFromClient(
  client: CanaryQueryClient,
  allowlist: readonly string[],
): EvidenceWriter & { close(): Promise<void> } {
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
      try {
        await client.connect();
        connected = true;
      } catch (error) {
        await client.end().catch(() => undefined);
        throw error;
      }
    }
    const identity = await client.query<{ current_user: string; session_user: string }>(
      "select current_user, session_user",
    );
    const current = identity.rows[0];
    if (current?.current_user !== INGEST_ROLE || current.session_user !== INGEST_ROLE) {
      throw new Error("evidence ingest session is not sec_ticker_ingest");
    }
  };

  const writer = bindFullUniverseCompanyfactsWriter(createEvidenceWriterFromQuery(async (sql, params = []) => {
    return runExclusive(async () => {
      let writeStarted = false;
      try {
        await ensureSession();
        writeStarted = true;
        const result = await client.query<{ key: string | null }>(sql, params);
        return result.rows;
      } catch (error) {
        const message = redactEvidenceIngestText(error instanceof Error ? error.message : "evidence writer failed");
        if (isCanaryConnectionLimitError(message)) {
          throw new Error(message);
        }
        if (writeStarted && isTimeoutOrConnectionFailure(message)) {
          throw new Error(`ambiguous evidence write; hash reconciliation is required: ${message}`);
        }
        throw new Error(message);
      }
    });
  }), allowlist);

  return {
    ...writer,
    async close() {
      closed = true;
      connected = false;
      await client.end();
    },
  };
}

export function createFullUniverseEvidenceWriterFromEnvironment(
  allowlist: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): (EvidenceWriter & { close(): Promise<void> }) | null {
  const databaseUrl = env[EVIDENCE_INGEST_DATABASE_URL_ENV];
  if (!databaseUrl || !databaseUrl.trim()) return null;
  const client = new Client(fullUniverseEvidenceIngestClientConfig(databaseUrl, env));
  return createFullUniverseEvidenceWriterFromClient(client, allowlist);
}

export type FullUniverseDerivedWriter = {
  insertDerivedMetrics(metrics: Record<string, unknown>[]): Promise<string>;
  insertSnapshot(snapshot: Record<string, unknown>): Promise<string>;
  close(): Promise<void>;
};

export function createFullUniverseDerivedWriterFromClient(
  client: CanaryQueryClient,
  allowedTickers: ReadonlyArray<{ ticker: string; issuerCik: string }>,
): FullUniverseDerivedWriter {
  if (allowedTickers.length !== 515) {
    throw new Error("full-universe derivation allowlist must contain exactly 515 tickers");
  }
  const allowed = new Map(allowedTickers.map((row) => [row.ticker, row.issuerCik]));
  if (allowed.size !== 515) throw new Error("full-universe derivation allowlist contains duplicate tickers");

  const requireIdentity = (ticker: unknown, issuerCik: unknown) => {
    if (typeof ticker !== "string" || typeof issuerCik !== "string") {
      throw new Error("derived identity is missing");
    }
    if (allowed.get(ticker) !== issuerCik) {
      throw new Error("derived ticker CIK is outside the authorized allowlist");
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
      if (snapshot.required_metrics_reconciled === true && snapshot.parser_version !== "m5-phase11-companyfacts-1") {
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

export function createFullUniverseDerivedWriterFromEnvironment(
  allowedTickers: ReadonlyArray<{ ticker: string; issuerCik: string }>,
  env: NodeJS.ProcessEnv = process.env,
): FullUniverseDerivedWriter | null {
  const databaseUrl = env[EVIDENCE_INGEST_DATABASE_URL_ENV];
  if (!databaseUrl || !databaseUrl.trim()) return null;
  const client = new Client(fullUniverseEvidenceIngestClientConfig(databaseUrl, env));
  return createFullUniverseDerivedWriterFromClient(client, allowedTickers);
}
