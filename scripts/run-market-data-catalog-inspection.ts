/**
 * Read-only production catalog inspection for market-data scoring-read compatibility.
 * Uses canonical_scoring_read only. Password is read from stdin and is never printed,
 * logged, or written. Does not SELECT market-table contents.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { checkServerIdentity, type TLSSocket } from "node:tls";
import { Pool, type PoolClient } from "pg";
import {
  C1_SQL_TIMEOUT_MS,
  endPoolBounded,
  readStdinPassword,
  redactC1Text,
  withTimeout,
} from "../src/lib/c1-readonly-runtime";
import {
  CURRENT_USER_TABLE_PRIVILEGE_SQL,
  MARKET_COLUMNS_SQL,
  MARKET_POLICIES_SQL,
  MARKET_TABLES,
  MARKET_TABLES_SQL,
  POLICY_ROLES_SQL,
  PUBLIC_SCHEMA_SQL,
  ROLE_ATTRIBUTES_SQL,
  ROLE_EXISTS_SQL,
  ROLE_MEMBERSHIPS_SQL,
  SCHEMA_PRIVILEGE_SQL,
  SESSION_IDENTITY_SQL,
  TABLE_PRIVILEGE_SQL,
  evaluateCatalogInspection,
  normalizePolicyRoleOids,
  type CatalogQueryName,
  type CatalogSnapshot,
  type ColumnRow,
  type InaccessibleCatalog,
  type MembershipRow,
  type PolicyRow,
  type PrivilegeRow,
  type RoleRow,
  type TableRow,
} from "../src/lib/market-data-catalog-inspection";

const EXPECTED_HOST = "aws-1-us-east-2.pooler.supabase.com";
const EXPECTED_PORT = 5432;
const EXPECTED_DATABASE = "postgres";
const EXPECTED_USER = "canonical_scoring_read.egmjrygfanjnsfldzmsy";
const EXPECTED_ROLE = "canonical_scoring_read";
const CA_FILE = "C:\\Users\\Admin\\supabase-cert\\prod-ca-2021.crt";
const TIMEOUT_MS = C1_SQL_TIMEOUT_MS;
const REPORT_DIR = path.join(".cache", "m5-market-data-inspection");
let currentStage = "startup";
let password: string | null = null;

function fail(reason: string): never {
  throw new Error(reason);
}

function redact(message: string) {
  return redactC1Text(message);
}

function setStage(stage: string) {
  currentStage = stage;
  console.error(`catalog inspection stage: ${stage}`);
}

function timestampSlug(date = new Date()) {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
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

async function readOwnerPassword() {
  if (process.argv.some((arg) => /password|postgres(?:ql)?:\/\//i.test(arg))) {
    fail("catalog inspection does not accept credentials on the command line");
  }
  return readStdinPassword();
}

async function queryOrRecord<T extends Record<string, unknown>>(
  client: PoolClient,
  query: CatalogQueryName,
  sql: string,
  params: unknown[],
  inaccessible: InaccessibleCatalog[],
) {
  try {
    const result = await withTimeout(client.query<T>(sql, params), TIMEOUT_MS, query);
    return result.rows;
  } catch (error) {
    const message = redact(error instanceof Error ? error.message : String(error));
    inaccessible.push({ query, error: message });
    return null;
  }
}

function writeReport(reportPath: string, report: unknown) {
  mkdirSync(path.join(process.cwd(), REPORT_DIR), { recursive: true });
  const body = `${JSON.stringify(report, null, 2)}\n`;
  writeFileSync(reportPath, body);
  return createHash("sha256").update(body).digest("hex").toUpperCase();
}

async function main() {
  const inspectedAt = new Date();
  const reportPath = path.join(process.cwd(), REPORT_DIR, `market-data-catalog-inspection-${timestampSlug(inspectedAt)}.json`);
  setStage("stdin-password");
  password = await readOwnerPassword();
  setStage("tls-ca");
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
  password = null;

  let client: PoolClient | null = null;
  const shutdown = async () => {
    try { client?.release(); } catch { /* already released */ }
    client = null;
    await endPoolBounded(pool);
  };
  const onStop = () => {
    console.error(`catalog inspection interrupted during stage: ${currentStage}`);
    void shutdown().finally(() => process.exit(1));
  };
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);

  try {
    setStage("database-connect");
    const pendingConnect = pool.connect();
    try {
      client = await withTimeout(pendingConnect, TIMEOUT_MS, "database connection");
    } catch (error) {
      void pendingConnect.then((lateClient) => lateClient.release()).catch(() => undefined);
      throw error;
    }

    setStage("tls-inspect");
    const tls = inspectTls(client);
    setStage("session-read-only");
    await withTimeout(client.query("set session characteristics as transaction read only"), TIMEOUT_MS, "session read-only");
    await withTimeout(client.query("begin transaction read only"), TIMEOUT_MS, "begin read only");

    setStage("session-identity");
    const identity = await withTimeout(client.query<{
      current_user: string;
      session_user: string;
      database_name: string;
      server_version: string;
      server_version_num: string;
      transaction_read_only: string;
      default_transaction_read_only: string;
    }>(SESSION_IDENTITY_SQL), TIMEOUT_MS, "session identity");
    const session = identity.rows[0];
    if (!session) fail("identity query returned no row");
    if (session.current_user !== EXPECTED_ROLE || session.session_user !== EXPECTED_ROLE) {
      fail("session identity is not canonical_scoring_read");
    }
    if (session.database_name !== EXPECTED_DATABASE) fail("database is not postgres");
    if (session.transaction_read_only !== "on") fail("session is not read-only");
    if (session.default_transaction_read_only !== "on") fail("default_transaction_read_only is not on");

    const inaccessible: InaccessibleCatalog[] = [];
    setStage("catalog-schema");
    const schemaRows = await queryOrRecord<{ nspname: string }>(client, "publicSchema", PUBLIC_SCHEMA_SQL, [], inaccessible);
    setStage("catalog-tables");
    const tables = await queryOrRecord<TableRow>(client, "tables", MARKET_TABLES_SQL, [], inaccessible);
    setStage("catalog-columns");
    const columns = await queryOrRecord<ColumnRow>(client, "columns", MARKET_COLUMNS_SQL, [], inaccessible);
    setStage("catalog-policies");
    const policyRows = await queryOrRecord<Omit<PolicyRow, "roles">>(client, "policies", MARKET_POLICIES_SQL, [], inaccessible);
    const policies: PolicyRow[] | null = policyRows
      ? await Promise.all(policyRows.map(async (policy) => {
        const oids = normalizePolicyRoleOids(policy.role_oids);
        const roles = oids.includes(0)
          ? ["PUBLIC", ...((await queryOrRecord<{ rolname: string }>(client, "policies", POLICY_ROLES_SQL, [oids.filter((oid) => oid !== 0)], inaccessible)) ?? []).map((row) => row.rolname)]
          : ((await queryOrRecord<{ rolname: string }>(client, "policies", POLICY_ROLES_SQL, [oids], inaccessible)) ?? []).map((row) => row.rolname);
        return { ...policy, roles };
      }))
      : null;
    setStage("catalog-roles");
    const roleExistsRows = await queryOrRecord<{
      canonical_scoring_read_exists: boolean;
      market_data_scoring_read_exists: boolean;
    }>(client, "roleExists", ROLE_EXISTS_SQL, [], inaccessible);
    const roles = await queryOrRecord<RoleRow>(client, "roleAttributes", ROLE_ATTRIBUTES_SQL, [], inaccessible);
    const memberships = await queryOrRecord<MembershipRow>(client, "roleMemberships", ROLE_MEMBERSHIPS_SQL, [], inaccessible);
    setStage("catalog-privileges");
    const currentUserTablePrivileges = await queryOrRecord<PrivilegeRow>(
      client,
      "currentUserTablePrivileges",
      CURRENT_USER_TABLE_PRIVILEGE_SQL,
      [MARKET_TABLES],
      inaccessible,
    );
    const namedRoles = ["canonical_scoring_read"];
    if (roleExistsRows?.[0]?.market_data_scoring_read_exists) namedRoles.push("market_data_scoring_read");
    const namedRoleTablePrivileges = await queryOrRecord<PrivilegeRow>(
      client,
      "namedRoleTablePrivileges",
      TABLE_PRIVILEGE_SQL,
      [namedRoles, MARKET_TABLES],
      inaccessible,
    );
    const schemaPrivilegeRows = await queryOrRecord<Record<string, boolean>>(
      client,
      "schemaPrivileges",
      SCHEMA_PRIVILEGE_SQL,
      [],
      inaccessible,
    );

    await withTimeout(client.query("rollback"), TIMEOUT_MS, "rollback read-only transaction");

    const snapshot: CatalogSnapshot = {
      session,
      publicSchemaExists: schemaRows ? schemaRows.length === 1 : null,
      tables,
      columns,
      policies,
      roles,
      memberships,
      roleExists: roleExistsRows?.[0] ?? null,
      currentUserTablePrivileges,
      namedRoleTablePrivileges,
      schemaPrivileges: schemaPrivilegeRows?.[0] ?? null,
      inaccessible,
    };
    const evaluation = evaluateCatalogInspection(snapshot);
    const report = {
      version: "phase12-market-data-catalog-inspection-1",
      inspectedAt: inspectedAt.toISOString(),
      result: evaluation.result,
      productionStateChanged: false,
      marketTableContentsRead: false,
      project: {
        name: "assetscore-prod",
        projectRef: "egmjrygfanjnsfldzmsy",
        database: session.database_name,
        postgresVersion: session.server_version,
        postgresVersionNum: session.server_version_num,
        publicSchemaExists: snapshot.publicSchemaExists,
      },
      connection: {
        host: EXPECTED_HOST,
        port: EXPECTED_PORT,
        user: EXPECTED_USER,
        currentUser: session.current_user,
        sessionUser: session.session_user,
        transactionReadOnly: session.transaction_read_only,
        defaultTransactionReadOnly: session.default_transaction_read_only,
        tls,
      },
      tables: evaluation.tableResults,
      policies: snapshot.policies,
      roles: snapshot.roles,
      memberships: snapshot.memberships,
      privileges: {
        currentUserMarketTables: snapshot.currentUserTablePrivileges,
        namedRoles: snapshot.namedRoleTablePrivileges,
        schema: snapshot.schemaPrivileges,
        canonicalScoringReadMarketSelect: evaluation.canonicalScoringReadMarketSelect,
      },
      preparedProposalCompatibility: {
        compatible: evaluation.proposalCompatible,
        roleNameStatus: evaluation.roleNameStatus,
        unexpectedPolicies: evaluation.unexpectedPolicies,
      },
      inaccessibleCatalog: evaluation.inaccessibleCatalog,
      discrepancies: evaluation.discrepancies,
      prohibitedActions: {
        createOrAlterRole: false,
        grantOrRevoke: false,
        createAlterOrDropPolicy: false,
        tableOrSchemaChanges: false,
        productionWrites: false,
        marketTableContentsRead: false,
        proposalSqlExecuted: false,
        rollbackSqlExecuted: false,
        credentialPersisted: false,
        usedServiceRole: false,
        usedPostgres: false,
        usedSecTickerIngest: false,
        canonicalScoringReadChanged: false,
        marketDataScoringReadChanged: false,
      },
    };
    setStage("report");
    const sha256 = writeReport(reportPath, report);
    console.log(JSON.stringify({
      result: report.result,
      reportPath,
      sha256,
      discrepancies: report.discrepancies,
    }, null, 2));
    if (report.result !== "PASS") process.exitCode = 1;
  } catch (error) {
    const message = redact(error instanceof Error ? error.message : String(error));
    const sha256 = writeReport(reportPath, {
      version: "phase12-market-data-catalog-inspection-1",
      inspectedAt: inspectedAt.toISOString(),
      result: "BLOCKED",
      blockedReason: message,
      stage: currentStage,
      productionStateChanged: false,
      marketTableContentsRead: false,
      prohibitedActions: {
        productionWrites: false,
        usedServiceRole: false,
        usedPostgres: false,
        usedSecTickerIngest: false,
        proposalSqlExecuted: false,
        rollbackSqlExecuted: false,
      },
    });
    console.error(JSON.stringify({ result: "BLOCKED", reportPath, sha256, blockedReason: message }, null, 2));
    throw error;
  } finally {
    password = null;
    process.off("SIGINT", onStop);
    process.off("SIGTERM", onStop);
    try {
      await shutdown();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(redact(message));
      process.exit(1);
    }
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`catalog inspection failed during stage: ${currentStage}`);
  console.error(redact(message));
  process.exit(1);
});
