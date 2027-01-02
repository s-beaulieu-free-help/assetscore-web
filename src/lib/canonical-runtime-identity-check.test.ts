import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { GET, POST } from "../app/api/internal/canonical-identity-check/route";
import {
  CANONICAL_RUNTIME_IDENTITY_CHECK_SQL,
  resetCanonicalRuntimeIdentityCheckLimitForTests,
  runCanonicalRuntimeIdentityCheck,
} from "./canonical-runtime-identity-check";
import { authorizeCanonicalRuntimeIdentityCheck } from "./canonical-runtime-identity-gate";
import { createEvidenceQueryClientFromPool, EVIDENCE_READ_ROLE } from "./canonical-evidence-query-client";
import { resolveAuthoritativeIssuerCik } from "./issuer-cik-map";
import {
  RESTRICTED_DATABASE_IDENTITY_SQL,
  RESTRICTED_DATABASE_READ_ONLY_SQL,
  type RestrictedDatabaseIdentityRow,
  type RestrictedDatabasePool,
} from "./restricted-database-identity";

const ROOT = process.cwd();
const DIAGNOSTIC_HOST = "diagnostic.example.vercel.app";
const FORBIDDEN_IMPORTS = [
  "market-data-query-client",
  "market-data-store",
  "curated-quote-refresh",
  "stock-snapshot",
  "validated-snapshot",
  "on-demand-pipeline",
  "on-demand-page",
  "canonical-stored-data",
  "publish-top-rated",
  "ranking",
  "portfolio",
  "ingest",
];

type RecordedQuery = { sql: string; params: unknown[]; clientId: number };

function identityRow(overrides: RestrictedDatabaseIdentityRow = {}): RestrictedDatabaseIdentityRow {
  return {
    current_user: EVIDENCE_READ_ROLE,
    current_database: "postgres",
    transaction_read_only: "on",
    ...overrides,
  };
}

function mockPool(options: {
  identity?: RestrictedDatabaseIdentityRow;
  applicationRows?: unknown[];
  connectDelayMs?: number;
  queryError?: Error;
} = {}) {
  const queries: RecordedQuery[] = [];
  let checkout = 0;
  let ended = 0;
  const pool: RestrictedDatabasePool & { end: () => Promise<void> } = {
    async connect() {
      checkout += 1;
      if (options.connectDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.connectDelayMs));
      }
      const clientId = checkout;
      return {
        async query(sql: string, params: unknown[] = []) {
          queries.push({ sql, params, clientId });
          if (sql === RESTRICTED_DATABASE_READ_ONLY_SQL) return { rows: [] };
          if (sql === RESTRICTED_DATABASE_IDENTITY_SQL) {
            return { rows: [options.identity ?? identityRow()] };
          }
          if (options.queryError) throw options.queryError;
          return { rows: options.applicationRows ?? [{ issuer_cik: "0000320193" }] };
        },
        release() {},
      };
    },
    async end() {
      ended += 1;
    },
  };
  return {
    pool,
    queries,
    checkoutCount: () => checkout,
    endedCount: () => ended,
  };
}

function authorizedEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "test",
    VERCEL_ENV: "production",
    VERCEL_URL: DIAGNOSTIC_HOST,
    ASSETSCORE_EVIDENCE_ADAPTER: "database",
    ...overrides,
  } as NodeJS.ProcessEnv;
}

function diagnosticRequest(options: {
  method?: string;
  host?: string;
  urlHost?: string;
} = {}) {
  const urlHost = options.urlHost ?? DIAGNOSTIC_HOST;
  const host = options.host ?? urlHost;
  return new Request(`https://${urlHost}/api/internal/canonical-identity-check`, {
    method: options.method ?? "POST",
    headers: { host },
  });
}

function source(relativePath: string) {
  return readFileSync(path.join(ROOT, relativePath), "utf8");
}

const ENV_KEYS = [
  "VERCEL_ENV",
  "VERCEL_URL",
  "ASSETSCORE_EVIDENCE_ADAPTER",
  "ASSETSCORE_MARKET_DATA_ADAPTER",
  "ASSETSCORE_EVIDENCE_DATABASE_URL",
] as const;

