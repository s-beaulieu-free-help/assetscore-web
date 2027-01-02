import { readFileSync } from "node:fs";
import { checkServerIdentity, type ConnectionOptions as TlsConnectionOptions } from "node:tls";
import { Pool, type PoolConfig } from "pg";
import type { EvidenceQueryClient } from "./canonical-evidence-database";
import {
  createVerifiedPoolQueryClient,
  type CanonicalIdentityEvent,
  type RestrictedDatabasePool,
} from "./restricted-database-identity";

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

export const EVIDENCE_DATABASE_URL_ENV = "ASSETSCORE_EVIDENCE_DATABASE_URL";
export const EVIDENCE_DATABASE_SSL_CA_ENV = "ASSETSCORE_EVIDENCE_DATABASE_SSL_CA";
export const EVIDENCE_READ_ROLE = "canonical_scoring_read";
const EVIDENCE_IDENTITY_REJECTED = "canonical evidence database session identity was rejected";
const EVIDENCE_IDENTITY_QUERY_FAILED = "canonical evidence database identity query failed";

function redact(message: string) {
  return message
    .replace(/postgres(?:ql)?:\/\/[^@\s]+@/gi, "postgresql://***@")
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

export function assertSecureEvidenceUrlSslParams(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("evidence database URL is invalid");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("evidence database URL must be a Postgres login URL");
  }
  const sslmode = (parsed.searchParams.get("sslmode") || "").toLowerCase();
  if (sslmode && INSECURE_SSLMODES.has(sslmode)) {
    throw new Error("evidence database rejects insecure TLS modes");
  }
  const ssl = (parsed.searchParams.get("ssl") || "").toLowerCase();
  if (ssl === "0" || ssl === "false" || ssl === "no-verify") {
    throw new Error("evidence database rejects insecure TLS modes");
  }
}

function normalizeCaValue(value: string) {
  return value.replace(/\\n/g, "\n").trim();
}

function parseEvidenceCaPem(value: string) {
  const pem = normalizeCaValue(value);
  if (!pem.includes("-----BEGIN CERTIFICATE-----") || !pem.includes("-----END CERTIFICATE-----")) {
    throw new Error("evidence database TLS CA certificate is malformed");
  }
  return pem;
}

export function loadEvidenceCa(caValue: string | undefined) {
  if (!caValue || !caValue.trim()) return null;
  const trimmed = caValue.trim();
  if (trimmed.includes("-----BEGIN CERTIFICATE-----") || trimmed.includes("\\n-----BEGIN CERTIFICATE-----")) {
    return parseEvidenceCaPem(trimmed);
  }
  let pem: string;
  try {
    pem = readFileSync(trimmed, "utf8");
  } catch {
    throw new Error("evidence database TLS CA certificate path could not be read");
  }
  return parseEvidenceCaPem(pem);
}

function evidenceTlsOptions(caPem: string): TlsConnectionOptions {
  return {
    rejectUnauthorized: true,
    ca: caPem,
    checkServerIdentity,
  };
}

export function evidenceDatabasePoolConfig(
  databaseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): PoolConfig {
  assertSecureEvidenceUrlSslParams(databaseUrl);
  const parsed = new URL(databaseUrl);
  const sanitized = stripSslQueryParams(databaseUrl);
  const base: PoolConfig = {
    connectionString: sanitized,
    max: 4,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 5_000,
    query_timeout: 5_000,
  };
  if (isLocalDatabaseHost(parsed.hostname)) return base;
  const caPem = loadEvidenceCa(env[EVIDENCE_DATABASE_SSL_CA_ENV]);
  if (!caPem) {
    throw new Error("evidence database TLS CA certificate is required");
  }
  return {
    ...base,
    ssl: evidenceTlsOptions(caPem),
  };
}

function emitCanonicalIdentityLog(event: CanonicalIdentityEvent) {
  console.info(JSON.stringify(event));
}

export function createEvidenceQueryClientFromPool(pool: RestrictedDatabasePool): EvidenceQueryClient {
  if (typeof window !== "undefined") {
    throw new Error("canonical evidence query client is server-only");
  }
  return createVerifiedPoolQueryClient({
    pool,
    expectedUser: EVIDENCE_READ_ROLE,
    identityRejectedMessage: EVIDENCE_IDENTITY_REJECTED,
    identityQueryFailedMessage: EVIDENCE_IDENTITY_QUERY_FAILED,
    queryFailedMessage: "evidence database query failed",
    redact,
    onIdentityEvent: emitCanonicalIdentityLog,
  });
}

export function createEvidenceQueryClientFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): EvidenceQueryClient | null {
  if (typeof window !== "undefined") {
    throw new Error("canonical evidence query client is server-only");
  }
  const databaseUrl = env[EVIDENCE_DATABASE_URL_ENV];
  if (!databaseUrl || !databaseUrl.trim()) return null;
  const pool = new Pool(evidenceDatabasePoolConfig(databaseUrl, env));
  return createEvidenceQueryClientFromPool(pool);
}
