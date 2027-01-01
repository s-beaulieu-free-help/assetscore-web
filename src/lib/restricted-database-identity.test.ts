import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createDatabaseEvidenceStore } from "./canonical-evidence-database";
import {
  EVIDENCE_READ_ROLE,
  createEvidenceQueryClientFromPool,
} from "./canonical-evidence-query-client";
import { createMarketDataValidatedStore } from "./market-data-store";
import {
  MARKET_DATA_READ_ROLE,
  createMarketDataQueryClientFromPool,
} from "./market-data-query-client";
import {
  RESTRICTED_DATABASE_IDENTITY_SQL,
  type RestrictedDatabaseIdentityRow,
  type RestrictedDatabasePool,
} from "./restricted-database-identity";
import { createProductionValidatedStore } from "./validated-snapshot";

const ROOT = process.cwd();
const APPLICATION_SQL = "select ticker from public.latest_prices where ticker = $1";

type RecordedQuery = { sql: string; params: unknown[] };

function identityRow(overrides: RestrictedDatabaseIdentityRow = {}): RestrictedDatabaseIdentityRow {
  return {
    current_user: EVIDENCE_READ_ROLE,
    current_database: "postgres",
    transaction_read_only: "on",
    ...overrides,
  };
}

function mockPool(options: {
  identity?: RestrictedDatabaseIdentityRow | RestrictedDatabaseIdentityRow[];
  identityError?: Error;
  applicationRows?: unknown[];
}) {
  const queries: RecordedQuery[] = [];
  const released: Array<Error | boolean | undefined> = [];
  let checkout = 0;
  const pool: RestrictedDatabasePool = {
    async connect() {
      const index = checkout;
      checkout += 1;
      return {
        async query(sql: string, params: unknown[] = []) {
          queries.push({ sql, params });
          if (sql === RESTRICTED_DATABASE_IDENTITY_SQL) {
            if (options.identityError) throw options.identityError;
            const identity = Array.isArray(options.identity)
              ? options.identity[index] ?? options.identity[options.identity.length - 1]
              : options.identity ?? identityRow();
            return { rows: identity ? [identity] : [] };
          }
          return { rows: options.applicationRows ?? [{ ticker: "AAPL" }] };
        },
        release(err) {
          released.push(err);
        },
      };
    },
  };
  return { pool, queries, released };
}

function applicationQueries(queries: RecordedQuery[]) {
  return queries.filter((query) => query.sql !== RESTRICTED_DATABASE_IDENTITY_SQL);
}

