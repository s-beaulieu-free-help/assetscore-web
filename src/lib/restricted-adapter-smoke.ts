import { createHash } from "node:crypto";

export const APPROVED_CA_SHA256 =
  "700723581420DD1AC98FD7E9AC529F0EF210EADCAF87FC868A3AD7D114C2F3B7";
export const RESTRICTED_ADAPTER_SMOKE_BRANCH = "release/m5-canonical-foundation";
export const RESTRICTED_ADAPTER_SMOKE_REF = "refs/heads/release/m5-canonical-foundation";
export const RESTRICTED_ADAPTER_SMOKE_HOST = "aws-1-us-east-2.pooler.supabase.com";
export const RESTRICTED_ADAPTER_SMOKE_DATABASE = "postgres";

export const RESTRICTED_ADAPTER_SMOKE_SECRETS = [
  "ASSETSCORE_EVIDENCE_DATABASE_URL",
  "ASSETSCORE_EVIDENCE_DATABASE_SSL_CA",
  "ASSETSCORE_MARKET_DATA_DATABASE_URL",
  "ASSETSCORE_MARKET_DATA_DATABASE_SSL_CA",
] as const;

export const CANONICAL_SMOKE_ALLOWED_SQL = [
  "select 1 as ok from public.sec_companyfacts_raw limit 1",
  "select 1 as ok from public.sec_canonical_derived_metrics limit 1",
  "select 1 as ok from public.sec_canonical_snapshot_integrity limit 1",
] as const;

export const CANONICAL_SMOKE_DENIED_SQL = [
  "select 1 as ok from public.latest_prices limit 1",
  "select 1 as ok from public.sec_companyfacts_observations limit 1",
] as const;

export const MARKET_SMOKE_ALLOWED_SQL = [
  "select 1 as ok from public.latest_prices limit 1",
  "select 1 as ok from public.normalized_price_bars limit 1",
  "select 1 as ok from public.corporate_actions limit 1",
  "select 1 as ok from public.normalization_decisions limit 1",
] as const;

export const MARKET_SMOKE_DENIED_SQL = [
  "select 1 as ok from public.sec_companyfacts_raw limit 1",
] as const;

const WRITE_SQL = /\b(insert|update|delete|alter|drop|grant|revoke|create|truncate|copy|comment|vacuum|refresh|call|do)\b/i;

export function sha256Upper(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex").toUpperCase();
}

export function redactSmokeMessage(message: string) {
  return message
    .replace(/postgres(?:ql)?:\/\/[^@\s]+@/gi, "postgresql://***@")
    .replace(/password[=:][^\s]+/gi, "password=***")
    .replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g, "[certificate redacted]");
}

export function sanitizeSmokeError(error: unknown) {
  const raw = error instanceof Error ? error.message : "database check failed";
  const message = redactSmokeMessage(raw);
  if (/fingerprint/i.test(message)) return message;
  if (/release branch|workflow_dispatch|GitHub Actions|service-role|market adapter|required restricted/i.test(message)) {
    return message;
  }
  if (/certificate|ssl|tls|hostname|self[- ]signed|unable to verify/i.test(message)) {
    return "tls verification failed";
  }
  if (/password authentication failed|SASL|auth/i.test(message)) return "authentication failed";
  if (/timeout|timed out/i.test(message)) return "connection or statement timeout";
  if (/permission denied|must be owner|42501/i.test(message)) return "permission denied";
  if (/identity|read-only|current_user|transaction_read_only/i.test(message)) {
    return "session identity check failed";
  }
  if (/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|connect/i.test(message)) return "database connection failed";
  return "database check failed";
}

export function assertApprovedCaFingerprint(caSecret: string | undefined, label: string) {
  if (!caSecret) throw new Error(`${label} CA secret is missing`);
  if (
    !caSecret.includes("-----BEGIN CERTIFICATE-----") ||
    !caSecret.includes("-----END CERTIFICATE-----")
  ) {
    throw new Error(`${label} CA certificate is malformed`);
  }
  if (sha256Upper(Buffer.from(caSecret, "utf8")) !== APPROVED_CA_SHA256) {
    throw new Error(`${label} CA fingerprint mismatch`);
  }
}

export function assertRestrictedSmokeSql(sql: string) {
  const normalized = sql.trim().replace(/\s+/g, " ");
  if (!/^select 1 as ok from public\.[a-z0-9_]+ limit 1$/i.test(normalized)) {
    throw new Error("smoke-test SQL is not an approved minimal read");
  }
  if (WRITE_SQL.test(normalized)) throw new Error("smoke-test SQL is not read-only");
  return normalized;
}

export function assertApprovedSmokeDatabaseUrl(url: string | undefined, label: string) {
  if (!url || !url.trim()) throw new Error(`${label} database URL is missing`);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${label} database URL is invalid`);
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`${label} database URL must be a Postgres login URL`);
  }
  if (parsed.hostname !== RESTRICTED_ADAPTER_SMOKE_HOST) {
    throw new Error(`${label} host is not the approved pooler`);
  }
  if ((parsed.pathname || "").replace(/^\//, "") !== RESTRICTED_ADAPTER_SMOKE_DATABASE) {
    throw new Error(`${label} database is not postgres`);
  }
}

export function assertRestrictedAdapterSmokeEnvironment(env: NodeJS.ProcessEnv = process.env) {
  if (env.GITHUB_ACTIONS === "true") {
    if (env.GITHUB_EVENT_NAME !== "workflow_dispatch") {
      throw new Error("restricted adapter smoke test requires workflow_dispatch");
    }
    if (env.GITHUB_REF !== RESTRICTED_ADAPTER_SMOKE_REF) {
      throw new Error("restricted adapter smoke test may run only on the release branch");
    }
  } else {
    throw new Error("restricted adapter smoke test may run only in GitHub Actions");
  }
  if (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_URL) {
    throw new Error("service-role credentials are forbidden for the restricted adapter smoke test");
  }
  if ((env.ASSETSCORE_MARKET_DATA_ADAPTER || "").trim()) {
    throw new Error("market adapter must remain unset during the restricted adapter smoke test");
  }
  for (const name of RESTRICTED_ADAPTER_SMOKE_SECRETS) {
    if (!env[name] || !String(env[name]).trim()) {
      throw new Error("required restricted adapter secrets are missing");
    }
  }
}

export function permissionDenied(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /permission denied|must be owner|42501/i.test(message);
}
