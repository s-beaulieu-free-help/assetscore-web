import { readFileSync } from "node:fs";
import { checkServerIdentity, type ConnectionOptions as TlsConnectionOptions } from "node:tls";
import { Client, type ClientConfig } from "pg";
import { parseCompanyfactsPayload } from "./canonical-evidence-store";
import {
  EVIDENCE_INGEST_DATABASE_SSL_CA_ENV,
  EVIDENCE_INGEST_DATABASE_URL_ENV,
  FULL_UNIVERSE_OPT_IN_ENV,
  FULL_UNIVERSE_OPT_IN_VALUE,
  redactEvidenceIngestText,
  THREE_CIK_CANARY_ALLOWLIST,
  THREE_CIK_CANARY_OPT_IN_ENV,
  THREE_CIK_CANARY_OPT_IN_VALUE,
  type CanaryQueryClient,
  type EvidenceWriter,
  createEvidenceWriterFromQuery,
} from "./canonical-evidence-ingest-writer";
import { STAGE1_RECOVERY_CIKS } from "./canonical-universe-recovery";
import { normalizeCik } from "./security-identity";

export const STAGE1_RECOVERY_OPT_IN_ENV = "ASSETSCORE_EVIDENCE_INGEST_STAGE1_RECOVERY";
export const STAGE1_RECOVERY_OPT_IN_VALUE = "phase12-stage1-recovery-35";
export const STAGE1_RECOVERY_EXECUTE_FLAG = "--execute-stage1-recovery";

// Twice the slowest observed successful Stage 1 wall interval (29.852s).
export const STAGE1_RECOVERY_STATEMENT_TIMEOUT_MS = 60_000;
// Client wait is longer than the server timeout so a server cancel can be observed.
export const STAGE1_RECOVERY_QUERY_TIMEOUT_MS = 75_000;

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
const THREE_CIK_CANARY_ALLOWLIST_SET = new Set<string>(THREE_CIK_CANARY_ALLOWLIST);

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

export function assertStage1RecoveryEvidenceIngestUrl(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (env[STAGE1_RECOVERY_OPT_IN_ENV] !== STAGE1_RECOVERY_OPT_IN_VALUE) {
    throw new Error("stage 1 recovery opt-in is required");
  }
  if (env[THREE_CIK_CANARY_OPT_IN_ENV] === THREE_CIK_CANARY_OPT_IN_VALUE) {
    throw new Error("three-CIK canary opt-in cannot authorize stage 1 recovery");
  }
  if (env[FULL_UNIVERSE_OPT_IN_ENV] === FULL_UNIVERSE_OPT_IN_VALUE) {
    throw new Error("full-universe opt-in cannot authorize stage 1 recovery");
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
    throw new Error("stage 1 recovery requires the production sec_ticker_ingest target");
  }
}

export function stage1RecoveryEvidenceIngestClientConfig(
  databaseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): ClientConfig {
  assertStage1RecoveryEvidenceIngestUrl(databaseUrl, env);
  const caPath = env[EVIDENCE_INGEST_DATABASE_SSL_CA_ENV];
  if (!caPath || !caPath.trim()) {
    throw new Error("evidence ingest TLS CA certificate is unavailable");
  }
  return {
    connectionString: stripSslQueryParams(databaseUrl),
    connectionTimeoutMillis: 5_000,
    statement_timeout: STAGE1_RECOVERY_STATEMENT_TIMEOUT_MS,
    query_timeout: STAGE1_RECOVERY_QUERY_TIMEOUT_MS,
    ssl: tlsOptions(loadCa(caPath)),
  };
}

function requireRecoveryCik(value: unknown, allowlist: Set<string>, label: string) {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error(`${label} is missing`);
  }
  const cik = normalizeCik(value);
  if (!cik) throw new Error(`${label} is malformed`);
  if (THREE_CIK_CANARY_ALLOWLIST_SET.has(cik)) {
    throw new Error("preserved CAT/ORCL/ACN evidence cannot be rewritten");
  }
  if (!allowlist.has(cik)) {
    throw new Error("stage 1 recovery CIK is outside the authorized allowlist");
  }
  return cik;
}