describe("restricted database session identity", { concurrency: false }, () => {
  it("accepts the canonical scoring-read session identity", async () => {
    const mock = mockPool({
      identity: identityRow({ current_user: EVIDENCE_READ_ROLE }),
      applicationRows: [{ issuer_cik: "0000320193" }],
    });
    const client = createEvidenceQueryClientFromPool(mock.pool);
    const rows = await client.query<{ issuer_cik: string }>(APPLICATION_SQL, ["AAPL"]);
    assert.deepEqual(rows, [{ issuer_cik: "0000320193" }]);
    assert.equal(mock.queries[0]?.sql, RESTRICTED_DATABASE_IDENTITY_SQL);
    assert.equal(mock.queries[1]?.sql, APPLICATION_SQL);
    assert.deepEqual(mock.released, [false]);
  });

  it("rejects an unexpected canonical session identity", async () => {
    const mock = mockPool({
      identity: identityRow({ current_user: "service_role" }),
    });
    const client = createEvidenceQueryClientFromPool(mock.pool);
    await assert.rejects(
      () => client.query(APPLICATION_SQL, ["AAPL"]),
      /canonical evidence database session identity was rejected/,
    );
    assert.deepEqual(applicationQueries(mock.queries), []);
    assert.deepEqual(mock.released, [true]);
  });

  it("accepts the market-data scoring-read session identity", async () => {
    const mock = mockPool({
      identity: identityRow({ current_user: MARKET_DATA_READ_ROLE }),
    });
    const client = createMarketDataQueryClientFromPool(mock.pool);
    const rows = await client.query<{ ticker: string }>(APPLICATION_SQL, ["AAPL"]);
    assert.deepEqual(rows, [{ ticker: "AAPL" }]);
    assert.equal(mock.queries[0]?.sql, RESTRICTED_DATABASE_IDENTITY_SQL);
    assert.equal(mock.queries[1]?.sql, APPLICATION_SQL);
  });

  it("rejects an unexpected market-data session identity", async () => {
    const mock = mockPool({
      identity: identityRow({ current_user: "canonical_scoring_read" }),
    });
    const client = createMarketDataQueryClientFromPool(mock.pool);
    await assert.rejects(
      () => client.query(APPLICATION_SQL, ["AAPL"]),
      /market-data database session identity was rejected/,
    );
    assert.deepEqual(applicationQueries(mock.queries), []);
  });

  it("rejects the wrong database for both adapters", async () => {
    const canonical = mockPool({
      identity: identityRow({ current_user: EVIDENCE_READ_ROLE, current_database: "template1" }),
    });
    await assert.rejects(
      () => createEvidenceQueryClientFromPool(canonical.pool).query(APPLICATION_SQL),
      /canonical evidence database session identity was rejected/,
    );
    assert.deepEqual(applicationQueries(canonical.queries), []);

    const market = mockPool({
      identity: identityRow({ current_user: MARKET_DATA_READ_ROLE, current_database: "template1" }),
    });
    await assert.rejects(
      () => createMarketDataQueryClientFromPool(market.pool).query(APPLICATION_SQL),
      /market-data database session identity was rejected/,
    );
    assert.deepEqual(applicationQueries(market.queries), []);
  });

  it("rejects a read-write session for both adapters", async () => {
    const canonical = mockPool({
      identity: identityRow({ current_user: EVIDENCE_READ_ROLE, transaction_read_only: "off" }),
    });
    await assert.rejects(
      () => createEvidenceQueryClientFromPool(canonical.pool).query(APPLICATION_SQL),
      /canonical evidence database session identity was rejected/,
    );
    assert.deepEqual(applicationQueries(canonical.queries), []);

    const market = mockPool({
      identity: identityRow({ current_user: MARKET_DATA_READ_ROLE, transaction_read_only: "off" }),
    });
    await assert.rejects(
      () => createMarketDataQueryClientFromPool(market.pool).query(APPLICATION_SQL),
      /market-data database session identity was rejected/,
    );
    assert.deepEqual(applicationQueries(market.queries), []);
  });

  it("rejects an identity-query failure without leaking connection details", async () => {
    const leaked = new Error("connect failed postgresql://canonical_scoring_read:super-secret@db.example:5432/postgres");
    const canonical = mockPool({ identityError: leaked });
    await assert.rejects(
      () => createEvidenceQueryClientFromPool(canonical.pool).query(APPLICATION_SQL),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.match(message, /canonical evidence database identity query failed/);
        assert.doesNotMatch(message, /super-secret|postgresql:\/\/|canonical_scoring_read:/);
        return true;
      },
    );
    assert.deepEqual(applicationQueries(canonical.queries), []);

    const market = mockPool({
      identityError: new Error("password=super-secret postgresql://market_data_scoring_read:super-secret@db.example:5432/postgres"),
    });
    await assert.rejects(
      () => createMarketDataQueryClientFromPool(market.pool).query(APPLICATION_SQL),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.match(message, /market-data database identity query failed/);
        assert.doesNotMatch(message, /super-secret|postgresql:\/\//);
        return true;
      },
    );
    assert.deepEqual(applicationQueries(market.queries), []);
  });

  it("cannot execute application queries before identity verification", async () => {
    const mock = mockPool({
      identity: [
        identityRow({ current_user: EVIDENCE_READ_ROLE }),
        identityRow({ current_user: "postgres" }),
      ],
    });
    const client = createEvidenceQueryClientFromPool(mock.pool);
    await client.query(APPLICATION_SQL, ["AAPL"]);
    await assert.rejects(
      () => client.query(APPLICATION_SQL, ["MSFT"]),
      /canonical evidence database session identity was rejected/,
    );
    assert.equal(mock.queries[0]?.sql, RESTRICTED_DATABASE_IDENTITY_SQL);
    assert.equal(mock.queries[1]?.sql, APPLICATION_SQL);
    assert.equal(mock.queries[2]?.sql, RESTRICTED_DATABASE_IDENTITY_SQL);
    assert.equal(applicationQueries(mock.queries).length, 1);
  });

  it("does not fall back to service-role or legacy scoring after identity failure", async () => {
    const canonical = mockPool({
      identity: identityRow({ current_user: "postgres" }),
    });
    const evidenceStore = createDatabaseEvidenceStore(createEvidenceQueryClientFromPool(canonical.pool));
    await evidenceStore.preloadScoringEvidence("0000320193", "AAPL");
    const companyfacts = evidenceStore.readCompanyfacts("0000320193");
    assert.equal(companyfacts.status, "store_failure");
    assert.deepEqual(applicationQueries(canonical.queries), []);

    const market = mockPool({
      identity: identityRow({ current_user: "service_role" }),
    });
    const marketStore = createMarketDataValidatedStore(createMarketDataQueryClientFromPool(market.pool));
    await assert.rejects(() => marketStore.getLatestPrice("AAPL"), /Validated latest price query failed/);
    assert.deepEqual(applicationQueries(market.queries), []);

    const evidenceClient = readFileSync(path.join(ROOT, "src", "lib", "canonical-evidence-query-client.ts"), "utf8");
    const marketClient = readFileSync(path.join(ROOT, "src", "lib", "market-data-query-client.ts"), "utf8");
    const identity = readFileSync(path.join(ROOT, "src", "lib", "restricted-database-identity.ts"), "utf8");
    const productionStore = readFileSync(path.join(ROOT, "src", "lib", "validated-snapshot.ts"), "utf8");
    assert.match(evidenceClient, /createVerifiedPoolQueryClient/);
    assert.match(marketClient, /createVerifiedPoolQueryClient/);
    assert.match(identity, /current_user/);
    assert.match(identity, /transaction_read_only/);
    assert.doesNotMatch(evidenceClient, /SUPABASE_SERVICE_ROLE_KEY|createSupabaseValidatedStore/);
    assert.doesNotMatch(marketClient, /SUPABASE_SERVICE_ROLE_KEY|createSupabaseValidatedStore/);
    assert.doesNotMatch(identity, /SUPABASE_SERVICE_ROLE_KEY|createSupabaseValidatedStore/);
    assert.match(productionStore, /if \(!kind\) return createSupabaseValidatedStore\(\)/);
    assert.throws(
      () => createProductionValidatedStore({
        NODE_ENV: "test",
        ASSETSCORE_MARKET_DATA_ADAPTER: "database",
        SUPABASE_SERVICE_ROLE_KEY: "should-not-be-used",
      }),
      /ASSETSCORE_MARKET_DATA_DATABASE_URL/,
    );
  });
});
