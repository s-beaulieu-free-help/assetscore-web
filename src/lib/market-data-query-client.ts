import { readFileSync } from "node:fs";
import { checkServerIdentity, type ConnectionOptions as TlsConnectionOptions } from "node:tls";
import { Pool, type PoolConfig } from "pg";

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

export const MARKET_DATA_ADAPTER_ENV = "ASSETSCORE_MARKET_DATA_ADAPTER";
export const MARKET_DATA_DATABASE_URL_ENV = "ASSETSCORE_MARKET_DATA_DATABASE_URL";
export const MARKET_DATA_DATABASE_SSL_CA_ENV = "ASSETSCORE_MARKET_DATA_DATABASE_SSL_CA";
export const MARKET_DATA_READ_ROLE = "market_data_scoring_read";

export const FORBIDDEN_MARKET_DATA_ROLES = [
  "postgres",
  "service_role",
  "sec_ticker_ingest",
  "canonical_scoring_read",
  "anon",
  "authenticated",
  "authenticator",
  "supabase_admin",
] as const;

export type MarketDataQueryClient = {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
};

function redact(message: string) {
  return message
    .replace(/postgres(?:ql)?:\/\/[^@\s]+@/gi, "postgresql://***@")
    .replace(/password[=:][^\s]+/gi, "password=***")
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

export function marketDataRoleFromUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    const user = decodeURIComponent(parsed.username || "").trim();
    if (!user) return null;
    return user.split(".")[0] ?? user;
  } catch {
    return null;
  }
}

export function assertAuthorizedMarketDataReadRole(role: string | null | undefined) {
  const normalized = (role ?? "").trim().toLowerCase();
  if (!normalized) throw new Error("market-data reads require market_data_scoring_read");
  if ((FORBIDDEN_MARKET_DATA_ROLES as readonly string[]).includes(normalized)) {
    throw new Error(`market-data reads cannot use ${normalized}`);
  }
  if (normalized !== MARKET_DATA_READ_ROLE) {
    throw new Error("market-data reads require market_data_scoring_read");
  }
  return normalized;
}

export function assertAuthorizedMarketDataDatabaseUrl(url: string) {
  return assertAuthorizedMarketDataReadRole(marketDataRoleFromUrl(url));
}

export function assertSecureMarketDataUrlSslParams(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("market-data database URL is invalid");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("market-data database URL must be a Postgres login URL");
  }
  const sslmode = (parsed.searchParams.get("sslmode") || "").toLowerCase();
  if (sslmode && INSECURE_SSLMODES.has(sslmode)) {
    throw new Error("market-data database rejects insecure TLS modes");
  }
  const ssl = (parsed.searchParams.get("ssl") || "").toLowerCase();
  if (ssl === "0" || ssl === "false" || ssl === "no-verify") {
    throw new Error("market-data database rejects insecure TLS modes");
  }
}

function normalizeCaValue(value: string) {
  return value.replace(/\\n/g, "\n").trim();
}

function parseMarketDataCaPem(value: string) {
  const pem = normalizeCaValue(value);
  if (!pem.includes("-----BEGIN CERTIFICATE-----") || !pem.includes("-----END CERTIFICATE-----")) {
    throw new Error("market-data database TLS CA certificate is malformed");
  }
  return pem;
}

export function loadMarketDataCa(caValue: string | undefined) {
  if (!caValue || !caValue.trim()) return null;
  const trimmed = caValue.trim();
  if (trimmed.includes("-----BEGIN CERTIFICATE-----") || trimmed.includes("\\n-----BEGIN CERTIFICATE-----")) {
    return parseMarketDataCaPem(trimmed);
  }
  let pem: string;
  try {
    pem = readFileSync(trimmed, "utf8");
  } catch {
    throw new Error("market-data database TLS CA certificate path could not be read");
  }
  return parseMarketDataCaPem(pem);
}

function marketDataTlsOptions(caPem: string): TlsConnectionOptions {
  return {
    rejectUnauthorized: true,
    ca: caPem,
    checkServerIdentity,
  };
}

export function marketDataDatabasePoolConfig(
  databaseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): PoolConfig {
  assertAuthorizedMarketDataDatabaseUrl(databaseUrl);
  assertSecureMarketDataUrlSslParams(databaseUrl);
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
  const caPem = loadMarketDataCa(env[MARKET_DATA_DATABASE_SSL_CA_ENV]);
  if (!caPem) {
    throw new Error("market-data database TLS CA certificate is required");
  }
  return {
    ...base,
    ssl: marketDataTlsOptions(caPem),
  };
}

export function marketDataAdapterKind(env: NodeJS.ProcessEnv = process.env) {
  const kind = env[MARKET_DATA_ADAPTER_ENV]?.trim();
  return kind ? kind : null;
}

export function createMarketDataQueryClientFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): MarketDataQueryClient | null {
  const databaseUrl = env[MARKET_DATA_DATABASE_URL_ENV];
  if (!databaseUrl || !databaseUrl.trim()) return null;
  const pool = new Pool(marketDataDatabasePoolConfig(databaseUrl, env));
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      try {
        const result = await pool.query(sql, params);
        return result.rows as T[];
      } catch (error) {
        const message = error instanceof Error ? error.message : "market-data database query failed";
        throw new Error(redact(message));
      }
    },
  };
}

export function requireMarketDataQueryClientFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): MarketDataQueryClient {
  const client = createMarketDataQueryClientFromEnvironment(env);
  if (!client) {
    throw new Error("market-data database adapter requires ASSETSCORE_MARKET_DATA_DATABASE_URL");
  }
  return client;
}