function assertRecoveryCompanyfactsPayload(
  raw: Record<string, unknown>,
  observations: Record<string, unknown>[],
  allowlist: Set<string>,
) {
  const cik = requireRecoveryCik(raw.issuer_cik, allowlist, "Companyfacts issuer CIK");
  if (typeof raw.raw_payload !== "string" || !raw.raw_payload.trim()) {
    throw new Error("Companyfacts raw payload is missing");
  }
  const parsed = parseCompanyfactsPayload(raw.raw_payload, cik);
  if (parsed.status !== "ok" || !parsed.value) {
    throw new Error(parsed.reason ?? "Companyfacts payload is malformed");
  }
  const sourceIdentity = normalizeCik(
    typeof raw.source_identity === "string" || typeof raw.source_identity === "number"
      ? raw.source_identity
      : cik,
  );
  if (sourceIdentity !== cik) throw new Error("Companyfacts source identity does not match the issuer");
  if (!observations.length) throw new Error("Companyfacts observations are required");
  const seen = new Set<string>();
  for (const row of observations) {
    if (normalizeCik(typeof row.issuer_cik === "string" || typeof row.issuer_cik === "number" ? row.issuer_cik : null) !== cik) {
      throw new Error("Companyfacts observation CIK does not match the issuer");
    }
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

export function bindStage1RecoveryCompanyfactsWriter(
  writer: EvidenceWriter,
  allowlist: readonly string[] = STAGE1_RECOVERY_CIKS,
): EvidenceWriter {
  if (allowlist.length !== 35) {
    throw new Error("stage 1 recovery allowlist must contain exactly 35 CIKs");
  }
  const allowed = new Set(allowlist);
  if (allowed.size !== 35) {
    throw new Error("stage 1 recovery allowlist contains duplicate CIKs");
  }
  const expected = new Set<string>(STAGE1_RECOVERY_CIKS);
  if ([...allowed].some((cik) => !expected.has(cik)) || STAGE1_RECOVERY_CIKS.some((cik) => !allowed.has(cik))) {
    throw new Error("stage 1 recovery allowlist cannot expand beyond the exact 35 unresolved CIKs");
  }
  for (const cik of THREE_CIK_CANARY_ALLOWLIST) {
    if (allowed.has(cik)) throw new Error("stage 1 recovery allowlist cannot include preserved canary CIKs");
  }
  return {
    insertCompanyfacts(raw, observations) {
      assertRecoveryCompanyfactsPayload(raw, observations, allowed);
      return writer.insertCompanyfacts(raw, observations);
    },
    insertFiling() {
      throw new Error("stage 1 recovery is Companyfacts only");
    },
  };
}

export function createStage1RecoveryEvidenceWriterFromClient(
  client: CanaryQueryClient,
  allowlist: readonly string[] = STAGE1_RECOVERY_CIKS,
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

  const writer = bindStage1RecoveryCompanyfactsWriter(createEvidenceWriterFromQuery(async (sql, params = []) => {
    return runExclusive(async () => {
      let writeStarted = false;
      try {
        await ensureSession();
        writeStarted = true;
        const result = await client.query<{ key: string | null }>(sql, params);
        return result.rows;
      } catch (error) {
        const message = redactEvidenceIngestText(error instanceof Error ? error.message : "evidence writer failed");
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

export function createStage1RecoveryEvidenceWriterFromEnvironment(
  allowlist: readonly string[] = STAGE1_RECOVERY_CIKS,
  env: NodeJS.ProcessEnv = process.env,
): (EvidenceWriter & { close(): Promise<void> }) | null {
  const databaseUrl = env[EVIDENCE_INGEST_DATABASE_URL_ENV];
  if (!databaseUrl || !databaseUrl.trim()) return null;
  const client = new Client(stage1RecoveryEvidenceIngestClientConfig(databaseUrl, env));
  return createStage1RecoveryEvidenceWriterFromClient(client, allowlist);
}
