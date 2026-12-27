import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import pg from "pg";
import { planPortfolioHistorySnapshot } from "./portfolio-history-job";

const MIGRATION = path.join(process.cwd(), "supabase", "migrations", "20261220100000_x532_portfolio_history_job.sql");
const USER_A = "11111111-1111-1111-1111-111111111111";
const USER_B = "22222222-2222-2222-2222-222222222222";
const PORTFOLIO_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const PORTFOLIO_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

let db: PGlite;
let server: PGLiteSocketServer;
let port = 0;
let admin: pg.Client;

async function freePort() {
  return await new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const chosen = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(chosen));
    });
    probe.on("error", reject);
  });
}

async function connectClient() {
  const client = new pg.Client({
    host: "127.0.0.1",
    port,
    user: "postgres",
    password: "postgres",
    database: "postgres",
  });
  client.on("error", () => undefined);
  await client.connect();
  await client.query("reset role");
  return client;
}

async function asRole(role: string, userId?: string) {
  const client = await connectClient();
  await client.query(`set role ${role}`);
  if (userId) await client.query("select set_config('app.user_id', $1, false)", [userId]);
  return client;
}

describe("X5.32 portfolio-history permissions and persistence", { concurrency: false }, () => {
  before(async () => {
    db = new PGlite();
    port = await freePort();
    server = new PGLiteSocketServer({ db, port, host: "127.0.0.1", maxConnections: 8 });
    await server.start();
    admin = await connectClient();
    await admin.query(`
      do $$ begin
        if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
        if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
        if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
      end $$;
      create table public.portfolios (
        id uuid primary key,
        user_id uuid not null,
        name text not null,
        is_public boolean not null default false
      );
      create table public.portfolio_stocks (
        id uuid primary key default gen_random_uuid(),
        portfolio_id uuid not null references public.portfolios (id) on delete cascade,
        ticker text not null,
        shares numeric
      );
      create table public.portfolio_history_days (
        portfolio_id uuid not null references public.portfolios (id) on delete cascade,
        snapshot_date date not null,
        currency text not null default 'USD',
        primary key (portfolio_id, snapshot_date)
      );
      create table public.portfolio_holding_history (
        portfolio_id uuid not null references public.portfolios (id) on delete cascade,
        snapshot_date date not null,
        ticker text not null,
        shares numeric not null check (shares > 0),
        close_price numeric,
        price_date date,
        market_value numeric,
        allocation_percent numeric,
        currency text not null default 'USD',
        primary key (portfolio_id, snapshot_date, ticker)
      );
      create table public.subscriptions (
        user_id uuid primary key,
        plan text not null
      );
      alter table public.portfolios enable row level security;
      alter table public.portfolio_stocks enable row level security;
      alter table public.portfolio_history_days enable row level security;
      alter table public.portfolio_holding_history enable row level security;
      alter table public.subscriptions enable row level security;
      grant select, insert, update, delete on public.portfolios to authenticated;
      grant select, insert, update, delete on public.portfolio_stocks to authenticated;
      grant select on public.portfolio_history_days to authenticated;
      grant select on public.portfolio_holding_history to authenticated;
      grant select, insert on public.portfolio_history_days to service_role;
      grant select, insert on public.portfolio_holding_history to service_role;
      create policy portfolios_own on public.portfolios for all to authenticated
        using (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
        with check (user_id = nullif(current_setting('app.user_id', true), '')::uuid);
      create policy holdings_own on public.portfolio_stocks for all to authenticated
        using (exists (
          select 1 from public.portfolios
          where portfolios.id = portfolio_stocks.portfolio_id
            and portfolios.user_id = nullif(current_setting('app.user_id', true), '')::uuid
        ));
      create policy history_days_own on public.portfolio_history_days for select to authenticated
        using (exists (
          select 1 from public.portfolios
          where portfolios.id = portfolio_history_days.portfolio_id
            and portfolios.user_id = nullif(current_setting('app.user_id', true), '')::uuid
        ));
      create policy holding_history_own on public.portfolio_holding_history for select to authenticated
        using (exists (
          select 1 from public.portfolios
          where portfolios.id = portfolio_holding_history.portfolio_id
            and portfolios.user_id = nullif(current_setting('app.user_id', true), '')::uuid
        ));
      insert into public.portfolios (id, user_id, name) values
        ('${PORTFOLIO_A}', '${USER_A}', 'Owner A'),
        ('${PORTFOLIO_B}', '${USER_B}', 'Owner B');
      insert into public.portfolio_stocks (portfolio_id, ticker, shares) values
        ('${PORTFOLIO_A}', 'AAPL', 2),
        ('${PORTFOLIO_B}', 'MSFT', 4);
      insert into public.subscriptions (user_id, plan) values ('${USER_A}', 'pro_monthly');
    `);
    await admin.query(readFileSync(MIGRATION, "utf8"));
  });

  after(async () => {
    await admin?.end();
    await server?.stop();
    await db?.close();
  });

  it("lets the job identity read only the portfolio fields required for history", async () => {
    const job = await asRole("service_role");
    try {
      await assert.rejects(() => job.query("select id, user_id from public.portfolios"), /permission denied/);
      await assert.rejects(() => job.query("select ticker from public.portfolio_stocks"), /permission denied/);
      await assert.rejects(() => job.query("select plan from public.subscriptions"), /permission denied/);
      const portfolios = await job.query("select id from public.portfolio_history_job_portfolios()");
      const holdings = await job.query("select portfolio_id, ticker, shares from public.portfolio_history_job_holdings()");
      assert.equal(portfolios.rows.length, 2);
      assert.equal(holdings.rows.length, 2);
      assert.equal(Object.keys(portfolios.rows[0] ?? {}).join(","), "id");
      assert.deepEqual(Object.keys(holdings.rows[0] ?? {}).sort(), ["portfolio_id", "shares", "ticker"]);
      assert.deepEqual(
        portfolios.rows.map((row) => row.id).sort(),
        [PORTFOLIO_A, PORTFOLIO_B],
      );
    } finally {
      await job.end();
    }
  });

  it("owns the definer functions as postgres and grants execute only to service_role", async () => {
    await admin.query("reset role");
    const functions = await admin.query(`
      select p.proname,
             pg_get_userbyid(p.proowner) as owner,
             p.prosecdef,
             p.proconfig,
             pg_get_functiondef(p.oid) as definition
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname in (
          'portfolio_history_job_portfolios',
          'portfolio_history_job_holdings',
          'publish_portfolio_history_snapshot'
        )
      order by p.proname
    `);
    assert.equal(functions.rows.length, 3);
    for (const row of functions.rows) {
      assert.equal(row.owner, "postgres");
      assert.equal(row.prosecdef, true);
      assert.ok((row.proconfig as string[]).includes("search_path=pg_catalog"));
      assert.match(String(row.definition), /SET search_path TO 'pg_catalog'/);
      assert.match(String(row.definition), /public\./);
    }

    const privileges = await admin.query(`
      select p.proname,
             r.rolname,
             has_function_privilege(r.rolname, p.oid, 'execute') as can_execute
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      cross join pg_roles r
      where n.nspname = 'public'
        and p.proname in (
          'portfolio_history_job_portfolios',
          'portfolio_history_job_holdings',
          'publish_portfolio_history_snapshot'
        )
        and r.rolname in ('anon', 'authenticated', 'service_role', 'postgres')
      order by p.proname, r.rolname
    `);
    for (const row of privileges.rows) {
      if (row.rolname === "service_role" || row.rolname === "postgres") {
        assert.equal(row.can_execute, true, `${row.rolname} should execute ${row.proname}`);
      } else {
        assert.equal(row.can_execute, false, `${row.rolname} must not execute ${row.proname}`);
      }
    }

    const publicExecute = await admin.query(`
      select p.proname, has_function_privilege('public', p.oid, 'execute') as public_execute
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname in (
          'portfolio_history_job_portfolios',
          'portfolio_history_job_holdings',
          'publish_portfolio_history_snapshot'
        )
    `);
    for (const row of publicExecute.rows) assert.equal(row.public_execute, false);
  });

  it("prevents untrusted roles from creating or replacing objects that redirect the job functions", async () => {
    await admin.query("reset role");
    const schemaPrivs = await admin.query(`
      select r.rolname,
             has_schema_privilege(r.rolname, 'public', 'create') as can_create_public,
             has_schema_privilege(r.rolname, 'pg_catalog', 'create') as can_create_catalog
      from pg_roles r
      where r.rolname in ('anon', 'authenticated', 'service_role')
      order by r.rolname
    `);
    for (const row of schemaPrivs.rows) {
      assert.equal(row.can_create_catalog, false, `${row.rolname} must not create in pg_catalog`);
    }

    const owners = await admin.query(`
      select c.relname, pg_get_userbyid(c.relowner) as owner
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relname in ('portfolios', 'portfolio_stocks', 'portfolio_history_days', 'portfolio_holding_history')
      order by c.relname
    `);
    for (const row of owners.rows) assert.equal(row.owner, "postgres");

    const attacker = await asRole("authenticated", USER_A);
    try {
      await assert.rejects(() => attacker.query("create table public.portfolio_history_shadow (id uuid)"), /permission denied|must be owner/i);
      await assert.rejects(
        () => attacker.query("create or replace function public.portfolio_history_job_portfolios() returns table (id uuid) language sql as $$ select 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid $$"),
        /permission denied|must be owner/i,
      );
    } finally {
      await attacker.end();
    }

    await admin.query("reset role");
    await admin.query(`
      create or replace function public.jsonb_typeof(jsonb)
      returns text
      language sql
      immutable
      as $$ select 'shadow'::text $$;
    `);
    const job = await asRole("service_role");
    try {
      await job.query("set search_path = public, pg_catalog");
      const portfolios = await job.query("select id from public.portfolio_history_job_portfolios()");
      assert.equal(portfolios.rows.length, 2);
      const published = await job.query(
        "select public.publish_portfolio_history_snapshot($1::jsonb, $2::jsonb) as result",
        [
          JSON.stringify([{ portfolio_id: PORTFOLIO_A, snapshot_date: "2026-12-18", currency: "USD" }]),
          JSON.stringify([]),
        ],
      );
      assert.equal(Number((published.rows[0]?.result as { days_inserted: number }).days_inserted), 1);
    } finally {
      await job.end();
      await admin.query("reset role");
      await admin.query("drop function if exists public.jsonb_typeof(jsonb)");
      await admin.query("delete from public.portfolio_history_days where snapshot_date = '2026-12-18'");
    }
  });

  it("keeps authenticated users isolated and blocks them from the job functions", async () => {
    const owner = await asRole("authenticated", USER_A);
    try {
      const own = await owner.query("select id from public.portfolios");
      assert.deepEqual(own.rows.map((row) => row.id), [PORTFOLIO_A]);
      await assert.rejects(() => owner.query("select id from public.portfolio_history_job_portfolios()"), /permission denied/);
      await assert.rejects(
        () => owner.query("select public.publish_portfolio_history_snapshot('[]'::jsonb, '[]'::jsonb)"),
        /permission denied/,
      );
    } finally {
      await owner.end();
    }
  });

  it("writes a new portfolio snapshot, stays idempotent, and rolls back a corrupt payload", async () => {
    const planned = planPortfolioHistorySnapshot({
      snapshotDate: "2026-12-19",
      portfolioIds: [PORTFOLIO_A, PORTFOLIO_B],
      holdings: [
        { portfolioId: PORTFOLIO_A, ticker: "AAPL", shares: 2 },
        { portfolioId: PORTFOLIO_B, ticker: "MSFT", shares: 4 },
      ],
      knownPortfolioIds: new Set(),
      prices: new Map([
        ["AAPL", [{ date: "2026-12-19", price: 100 }]],
        ["MSFT", [{ date: "2026-12-19", price: 50 }]],
      ]),
    });
    assert.equal(planned.rows.find((row) => row.portfolioId === PORTFOLIO_A)?.marketValue, 200);
    assert.equal(planned.rows.find((row) => row.portfolioId === PORTFOLIO_B)?.marketValue, 200);

    const job = await asRole("service_role");
    try {
      const first = await job.query("select public.publish_portfolio_history_snapshot($1::jsonb, $2::jsonb) as result", [
        JSON.stringify(planned.days),
        JSON.stringify(
          planned.rows.map((row) => ({
            portfolio_id: row.portfolioId,
            snapshot_date: row.snapshotDate,
            ticker: row.ticker,
            shares: row.shares,
            close_price: row.closePrice,
            price_date: row.priceDate,
            market_value: row.marketValue,
            allocation_percent: row.allocationPercent,
            currency: row.currency,
          })),
        ),
      ]);
      const second = await job.query("select public.publish_portfolio_history_snapshot($1::jsonb, $2::jsonb) as result", [
        JSON.stringify(planned.days),
        JSON.stringify(
          planned.rows.map((row) => ({
            portfolio_id: row.portfolioId,
            snapshot_date: row.snapshotDate,
            ticker: row.ticker,
            shares: row.shares,
            close_price: row.closePrice,
            price_date: row.priceDate,
            market_value: row.marketValue,
            allocation_percent: row.allocationPercent,
            currency: row.currency,
          })),
        ),
      ]);
      const firstResult = first.rows[0]?.result as { days_inserted: number; holdings_inserted: number };
      const secondResult = second.rows[0]?.result as { days_inserted: number; holdings_inserted: number };
      assert.equal(Number(firstResult.days_inserted), 2);
      assert.equal(Number(firstResult.holdings_inserted), 2);
      assert.equal(Number(secondResult.days_inserted), 0);
      assert.equal(Number(secondResult.holdings_inserted), 0);

      await assert.rejects(
        () =>
          job.query("select public.publish_portfolio_history_snapshot($1::jsonb, $2::jsonb)", [
            JSON.stringify([{ portfolio_id: PORTFOLIO_A, snapshot_date: "2026-12-20", currency: "USD" }]),
            JSON.stringify([
              {
                portfolio_id: PORTFOLIO_A,
                snapshot_date: "2026-12-20",
                ticker: "AAPL",
                shares: -1,
                close_price: 100,
                price_date: "2026-12-20",
                market_value: 200,
                allocation_percent: 100,
                currency: "USD",
              },
            ]),
          ]),
        /check|shares/i,
      );
      await admin.query("reset role");
      const afterFailure = await admin.query(
        "select count(*)::int as n from public.portfolio_history_days where snapshot_date = '2026-12-20'",
      );
      assert.equal(afterFailure.rows[0]?.n, 0);
    } finally {
      await job.end();
    }

    const owner = await asRole("authenticated", USER_A);
    try {
      const history = await owner.query("select portfolio_id from public.portfolio_history_days");
      assert.deepEqual(history.rows.map((row) => row.portfolio_id), [PORTFOLIO_A]);
    } finally {
      await owner.end();
    }
  });

  it("rejects invalid payloads and nonexistent portfolios without leaving history rows", async () => {
    const job = await asRole("service_role");
    const missingPortfolio = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    try {
      await assert.rejects(
        () => job.query("select public.publish_portfolio_history_snapshot($1::jsonb, $2::jsonb)", ["{}", "[]"]),
        /array/,
      );
      await assert.rejects(
        () => job.query("select public.publish_portfolio_history_snapshot($1::jsonb, $2::jsonb)", ["[]", "null"]),
        /array/,
      );
      await assert.rejects(() => job.query("select 'not-json'::jsonb"), /invalid input syntax for type json/i);
      await assert.rejects(
        () =>
          job.query("select public.publish_portfolio_history_snapshot($1::jsonb, $2::jsonb)", [
            JSON.stringify([{ portfolio_id: "not-a-uuid", snapshot_date: "2026-12-21", currency: "USD" }]),
            JSON.stringify([]),
          ]),
        /invalid input syntax for type uuid/i,
      );
      await assert.rejects(
        () =>
          job.query("select public.publish_portfolio_history_snapshot($1::jsonb, $2::jsonb)", [
            JSON.stringify([{ portfolio_id: PORTFOLIO_A, snapshot_date: "2026-13-40", currency: "USD" }]),
            JSON.stringify([]),
          ]),
        /date|time zone|out of range/i,
      );
      await assert.rejects(
        () =>
          job.query("select public.publish_portfolio_history_snapshot($1::jsonb, $2::jsonb)", [
            JSON.stringify([{ portfolio_id: PORTFOLIO_A, snapshot_date: "2026-12-21", currency: "USD" }]),
            JSON.stringify([
              {
                portfolio_id: PORTFOLIO_A,
                snapshot_date: "2026-12-21",
                ticker: "AAPL",
                shares: "abc",
                currency: "USD",
              },
            ]),
          ]),
        /invalid input syntax for type numeric/i,
      );
      await assert.rejects(
        () =>
          job.query("select public.publish_portfolio_history_snapshot($1::jsonb, $2::jsonb)", [
            JSON.stringify([{ portfolio_id: missingPortfolio, snapshot_date: "2026-12-21", currency: "USD" }]),
            JSON.stringify([]),
          ]),
        /existing portfolio/,
      );
      await assert.rejects(
        () =>
          job.query("select public.publish_portfolio_history_snapshot($1::jsonb, $2::jsonb)", [
            JSON.stringify([{ portfolio_id: PORTFOLIO_A, snapshot_date: "2026-12-21", currency: "USD" }]),
            JSON.stringify([
              {
                portfolio_id: missingPortfolio,
                snapshot_date: "2026-12-21",
                ticker: "AAPL",
                shares: 1,
                currency: "USD",
              },
            ]),
          ]),
        /existing portfolio/,
      );

      const duplicate = await job.query("select public.publish_portfolio_history_snapshot($1::jsonb, $2::jsonb) as result", [
        JSON.stringify([
          { portfolio_id: PORTFOLIO_A, snapshot_date: "2026-12-21", currency: "USD" },
          { portfolio_id: PORTFOLIO_A, snapshot_date: "2026-12-21", currency: "USD" },
        ]),
        JSON.stringify([
          {
            portfolio_id: PORTFOLIO_A,
            snapshot_date: "2026-12-21",
            ticker: "AAPL",
            shares: 2,
            close_price: 100,
            price_date: "2026-12-21",
            market_value: 200,
            allocation_percent: 100,
            currency: "USD",
          },
          {
            portfolio_id: PORTFOLIO_A,
            snapshot_date: "2026-12-21",
            ticker: "AAPL",
            shares: 2,
            close_price: 100,
            price_date: "2026-12-21",
            market_value: 200,
            allocation_percent: 100,
            currency: "USD",
          },
        ]),
      ]);
      const duplicateResult = duplicate.rows[0]?.result as { days_inserted: number; holdings_inserted: number };
      assert.equal(Number(duplicateResult.days_inserted), 1);
      assert.equal(Number(duplicateResult.holdings_inserted), 1);

      await assert.rejects(
        () =>
          job.query("select public.publish_portfolio_history_snapshot($1::jsonb, $2::jsonb)", [
            JSON.stringify([{ portfolio_id: PORTFOLIO_A, snapshot_date: "2026-12-22", currency: "USD" }]),
            JSON.stringify([
              {
                portfolio_id: PORTFOLIO_A,
                snapshot_date: "2026-12-22",
                ticker: "AAPL",
                shares: -4,
                close_price: 100,
                price_date: "2026-12-22",
                market_value: 200,
                allocation_percent: 100,
                currency: "USD",
              },
            ]),
          ]),
        /check|shares/i,
      );
    } finally {
      await job.end();
    }

    await admin.query("reset role");
    const leftover = await admin.query(`
      select
        (select count(*)::int from public.portfolio_history_days where snapshot_date = '2026-12-22') as failed_days,
        (select count(*)::int from public.portfolio_history_days where portfolio_id = '${missingPortfolio}') as missing_days,
        (select count(*)::int from public.portfolio_holding_history where snapshot_date = '2026-12-22') as failed_holdings,
        (select count(*)::int from public.portfolio_history_days where snapshot_date = '2026-12-21') as duplicate_days,
        (select count(*)::int from public.portfolio_holding_history where snapshot_date = '2026-12-21') as duplicate_holdings
    `);
    assert.equal(leftover.rows[0]?.failed_days, 0);
    assert.equal(leftover.rows[0]?.missing_days, 0);
    assert.equal(leftover.rows[0]?.failed_holdings, 0);
    assert.equal(leftover.rows[0]?.duplicate_days, 1);
    assert.equal(leftover.rows[0]?.duplicate_holdings, 1);
    await admin.query("delete from public.portfolio_holding_history where snapshot_date = '2026-12-21'");
    await admin.query("delete from public.portfolio_history_days where snapshot_date = '2026-12-21'");
  });

  it("removes history with a deleted portfolio and ignores missing prices without fabricated values", async () => {
    const missing = planPortfolioHistorySnapshot({
      snapshotDate: "2026-12-20",
      portfolioIds: [PORTFOLIO_A],
      holdings: [{ portfolioId: PORTFOLIO_A, ticker: "ECHO", shares: 1 }],
      knownPortfolioIds: new Set([PORTFOLIO_A]),
      prices: new Map(),
    });
    assert.equal(missing.days.length, 0);
    assert.equal(missing.rows.length, 0);
    assert.equal(missing.skipped[0]?.reason, "missing-price");

    await admin.query("reset role");
    await admin.query("delete from public.portfolios where id = $1", [PORTFOLIO_B]);
    const remainingDays = await admin.query("select portfolio_id from public.portfolio_history_days order by portfolio_id");
    const remainingHoldings = await admin.query("select portfolio_id from public.portfolio_holding_history order by portfolio_id");
    assert.deepEqual(remainingDays.rows.map((row) => row.portfolio_id), [PORTFOLIO_A]);
    assert.deepEqual(remainingHoldings.rows.map((row) => row.portfolio_id), [PORTFOLIO_A]);
  });
});