const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
  resetCanonicalRuntimeIdentityCheckLimitForTests();
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("canonical runtime identity diagnostic gate", { concurrency: false }, () => {
  it("rejects unauthorized requests before any database connection is opened", async () => {
    const mock = mockPool();
    const sessionCreated = 0;
    const unauthorized = [
      diagnosticRequest({ method: "GET" }),
      diagnosticRequest({ urlHost: "assetscore.net", host: "assetscore.net" }),
      diagnosticRequest({ host: "assetscore.net" }),
      diagnosticRequest({ urlHost: DIAGNOSTIC_HOST, host: "other.example.vercel.app" }),
    ];

    for (const request of unauthorized) {
      assert.equal(authorizeCanonicalRuntimeIdentityCheck(request, authorizedEnv()).authorized, false);
    }
    assert.equal(
      authorizeCanonicalRuntimeIdentityCheck(diagnosticRequest(), authorizedEnv({ VERCEL_ENV: "preview" })).authorized,
      false,
    );
    assert.equal(
      authorizeCanonicalRuntimeIdentityCheck(
        diagnosticRequest(),
        authorizedEnv({ ASSETSCORE_MARKET_DATA_ADAPTER: "database" }),
      ).authorized,
      false,
    );
    assert.equal(
      authorizeCanonicalRuntimeIdentityCheck(
        diagnosticRequest(),
        authorizedEnv({ ASSETSCORE_EVIDENCE_ADAPTER: "filesystem" }),
      ).authorized,
      false,
    );

    process.env.VERCEL_ENV = "production";
    process.env.VERCEL_URL = DIAGNOSTIC_HOST;
    process.env.ASSETSCORE_EVIDENCE_ADAPTER = "database";
    delete process.env.ASSETSCORE_MARKET_DATA_ADAPTER;
    delete process.env.ASSETSCORE_EVIDENCE_DATABASE_URL;

    const response = await POST(diagnosticRequest({ urlHost: "assetscore.net", host: "assetscore.net" }));
    const body = await response.json();
    assert.equal(response.status, 404);
    assert.deepEqual(body, { ok: false });
    assert.equal(sessionCreated, 0);
    assert.equal(mock.checkoutCount(), 0);

    const getResponse = await GET();
    assert.equal(getResponse.status, 404);
    assert.deepEqual(await getResponse.json(), { ok: false });
  });

  it("authorizes only a production POST on the deployment host", () => {
    assert.equal(authorizeCanonicalRuntimeIdentityCheck(diagnosticRequest(), authorizedEnv()).authorized, true);
  });
});

describe("canonical runtime identity diagnostic execution", { concurrency: false }, () => {
  it("uses the canonical adapter and verifies identity on the same client before the SELECT", async () => {
    const mock = mockPool();
    const cik = resolveAuthoritativeIssuerCik("AAPL");
    assert.equal(cik, "0000320193");

    const result = await runCanonicalRuntimeIdentityCheck({
      env: authorizedEnv(),
      createSession: () => ({
        client: createEvidenceQueryClientFromPool(mock.pool),
        close: () => mock.pool.end(),
      }),
    });

    assert.deepEqual(result, { ok: true, limited: false });
    assert.equal(mock.checkoutCount(), 1);
    assert.equal(mock.queries[0]?.sql, RESTRICTED_DATABASE_READ_ONLY_SQL);
    assert.equal(mock.queries[1]?.sql, RESTRICTED_DATABASE_IDENTITY_SQL);
    assert.equal(mock.queries[2]?.sql, CANONICAL_RUNTIME_IDENTITY_CHECK_SQL);
    assert.deepEqual(mock.queries[2]?.params, ["0000320193"]);
    assert.equal(mock.queries[0]?.clientId, mock.queries[1]?.clientId);
    assert.equal(mock.queries[1]?.clientId, mock.queries[2]?.clientId);
    assert.equal(mock.queries.length, 3);
    assert.equal(mock.endedCount(), 1);
  });

  it("executes only the approved read-only query", async () => {
    const mock = mockPool({ applicationRows: [] });
    const result = await runCanonicalRuntimeIdentityCheck({
      createSession: () => ({
        client: createEvidenceQueryClientFromPool(mock.pool),
        close: () => mock.pool.end(),
      }),
    });
    assert.equal(result.ok, true);
    const application = mock.queries.filter((query) => (
      query.sql !== RESTRICTED_DATABASE_IDENTITY_SQL &&
      query.sql !== RESTRICTED_DATABASE_READ_ONLY_SQL
    ));
    assert.equal(application.length, 1);
    assert.equal(application[0]?.sql, CANONICAL_RUNTIME_IDENTITY_CHECK_SQL);
    assert.match(application[0]?.sql ?? "", /^select issuer_cik\s+from public\.sec_companyfacts_raw\s+where issuer_cik = \$1\s+limit 1$/);
    assert.doesNotMatch(application[0]?.sql ?? "", /insert|update|delete|raw_payload|latest_prices/i);
  });

  it("prevents concurrent and repeated invocations from exceeding the one-invocation limit", async () => {
    const mock = mockPool({ connectDelayMs: 25 });
    const createSession = () => ({
      client: createEvidenceQueryClientFromPool(mock.pool),
      close: () => mock.pool.end(),
    });

    const [first, second] = await Promise.all([
      runCanonicalRuntimeIdentityCheck({ createSession }),
      runCanonicalRuntimeIdentityCheck({ createSession }),
    ]);
    const third = await runCanonicalRuntimeIdentityCheck({ createSession });

    const outcomes = [first, second];
    assert.equal(outcomes.filter((result) => result.ok).length, 1);
    assert.equal(outcomes.filter((result) => result.limited).length, 1);
    assert.deepEqual(third, { ok: false, limited: true });
    assert.equal(mock.checkoutCount(), 1);
  });

  it("fails closed on identity rejection and query errors without leaking details", async () => {
    const rejected = mockPool({
      identity: identityRow({ current_user: "postgres" }),
    });
    const rejectedResult = await runCanonicalRuntimeIdentityCheck({
      createSession: () => ({
        client: createEvidenceQueryClientFromPool(rejected.pool),
        close: () => rejected.pool.end(),
      }),
    });
    assert.deepEqual(rejectedResult, { ok: false, limited: false });
    assert.equal(rejected.queries.some((query) => query.sql === CANONICAL_RUNTIME_IDENTITY_CHECK_SQL), false);

    resetCanonicalRuntimeIdentityCheckLimitForTests();
    const failed = mockPool({ queryError: new Error("postgresql://secret@db.example/postgres boom") });
    const failedResult = await runCanonicalRuntimeIdentityCheck({
      createSession: () => ({
        client: createEvidenceQueryClientFromPool(failed.pool),
        close: () => failed.pool.end(),
      }),
    });
    assert.deepEqual(failedResult, { ok: false, limited: false });
    assert.equal(JSON.stringify(failedResult).includes("secret"), false);
    assert.equal(JSON.stringify(failedResult).includes("postgres"), false);
  });
});

