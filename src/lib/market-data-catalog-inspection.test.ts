import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  CURRENT_USER_TABLE_PRIVILEGE_SQL,
  MARKET_COLUMNS_SQL,
  MARKET_POLICIES_SQL,
  MARKET_TABLES,
  MARKET_TABLES_SQL,
  evaluateCatalogInspection,
  type CatalogSnapshot,
} from "./market-data-catalog-inspection";

const RUNNER = readFileSync(path.join(process.cwd(), "scripts", "run-market-data-catalog-inspection.ts"), "utf8");
const OWNER = readFileSync(path.join(process.cwd(), "scripts", "owner-market-data-catalog-inspection.ps1"), "utf8");

const BOOTSTRAP = `
  create role canonical_scoring_read nologin noinherit;
  create table public.latest_prices (
    ticker text primary key,
    trading_date date not null,
    close numeric not null,
    currency text,
    exchange text,
    retrieved_at timestamptz not null,
    validation_status text not null
  );
  create table public.normalized_price_bars (
    ticker text not null,
    trading_date date not null,
    high numeric,
    low numeric,
    close numeric,
    normalization_version text not null,
    validation_status text not null,
    primary key (ticker, trading_date, normalization_version)
  );
  create table public.corporate_actions (
    ticker text not null,
    action_date date not null,
    factor numeric,
    primary key (ticker, action_date)
  );
  create table public.normalization_decisions (
    ticker text not null,
    published_date date not null,
    action text not null,
    normalization_version text not null
  );
  alter table public.latest_prices enable row level security;
  alter table public.normalized_price_bars enable row level security;
  alter table public.corporate_actions enable row level security;
  alter table public.normalization_decisions enable row level security;
`;

