/** Server-only restricted ingest client. Uses sec_ticker_ingest and the definer function. */

import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { checkServerIdentity, type ConnectionOptions as TlsConnectionOptions } from "node:tls";
import { Client, type ClientConfig } from "pg";
import type { SecIngestRow } from "./sec-ingest-accounting";
import type { SecTickerFactsClient } from "./sec-ticker-ingest";

const TEST_REF = "ynuflqniiwkpcxjtbnto";
const PROD_REF = "egmjrygfanjnsfldzmsy";
const INGEST_ROLE = "sec_ticker_ingest";

export type RestrictedIngestClient = SecTickerFactsClient & {
  kind: "restricted-ingest";
  /** Approved metric inserts through upsert_sec_ticker_metrics. The function is insert-only. */
  upsertMetrics(rows: SecIngestRow[]): Promise<{ data: SecIngestRow[] | null; error: { message: string } | null }>;
  close(): Promise<void>;
};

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

function redact(message: string): string {
  return message
    .replace(/postgres(?:ql)?:\/\/[^@\s]+@/gi, "postgresql://***@")
    .replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g, "[certificate redacted]");
}

function isLocalDatabaseHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost";
}

export function assertSecureIngestUrlSslParams(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("restricted ingest database URL is invalid");
  }
  const sslmode = (parsed.searchParams.get("sslmode") || "").toLowerCase();
  if (sslmode && INSECURE_SSLMODES.has(sslmode)) {
    throw new Error("restricted ingest rejects insecure TLS modes");
  }
  const ssl = (parsed.searchParams.get("ssl") || "").toLowerCase();
  if (ssl === "0" || ssl === "false" || ssl === "no-verify") {
    throw new Error("restricted ingest rejects insecure TLS modes");
  }
}

export function stripSslQueryParams(url: string): string {
  const parsed = new URL(url);
  for (const key of [...parsed.searchParams.keys()]) {
    if (SSL_QUERY_KEYS.has(key.toLowerCase())) parsed.searchParams.delete(key);
  }
  return parsed.toString();
}

export function loadRestrictedIngestCa(caPath: string | undefined = process.env.SEC_TICKER_INGEST_SSL_CA): string {
  if (!caPath || !caPath.trim()) {
    throw new Error("TLS CA certificate is unavailable");
  }
  let pem: string;
  try {
    pem = readFileSync(caPath, "utf8");
  } catch {
    throw new Error("TLS CA certificate is unavailable");
  }
  const trimmed = pem.trim();
  if (!trimmed) {
    throw new Error("TLS CA certificate is empty");
  }
  const blocks = trimmed.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (!blocks?.length) {
    throw new Error("TLS CA certificate is malformed");
  }
  try {
    const certificates = blocks.map((block) => new X509Certificate(block));
    if (!certificates.some((certificate) => certificate.ca)) {
      throw new Error("TLS CA certificate is malformed");
    }
  } catch (error) {
    if (error instanceof Error && error.message === "TLS CA certificate is malformed") throw error;
    throw new Error("TLS CA certificate is malformed");
  }
  return trimmed;
}

export function restrictedIngestTlsOptions(caPem: string): TlsConnectionOptions {
  return {
    rejectUnauthorized: true,
    ca: caPem,
    checkServerIdentity,
  };
}

export function restrictedIngestClientConfig(databaseUrl: string): ClientConfig {
  assertSecureIngestUrlSslParams(databaseUrl);
  const parsed = new URL(databaseUrl);
  const sanitized = stripSslQueryParams(databaseUrl);
  if (isLocalDatabaseHost(parsed.hostname)) {
    return { connectionString: sanitized };
  }
  return {
    connectionString: sanitized,
    ssl: restrictedIngestTlsOptions(loadRestrictedIngestCa()),
  };
}

