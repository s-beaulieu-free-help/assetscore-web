/**
 * Protected GitHub Actions smoke test for restricted-role production credentials.
 * Never prints secret values, connection URLs, or certificate contents.
 */
import { checkServerIdentity, type TLSSocket } from "node:tls";
import { Pool, type PoolClient, type PoolConfig } from "pg";
import {
  evidenceDatabasePoolConfig,
} from "../src/lib/canonical-evidence-query-client";
import {
  marketDataDatabasePoolConfig,
} from "../src/lib/market-data-query-client";
import {
  RESTRICTED_DATABASE_IDENTITY_SQL,
  RESTRICTED_DATABASE_READ_ONLY_SQL,
} from "../src/lib/restricted-database-identity";
import {
  CANONICAL_SMOKE_ALLOWED_SQL,
  CANONICAL_SMOKE_DENIED_SQL,
  MARKET_SMOKE_ALLOWED_SQL,
  MARKET_SMOKE_DENIED_SQL,
  RESTRICTED_ADAPTER_SMOKE_HOST,
  assertApprovedCaFingerprint,
  assertApprovedSmokeDatabaseUrl,
  assertRestrictedAdapterSmokeEnvironment,
  assertRestrictedSmokeSql,
  permissionDenied,
  sanitizeSmokeError,
} from "../src/lib/restricted-adapter-smoke";

type IdentityRow = {
  current_user?: string;
  current_database?: string;
  transaction_read_only?: string;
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

async function expectSelect(client: PoolClient, sql: string) {
  await client.query(assertRestrictedSmokeSql(sql));
}

async function expectDenied(client: PoolClient, sql: string) {
  try {
    await client.query(assertRestrictedSmokeSql(sql));
  } catch (error) {
    if (permissionDenied(error)) return;
    throw new Error(sanitizeSmokeError(error));
  }
  throw new Error("unrelated table access was not denied");
}

async function testRole(options: {
  label: string;
  expectedUser: string;
  poolConfig: PoolConfig;
  allowedSql: readonly string[];
  deniedSql: readonly string[];
}) {
  const pool = new Pool({
    ...options.poolConfig,
    max: 1,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 5_000,
    query_timeout: 5_000,
  });
  let client: PoolClient | undefined;
  try {
    client = await pool.connect();
    inspectTls(client);
    await client.query(RESTRICTED_DATABASE_READ_ONLY_SQL);
    const identity = await client.query(RESTRICTED_DATABASE_IDENTITY_SQL);
    const row = identity.rows[0] as IdentityRow | undefined;
    if (row?.current_user !== options.expectedUser) {
      throw new Error(`${options.label} current_user mismatch`);
    }
    if (row.current_database !== "postgres") {
      throw new Error(`${options.label} database mismatch`);
    }
    if (String(row.transaction_read_only).toLowerCase() !== "on") {
      throw new Error(`${options.label} session is not read-only`);
    }
    for (const sql of options.allowedSql) await expectSelect(client, sql);
    for (const sql of options.deniedSql) await expectDenied(client, sql);
    console.log(`${options.label} TLS PASS`);
    console.log(`${options.label} identity PASS`);
    console.log(`${options.label} table access PASS`);
    console.log(`${options.label} unrelated-table denial PASS`);
    console.log(`${options.label} read-only PASS`);
  } finally {
    client?.release();
    await pool.end();
  }
}

async function main() {
  if (process.argv.some((arg) => /postgres(?:ql)?:\/\//i.test(arg))) {
    throw new Error("credentials are not accepted on the command line");
  }
  assertRestrictedAdapterSmokeEnvironment(process.env);

  const evidenceUrl = process.env.ASSETSCORE_EVIDENCE_DATABASE_URL;
  const evidenceCa = process.env.ASSETSCORE_EVIDENCE_DATABASE_SSL_CA;
  const marketUrl = process.env.ASSETSCORE_MARKET_DATA_DATABASE_URL;
  const marketCa = process.env.ASSETSCORE_MARKET_DATA_DATABASE_SSL_CA;

  assertApprovedCaFingerprint(evidenceCa, "canonical");
  assertApprovedCaFingerprint(marketCa, "market");
  console.log("canonical CA fingerprint PASS");
  console.log("market CA fingerprint PASS");

  assertApprovedSmokeDatabaseUrl(evidenceUrl, "canonical");
  assertApprovedSmokeDatabaseUrl(marketUrl, "market");

  const env = {
    NODE_ENV: "production",
    ASSETSCORE_EVIDENCE_DATABASE_URL: evidenceUrl,
    ASSETSCORE_EVIDENCE_DATABASE_SSL_CA: evidenceCa,
    ASSETSCORE_MARKET_DATA_DATABASE_URL: marketUrl,
    ASSETSCORE_MARKET_DATA_DATABASE_SSL_CA: marketCa,
  };

  await testRole({
    label: "canonical",
    expectedUser: "canonical_scoring_read",
    poolConfig: evidenceDatabasePoolConfig(evidenceUrl!, env),
    allowedSql: CANONICAL_SMOKE_ALLOWED_SQL,
    deniedSql: CANONICAL_SMOKE_DENIED_SQL,
  });

  await testRole({
    label: "market",
    expectedUser: "market_data_scoring_read",
    poolConfig: marketDataDatabasePoolConfig(marketUrl!, env),
    allowedSql: MARKET_SMOKE_ALLOWED_SQL,
    deniedSql: MARKET_SMOKE_DENIED_SQL,
  });

  console.log("restricted adapter smoke test PASS");
}

main().catch((error) => {
  console.error(sanitizeSmokeError(error));
  process.exit(1);
});