describe("market-data catalog inspection", { concurrency: false }, () => {
  it("keeps the inspector catalog-only, password-safe, and limited to canonical_scoring_read", () => {
    assert.match(RUNNER, /canonical_scoring_read\.egmjrygfanjnsfldzmsy/);
    assert.match(RUNNER, /rejectUnauthorized: true/);
    assert.match(RUNNER, /transaction read only/);
    assert.match(RUNNER, /max: 1/);
    assert.doesNotMatch(RUNNER, /from public\.latest_prices/);
    assert.doesNotMatch(RUNNER, /from public\.normalized_price_bars/);
    assert.doesNotMatch(RUNNER, /from public\.corporate_actions/);
    assert.doesNotMatch(RUNNER, /from public\.normalization_decisions/);
    assert.doesNotMatch(RUNNER, /market-data-scoring-read-role-proposal\.sql/);
    assert.doesNotMatch(RUNNER, /SUPABASE_SERVICE_ROLE_KEY/);
    assert.match(OWNER, /Read-Host 'Enter the existing canonical_scoring_read password' -AsSecureString/);
    assert.match(OWNER, /IsInputRedirected/);
    assert.doesNotMatch(OWNER, /PGPASSWORD\s*=/);
  });

  it("reads table, column, RLS, and policy catalog data without market-table SELECT", async () => {
    const db = new PGlite();
    await db.exec(BOOTSTRAP);
    await db.exec("set role canonical_scoring_read");
    const privileges = await db.query<{ table_name: string; can_select: boolean | null }>(
      CURRENT_USER_TABLE_PRIVILEGE_SQL,
      [MARKET_TABLES],
    );
    assert.equal(privileges.rows.every((row) => row.can_select === false), true);
    await assert.rejects(() => db.query("select close from public.latest_prices"), /permission denied/);
    const tables = await db.query<{ table_name: string; rls_enabled: boolean; rls_forced: boolean }>(MARKET_TABLES_SQL);
    const columns = await db.query<{ table_name: string; column_name: string }>(MARKET_COLUMNS_SQL);
    const policies = await db.query(MARKET_POLICIES_SQL);
    assert.equal(tables.rows.length, 4);
    assert.equal(tables.rows.every((row) => row.rls_enabled && !row.rls_forced), true);
    assert.equal(columns.rows.some((row) => row.table_name === "latest_prices" && row.column_name === "retrieved_at"), true);
    assert.equal(policies.rows.length, 0);
    await db.close();
  });

  it("blocks when RLS is forced or canonical_scoring_read can select a market table", () => {
    const base: CatalogSnapshot = {
      session: {
        current_user: "canonical_scoring_read",
        session_user: "canonical_scoring_read",
        database_name: "postgres",
        server_version: "17.12",
        server_version_num: "170012",
        transaction_read_only: "on",
        default_transaction_read_only: "on",
      },
      publicSchemaExists: true,
      tables: MARKET_TABLES.map((table) => ({
        table_name: table,
        relkind: "r",
        owner: "postgres",
        rls_enabled: true,
        rls_forced: false,
        relacl: null,
      })),
      columns: [
        ...["ticker", "trading_date", "close", "currency", "exchange", "validation_status", "retrieved_at"].map((column_name, index) => ({
          table_name: "latest_prices",
          column_name,
          data_type: "text",
          not_null: true,
          ordinal_position: index + 1,
        })),
        ...["ticker", "trading_date", "high", "low", "close", "normalization_version", "validation_status"].map((column_name, index) => ({
          table_name: "normalized_price_bars",
          column_name,
          data_type: "text",
          not_null: true,
          ordinal_position: index + 1,
        })),
        ...["ticker", "action_date", "factor"].map((column_name, index) => ({
          table_name: "corporate_actions",
          column_name,
          data_type: "text",
          not_null: true,
          ordinal_position: index + 1,
        })),
        ...["ticker", "published_date", "action", "normalization_version"].map((column_name, index) => ({
          table_name: "normalization_decisions",
          column_name,
          data_type: "text",
          not_null: true,
          ordinal_position: index + 1,
        })),
      ],
      policies: [],
      roles: [{
        rolname: "canonical_scoring_read",
        rolcanlogin: true,
        rolinherit: false,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolbypassrls: false,
        rolreplication: false,
        rolconfig: ["default_transaction_read_only=on"],
      }],
      memberships: [],
      roleExists: {
        canonical_scoring_read_exists: true,
        market_data_scoring_read_exists: false,
      },
      currentUserTablePrivileges: MARKET_TABLES.map((table) => ({
        table_name: table,
        can_select: false,
        can_insert: false,
        can_update: false,
        can_delete: false,
      })),
      namedRoleTablePrivileges: [],
      schemaPrivileges: {},
      inaccessible: [],
    };
    assert.equal(evaluateCatalogInspection(base).result, "PASS");
    const forced = evaluateCatalogInspection({
      ...base,
      tables: base.tables!.map((row, index) => index === 0 ? { ...row, rls_forced: true } : row),
    });
    assert.equal(forced.result, "BLOCKED");
    const granted = evaluateCatalogInspection({
      ...base,
      currentUserTablePrivileges: base.currentUserTablePrivileges!.map((row, index) => index === 0 ? { ...row, can_select: true } : row),
    });
    assert.equal(granted.result, "BLOCKED");
  });

  it("allows the reverse postgres admin membership and still blocks privilege-broadening memberships", () => {
    const base: CatalogSnapshot = {
      session: {
        current_user: "canonical_scoring_read",
        session_user: "canonical_scoring_read",
        database_name: "postgres",
        server_version: "17.12",
        server_version_num: "170012",
        transaction_read_only: "on",
        default_transaction_read_only: "on",
      },
      publicSchemaExists: true,
      tables: MARKET_TABLES.map((table) => ({
        table_name: table,
        relkind: "r",
        owner: "postgres",
        rls_enabled: true,
        rls_forced: false,
        relacl: null,
      })),
      columns: [
        ...["ticker", "trading_date", "close", "currency", "exchange", "validation_status", "retrieved_at"].map((column_name, index) => ({
          table_name: "latest_prices",
          column_name,
          data_type: "text",
          not_null: true,
          ordinal_position: index + 1,
        })),
        ...["ticker", "trading_date", "high", "low", "close", "normalization_version", "validation_status"].map((column_name, index) => ({
          table_name: "normalized_price_bars",
          column_name,
          data_type: "text",
          not_null: true,
          ordinal_position: index + 1,
        })),
        ...["ticker", "action_date", "factor"].map((column_name, index) => ({
          table_name: "corporate_actions",
          column_name,
          data_type: "text",
          not_null: true,
          ordinal_position: index + 1,
        })),
        ...["ticker", "published_date", "action", "normalization_version"].map((column_name, index) => ({
          table_name: "normalization_decisions",
          column_name,
          data_type: "text",
          not_null: true,
          ordinal_position: index + 1,
        })),
      ],
      policies: [],
      roles: [{
        rolname: "canonical_scoring_read",
        rolcanlogin: true,
        rolinherit: false,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolbypassrls: false,
        rolreplication: false,
        rolconfig: ["default_transaction_read_only=on"],
      }],
      memberships: [{
        role_name: "canonical_scoring_read",
        member_name: "postgres",
        admin_option: true,
      }],
      roleExists: {
        canonical_scoring_read_exists: true,
        market_data_scoring_read_exists: false,
      },
      currentUserTablePrivileges: MARKET_TABLES.map((table) => ({
        table_name: table,
        can_select: false,
        can_insert: false,
        can_update: false,
        can_delete: false,
      })),
      namedRoleTablePrivileges: [],
      schemaPrivileges: {},
      inaccessible: [],
    };
    assert.equal(evaluateCatalogInspection(base).result, "PASS");
    const inherited = evaluateCatalogInspection({
      ...base,
      memberships: [{
        role_name: "postgres",
        member_name: "canonical_scoring_read",
        admin_option: false,
      }],
    });
    assert.equal(inherited.result, "BLOCKED");
    assert.match(inherited.discrepancies.join("\n"), /canonical_scoring_read has unexpected role memberships/);
    const grantedToAuthenticated = evaluateCatalogInspection({
      ...base,
      memberships: [{
        role_name: "canonical_scoring_read",
        member_name: "authenticated",
        admin_option: false,
      }],
    });
    assert.equal(grantedToAuthenticated.result, "BLOCKED");
    assert.match(grantedToAuthenticated.discrepancies.join("\n"), /canonical_scoring_read has unexpected role memberships/);
    const inheritRole = evaluateCatalogInspection({
      ...base,
      roles: base.roles!.map((role) => ({ ...role, rolinherit: true })),
    });
    assert.equal(inheritRole.result, "BLOCKED");
    assert.match(inheritRole.discrepancies.join("\n"), /canonical_scoring_read is not NOINHERIT/);
    const publicGrant = evaluateCatalogInspection({
      ...base,
      tables: base.tables!.map((row, index) => index === 0 ? { ...row, relacl: "{postgres=arwdDxtm/postgres,=r/postgres}" } : row),
    });
    assert.equal(publicGrant.result, "BLOCKED");
    assert.match(publicGrant.discrepancies.join("\n"), /unexplained grants/);
  });
});
