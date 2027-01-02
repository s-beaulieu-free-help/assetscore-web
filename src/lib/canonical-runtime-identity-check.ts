import { Pool } from "pg";
import {
  EVIDENCE_DATABASE_URL_ENV,
  createEvidenceQueryClientFromPool,
  evidenceDatabasePoolConfig,
} from "./canonical-evidence-query-client";
import type { EvidenceQueryClient } from "./canonical-evidence-database";
import { resolveAuthoritativeIssuerCik } from "./issuer-cik-map";
import type { RestrictedDatabasePool } from "./restricted-database-identity";

export const CANONICAL_RUNTIME_IDENTITY_CHECK_TICKER = "AAPL";
export const CANONICAL_RUNTIME_IDENTITY_CHECK_SQL =
  "select issuer_cik from public.sec_companyfacts_raw where issuer_cik = $1 limit 1";

export type CanonicalRuntimeIdentityCheckResult = {
  ok: boolean;
  limited: boolean;
};

type DiagnosticPool = RestrictedDatabasePool & {
  end: () => Promise<void>;
};

type DiagnosticSession = {
  client: EvidenceQueryClient;
  close: () => Promise<void>;
};

let invocationClaimed = false;

export function resetCanonicalRuntimeIdentityCheckLimitForTests() {
  invocationClaimed = false;
}

function claimInvocation() {
  if (invocationClaimed) return false;
  invocationClaimed = true;
  return true;
}

function createDefaultSession(env: NodeJS.ProcessEnv): DiagnosticSession {
  if (typeof window !== "undefined") {
    throw new Error("canonical runtime identity check is server-only");
  }
  const databaseUrl = env[EVIDENCE_DATABASE_URL_ENV];
  if (!databaseUrl || !databaseUrl.trim()) {
    throw new Error("canonical evidence database is unavailable");
  }
  const pool = new Pool(evidenceDatabasePoolConfig(databaseUrl, env)) as unknown as DiagnosticPool;
  return {
    client: createEvidenceQueryClientFromPool(pool),
    close: async () => {
      await pool.end();
    },
  };
}

export async function runCanonicalRuntimeIdentityCheck(options: {
  env?: NodeJS.ProcessEnv;
  createSession?: (env: NodeJS.ProcessEnv) => DiagnosticSession | Promise<DiagnosticSession>;
} = {}): Promise<CanonicalRuntimeIdentityCheckResult> {
  if (!claimInvocation()) {
    return { ok: false, limited: true };
  }

  const env = options.env ?? process.env;
  let session: DiagnosticSession | undefined;
  try {
    const issuerCik = resolveAuthoritativeIssuerCik(CANONICAL_RUNTIME_IDENTITY_CHECK_TICKER);
    if (!issuerCik) {
      return { ok: false, limited: false };
    }
    session = await (options.createSession ?? createDefaultSession)(env);
    await session.client.query(CANONICAL_RUNTIME_IDENTITY_CHECK_SQL, [issuerCik]);
    return { ok: true, limited: false };
  } catch {
    return { ok: false, limited: false };
  } finally {
    try {
      await session?.close();
    } catch {
      // Pool shutdown must not change the generic diagnostic result.
    }
  }
}