export function assertRestrictedIngestUrl(url: string, options: { allowProduction?: boolean } = {}): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("restricted ingest database URL is invalid");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("restricted ingest requires a Postgres login URL");
  }
  const user = decodeURIComponent(parsed.username || "");
  if (user !== INGEST_ROLE && !user.startsWith(`${INGEST_ROLE}.`)) {
    throw new Error("restricted ingest requires the sec_ticker_ingest login");
  }
  if (url.includes(PROD_REF) && !options.allowProduction) {
    throw new Error("production execution is blocked");
  }
  if (!options.allowProduction && !url.includes(TEST_REF) && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    throw new Error("restricted ingest is limited to the isolated test identity");
  }
}

function asDateText(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = String(value);
  return text.length >= 10 ? text.slice(0, 10) : text;
}

function asTimestampText(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function mapRow(row: Record<string, unknown>): SecIngestRow {
  return {
    ticker: String(row.ticker),
    concept: String(row.concept),
    period_end: asDateText(row.period_end) ?? String(row.period_end),
    method: String(row.method),
    value: (row.value as string | number | null) ?? null,
    unit: (row.unit as string | null) ?? null,
    form: (row.form as string | null) ?? null,
    accession: (row.accession as string | null) ?? null,
    filed: asDateText(row.filed),
    retrieved_at: asTimestampText(row.retrieved_at),
    validation_status: (row.validation_status as string | null) ?? null,
    limitation: (row.limitation as string | null) ?? null,
  };
}

export async function createRestrictedIngestClient(options: {
  databaseUrl: string;
  manifestHash: string;
  allowProduction?: boolean;
}): Promise<RestrictedIngestClient> {
  if (typeof window !== "undefined") {
    throw new Error("restricted ingest client is server-only");
  }
  assertRestrictedIngestUrl(options.databaseUrl, { allowProduction: options.allowProduction });
  if (!options.manifestHash) throw new Error("manifest hash is required");

  const client = new Client(restrictedIngestClientConfig(options.databaseUrl));
  try {
    await client.connect();
  } catch (error) {
    await client.end().catch(() => undefined);
    const message = error instanceof Error ? error.message : "restricted ingest connection failed";
    throw new Error(redact(message));
  }

  const identity = await client.query<{ current_user: string }>("select current_user");
  if (identity.rows[0]?.current_user !== INGEST_ROLE) {
    await client.end();
    throw new Error("restricted ingest connected as an unexpected role");
  }

  return {
    kind: "restricted-ingest",
    async fetchTickerFacts(ticker: string) {
      const result = await client.query(
        `select ticker, concept, period_end, method, value, unit, form, accession, filed, retrieved_at, validation_status, limitation
         from public.sec_statement_facts
         where ticker = $1
         order by concept, period_end, method`,
        [ticker],
      );
      return result.rows.map((row) => mapRow(row as Record<string, unknown>));
    },
    async upsertFacts(rows: SecIngestRow[]) {
      try {
        const result = await client.query(
          `select ticker, concept, period_end, method, value, unit, form, accession, filed, retrieved_at, validation_status, limitation
           from public.upsert_sec_ticker_facts($1, $2::jsonb)`,
          [options.manifestHash, JSON.stringify(rows)],
        );
        return { data: result.rows.map((row) => mapRow(row as Record<string, unknown>)), error: null };
      } catch (error) {
        const message = error instanceof Error ? error.message : "restricted upsert failed";
        return { data: null, error: { message: redact(message) } };
      }
    },
    async upsertMetrics(rows: SecIngestRow[]) {
      try {
        const result = await client.query(
          `select ticker, concept, period_end, method, value, unit, form, accession, filed, retrieved_at, validation_status, limitation
           from public.upsert_sec_ticker_metrics($1, $2::jsonb)`,
          [options.manifestHash, JSON.stringify(rows)],
        );
        return { data: result.rows.map((row) => mapRow(row as Record<string, unknown>)), error: null };
      } catch (error) {
        const message = error instanceof Error ? error.message : "restricted metric insert failed";
        return { data: null, error: { message: redact(message) } };
      }
    },
    async close() {
      await client.end();
    },
  };
}
