/**
 * Protected GitHub Actions diagnostic for the canonical restricted session.
 * Prints only CA/TLS status and the three identity values.
 * Never prints secret values, connection URLs, or certificate contents.
 */
import { checkServerIdentity, type TLSSocket } from "node:tls";
import { Pool, type PoolClient } from "pg";
import { evidenceDatabasePoolConfig } from "../src/lib/canonical-evidence-query-client";
import {
  RESTRICTED_ADAPTER_SMOKE_HOST,
  RESTRICTED_ADAPTER_SMOKE_REF,
  assertApprovedCaFingerprint,
  assertApprovedSmokeDatabaseUrl,
  sanitizeSmokeError,
} from "../src/lib/restricted-adapter-smoke";

export const CANONICAL_IDENTITY_DIAGNOSTIC_SQL =
  "SELECT current_user, current_database(), current_setting('transaction_read_only')";

type DiagnosticRow = {
  current_user?: string;
  current_database?: string;
  current_setting?: string;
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

function assertDiagnosticEnvironment(env: NodeJS.ProcessEnv = process.env) {
  if (env.GITHUB_ACTIONS === "true") {
    if (env.GITHUB_EVENT_NAME !== "workflow_dispatch") {
      throw new Error("canonical identity diagnostic requires workflow_dispatch");
    }
    if (env.GITHUB_REF !== RESTRICTED_ADAPTER_SMOKE_REF) {
      throw new Error("canonical identity diagnostic may run only on the release branch");
    }
  } else {
    throw new Error("canonical identity diagnostic may run only in GitHub Actions");
  }
  if (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_URL) {
    throw new Error("service-role credentials are forbidden for the canonical identity diagnostic");
  }
  if (env.ASSETSCORE_MARKET_DATA_DATABASE_URL || env.ASSETSCORE_MARKET_DATA_DATABASE_SSL_CA) {
    throw new Error("market database credentials are forbidden for the canonical identity diagnostic");
  }
  if ((env.ASSETSCORE_MARKET_DATA_ADAPTER || "").trim()) {
    throw new Error("market adapter must remain unset during the canonical identity diagnostic");
  }
  if (!env.ASSETSCORE_EVIDENCE_DATABASE_URL || !String(env.ASSETSCORE_EVIDENCE_DATABASE_URL).trim()) {
    throw new Error("canonical database URL is missing");
  }
  if (!env.ASSETSCORE_EVIDENCE_DATABASE_SSL_CA || !String(env.ASSETSCORE_EVIDENCE_DATABASE_SSL_CA).trim()) {
    throw new Error("canonical CA secret is missing");
  }
}

async function main() {
  if (process.argv.some((arg) => /postgres(?:ql)?:\/\//i.test(arg))) {
    throw new Error("credentials are not accepted on the command line");
  }
  assertDiagnosticEnvironment(process.env);

  const evidenceUrl = process.env.ASSETSCORE_EVIDENCE_DATABASE_URL;
  const evidenceCa = process.env.ASSETSCORE_EVIDENCE_DATABASE_SSL_CA;

  assertApprovedCaFingerprint(evidenceCa, "canonical");
  console.log("canonical CA fingerprint PASS");

  assertApprovedSmokeDatabaseUrl(evidenceUrl, "canonical");

  const pool = new Pool({
    ...evidenceDatabasePoolConfig(evidenceUrl!, {
      NODE_ENV: "production",
      ASSETSCORE_EVIDENCE_DATABASE_URL: evidenceUrl,
      ASSETSCORE_EVIDENCE_DATABASE_SSL_CA: evidenceCa,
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
    console.log("canonical TLS PASS");
    console.log("canonical hostname PASS");

    const identity = await client.query(CANONICAL_IDENTITY_DIAGNOSTIC_SQL);
    const row = identity.rows[0] as DiagnosticRow | undefined;
    const currentUser = row?.current_user ?? "";
    const currentDatabase = row?.current_database ?? "";
    const transactionReadOnly = row?.current_setting ?? "";

    console.log(`current_user=${currentUser}`);
    console.log(`current_database=${currentDatabase}`);
    console.log(`transaction_read_only=${transactionReadOnly}`);

    if (currentUser !== "canonical_scoring_read") {
      throw new Error("canonical current_user mismatch");
    }
    if (currentDatabase !== "postgres") {
      throw new Error("canonical database mismatch");
    }
    if (String(transactionReadOnly).toLowerCase() !== "on") {
      throw new Error("canonical session is not read-only");
    }
  } finally {
    client?.release();
    await pool.end();
  }
}

const invokedDirectly = process.argv[1]?.includes("canonical-identity-diagnostic");
if (invokedDirectly) {
  main().catch((error) => {
    console.error(sanitizeSmokeError(error));
    process.exit(1);
  });
}