describe("canonical runtime identity diagnostic isolation", { concurrency: false }, () => {
  it("does not import market-data or write-capable workflows", () => {
    const files = [
      "src/app/api/internal/canonical-identity-check/route.ts",
      "src/lib/canonical-runtime-identity-gate.ts",
      "src/lib/canonical-runtime-identity-check.ts",
    ];
    for (const file of files) {
      const text = source(file);
      for (const forbidden of FORBIDDEN_IMPORTS) {
        assert.equal(text.includes(forbidden), false, `${file} imports ${forbidden}`);
      }
      assert.doesNotMatch(text, /SUPABASE_SERVICE_ROLE_KEY|VERCEL_AUTOMATION_BYPASS|x-vercel-protection-bypass/);
    }

    const route = source("src/app/api/internal/canonical-identity-check/route.ts");
    assert.match(route, /authorizeCanonicalRuntimeIdentityCheck/);
    assert.match(route, /await import\("@\/lib\/canonical-runtime-identity-check"\)/);
    assert.doesNotMatch(route, /from "@\/lib\/canonical-runtime-identity-check"/);
    assert.doesNotMatch(route, /from "pg"|canonical-evidence-query-client/);

    const check = source("src/lib/canonical-runtime-identity-check.ts");
    assert.match(check, /createEvidenceQueryClientFromPool/);
    assert.match(check, /evidenceDatabasePoolConfig/);
    assert.match(check, /CANONICAL_RUNTIME_IDENTITY_CHECK_SQL/);
    assert.doesNotMatch(check, /createMarketDataQueryClientFromPool|refreshProductionCuratedQuote|preloadCanonicalScoringEvidence/);

    const market = source("src/lib/market-data-query-client.ts");
    assert.doesNotMatch(market, /canonical-runtime-identity-check|canonical_identity_verification/);
  });

  it("returns only a generic HTTP body", async () => {
    process.env.VERCEL_ENV = "preview";
    const response = await POST(diagnosticRequest());
    const body = await response.json() as Record<string, unknown>;
    assert.deepEqual(Object.keys(body), ["ok"]);
    assert.equal(body.ok, false);
    assert.equal("current_user" in body, false);
    assert.equal("error" in body, false);
    assert.equal(JSON.stringify(body).includes("canonical_scoring_read"), false);
  });
});
