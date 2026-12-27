import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { publishPortfolioHistory } from "../../scripts/publish-portfolio-history";
import { planPortfolioHistorySnapshot } from "./portfolio-history-job";

const ROOT = process.cwd();
const SCRIPT = "scripts/publish-portfolio-history.ts";
const MIGRATION = "supabase/migrations/20261220100000_x532_portfolio_history_job.sql";
const KEY = "local-test-service-role-key";
const DAY = "2026-12-18";
const PORTFOLIOS = "rpc/portfolio_history_job_portfolios";
const HOLDINGS = "rpc/portfolio_history_job_holdings";
const PUBLISH = "rpc/publish_portfolio_history_snapshot";
const DAYS = "portfolio_history_days";
const PRICES = "normalized_price_bars";

type Row = Record<string, string | number | null>;
type Call = { path: string; method: string; query: URLSearchParams; headers: Record<string, string>; body: Record<string, unknown> | null };
type Payload = { p_days: Row[]; p_holdings: Row[] };

function source(file: string) {
  return readFileSync(path.join(ROOT, file), "utf8");
}

function id(index: number) {
  return `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function record(input: string, init: RequestInit = {}): Call {
  const url = new URL(input);
  assert.equal(url.origin, "https://local.test");
  assert.ok(url.pathname.startsWith("/rest/v1/"));
  return {
    path: url.pathname.slice("/rest/v1/".length),
    method: init.method ?? "GET",
    query: url.searchParams,
    headers: { ...(init.headers as Record<string, string>) },
    body: typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null,
  };
}

function page(rows: Row[], call: Call, maxRows: number) {
  const order = (call.query.get("order") ?? "").split(",").filter(Boolean).map((term) => term.replace(/\.asc$/, ""));
  // Without an order clause, return rows in a shifting order so unstable paging is exposed.
  const offset = Number(call.query.get("offset") ?? 0);
  const sorted =
    order.length === 0
      ? offset === 0
        ? [...rows]
        : [...rows].reverse()
      : [...rows].sort((left, right) => {
          for (const column of order) {
            const a = String(left[column]);
            const b = String(right[column]);
            if (a !== b) return a < b ? -1 : 1;
          }
          return 0;
        });
  const limit = Math.min(Number(call.query.get("limit") ?? maxRows), maxRows);
  const chunk = sorted.slice(offset, offset + limit);
  const total = call.headers.Prefer === "count=exact" ? String(rows.length) : "*";
  const range = chunk.length === 0 ? "*" : `${offset}-${offset + chunk.length - 1}`;
  const status = total !== "*" && chunk.length < rows.length ? 206 : 200;
  return json(chunk, status, { "content-range": `${range}/${total}` });
}

function fixture(options: {
  portfolios?: Row[];
  holdings?: Row[];
  days?: Row[];
  prices?: Record<string, Row[]>;
  maxRows?: number;
  intercept?: (call: Call) => Response | undefined;
}) {
  const portfolios = options.portfolios ?? [{ id: id(1) }];
  const holdings = options.holdings ?? [{ portfolio_id: id(1), ticker: "AAPL", shares: 2 }];
  const days = [...(options.days ?? [])];
  const stored: Row[] = [];
  const prices = options.prices ?? { AAPL: [{ trading_date: DAY, close: 100 }] };
  const calls: Call[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  const maxRows = options.maxRows ?? 1000;

  async function fetch(input: string, init?: RequestInit) {
    const call = record(input, init);
    calls.push(call);
    const intercepted = options.intercept?.(call);
    if (intercepted) return intercepted;
    switch (call.path) {
      case PORTFOLIOS:
        return page(portfolios, call, maxRows);
      case HOLDINGS:
        return page(holdings, call, maxRows);
      case DAYS:
        return page(days.map(({ portfolio_id, snapshot_date }) => ({ portfolio_id, snapshot_date })), call, maxRows);
      case PRICES: {
        const ticker = (call.query.get("ticker") ?? "").replace(/^eq\./, "");
        return json(prices[ticker] ?? []);
      }
      case PUBLISH: {
        const payload = call.body as Payload;
        let daysInserted = 0;
        let holdingsInserted = 0;
        for (const day of payload.p_days) {
          if (days.some((row) => row.portfolio_id === day.portfolio_id && row.snapshot_date === day.snapshot_date)) continue;
          days.push(day);
          daysInserted += 1;
        }
        for (const row of payload.p_holdings) {
          if (stored.some((item) => item.portfolio_id === row.portfolio_id && item.snapshot_date === row.snapshot_date && item.ticker === row.ticker)) continue;
          stored.push(row);
          holdingsInserted += 1;
        }
        return json({ days_inserted: daysInserted, holdings_inserted: holdingsInserted });
      }
      default:
        return json({ code: "42501", message: `permission denied for table ${call.path}` }, 403);
    }
  }

  return {
    calls,
    logs,
    sleeps,
    days,
    stored,
    run: () =>
      publishPortfolioHistory({
        url: "https://local.test/rest/v1/",
        key: KEY,
        snapshotDate: DAY,
        fetch,
        log: (message) => logs.push(message),
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }),
    paths: () => calls.map((call) => call.path),
    offsets: (target: string) => calls.filter((call) => call.path === target).map((call) => Number(call.query.get("offset"))),
    payloads: () => calls.filter((call) => call.path === PUBLISH).map((call) => call.body as Payload),
  };
}

function many(count: number) {
  const ids = Array.from({ length: count }, (_, index) => id(index + 1));
  return {
    ids,
    portfolios: ids.map((value) => ({ id: value })).reverse(),
    holdings: ids.map((value) => ({ portfolio_id: value, ticker: "AAPL", shares: 1 })).reverse(),
    days: ids.map((value) => ({ portfolio_id: value, snapshot_date: "2026-12-17" })).reverse(),
  };
}

describe("portfolio history caller", () => {
  it("calls the three portfolio-history RPCs with the service-role credential", async () => {
    const job = fixture({});
    await job.run();
    assert.deepEqual(job.paths(), [PORTFOLIOS, DAYS, HOLDINGS, PRICES, PUBLISH]);
    for (const call of job.calls) {
      assert.equal(call.headers.apikey, KEY);
      assert.equal(call.headers.Authorization, `Bearer ${KEY}`);
      assert.equal(call.method, call.path.startsWith("rpc/") ? "POST" : "GET");
    }
  });

  it("sends arguments that match the production function signatures", async () => {
    const signatures = new Map(
      [...source(MIGRATION).matchAll(/create or replace function public\.(\w+)\(([^)]*)\)/g)].map((match) => [
        `rpc/${match[1]}`,
        match[2].split(",").map((arg) => arg.trim().split(/\s+/)[0]).filter(Boolean),
      ]),
    );
    assert.deepEqual([...signatures.keys()], [PORTFOLIOS, HOLDINGS, PUBLISH]);
    const job = fixture({});
    await job.run();
    for (const call of job.calls.filter((item) => item.path.startsWith("rpc/"))) {
      assert.deepEqual(Object.keys(call.body ?? {}), signatures.get(call.path));
    }
    const [payload] = job.payloads();
    assert.deepEqual(Object.keys(payload.p_days[0]), ["portfolio_id", "snapshot_date", "currency"]);
    assert.deepEqual(Object.keys(payload.p_holdings[0]), [
      "portfolio_id",
      "snapshot_date",
      "ticker",
      "shares",
      "close_price",
      "price_date",
      "market_value",
      "allocation_percent",
      "currency",
    ]);
    for (const column of Object.keys(payload.p_holdings[0])) assert.ok(source(MIGRATION).includes(`item->>'${column}'`), column);
  });

  for (const table of ["portfolios", "portfolio_stocks"]) {
    it(`does not read ${table} directly`, async () => {
      const job = fixture({});
      await job.run();
      assert.equal(job.paths().includes(table), false);
      assert.doesNotMatch(source(SCRIPT), new RegExp(`["'\`/]${table}(?:[?"'\`]|$)`));
    });
  }

  it("does not read portfolios through service_role table selects", () => {
    const job = source(SCRIPT);
    assert.match(job, /portfolio_history_job_portfolios/);
    assert.match(job, /portfolio_history_job_holdings/);
    assert.match(job, /publish_portfolio_history_snapshot/);
    assert.doesNotMatch(job, /portfolios\?select=/);
    assert.doesNotMatch(job, /portfolio_stocks\?select=/);
    assert.doesNotMatch(job, /financialmodelingprep|FMP_API_KEY/);
    assert.match(job, /normalized_price_bars/);
  });

  it("keeps the scheduled workflow and its service-role environment", () => {
    const workflow = source(".github/workflows/publish-portfolio-history.yml");
    assert.match(workflow, /cron: "30 22 \* \* 1-5"/);
    assert.match(workflow, /SUPABASE_URL: \$\{\{ secrets\.SUPABASE_URL \}\}/);
    assert.match(workflow, /SUPABASE_SERVICE_ROLE_KEY: \$\{\{ secrets\.SUPABASE_SERVICE_ROLE_KEY \}\}/);
    assert.match(workflow, /npx tsx scripts\/publish-portfolio-history\.ts/);
  });
});

describe("portfolio history pagination", () => {
  const cases: Array<[string, number, number[]]> = [
    ["more than 1,000 rows", 2500, [0, 1000, 2000]],
    ["exactly 1,000 rows", 1000, [0]],
    ["exactly 2,000 rows", 2000, [0, 1000]],
    ["a final partial page", 1001, [0, 1000]],
  ];
  for (const [name, count, offsets] of cases) {
    it(`retrieves ${name} without duplicates or omissions`, async () => {
      const data = many(count);
      const job = fixture(data);
      const result = await job.run();
      for (const target of [PORTFOLIOS, HOLDINGS, DAYS]) assert.deepEqual(job.offsets(target), offsets, target);
      assert.deepEqual(result, { daysInserted: count, holdingsInserted: count });
      const [payload] = job.payloads();
      assert.deepEqual(payload.p_days.map((row) => row.portfolio_id), data.ids);
      assert.deepEqual(payload.p_holdings.map((row) => row.portfolio_id), data.ids);
    });
  }

  it("orders each paged read by its unique key and requests an exact count", async () => {
    const job = fixture({});
    await job.run();
    const orders = Object.fromEntries(job.calls.filter((call) => call.query.has("limit")).map((call) => [call.path, call.query.get("order")]));
    assert.deepEqual(orders, {
      [PORTFOLIOS]: "id.asc",
      [DAYS]: "portfolio_id.asc,snapshot_date.asc",
      [HOLDINGS]: "portfolio_id.asc,ticker.asc",
    });
    for (const call of job.calls.filter((item) => item.query.has("limit"))) {
      assert.equal(call.query.get("limit"), "1000");
      assert.equal(call.headers.Prefer, "count=exact");
    }
    assert.equal(job.calls.find((call) => call.path === PRICES)?.query.has("limit"), false);
    assert.equal(job.calls.find((call) => call.path === PUBLISH)?.query.toString(), "");
  });

  it("keeps every known history day across pages", async () => {
    const data = many(1500);
    const job = fixture({ portfolios: data.portfolios, holdings: [], days: data.days });
    await job.run();
    assert.deepEqual(job.payloads()[0].p_days.map((row) => row.portfolio_id), data.ids);
  });

  it("continues when the server returns fewer rows than requested", async () => {
    const data = many(1200);
    const job = fixture({ ...data, maxRows: 500 });
    await job.run();
    assert.deepEqual(job.offsets(PORTFOLIOS), [0, 500, 1000]);
    assert.equal(job.stored.length, 1200);
  });

  it("handles an empty portfolio list", async () => {
    const job = fixture({ portfolios: [] });
    assert.equal(await job.run(), undefined);
    assert.deepEqual(job.paths(), [PORTFOLIOS]);
    assert.deepEqual(job.logs, ["No portfolios are available for history publication."]);
  });

  it("handles empty holdings and history", async () => {
    const job = fixture({ holdings: [], days: [] });
    assert.equal(await job.run(), undefined);
    assert.deepEqual(job.paths(), [PORTFOLIOS, DAYS, HOLDINGS]);
    assert.deepEqual(job.logs, ["No complete portfolio snapshot was available."]);
  });

  for (const target of [PORTFOLIOS, DAYS, HOLDINGS]) {
    it(`does not publish when a later ${target} page fails`, async () => {
      const job = fixture({
        ...many(1500),
        intercept: (call) =>
          call.path === target && call.query.get("offset") === "1000" ? json({ code: "57014", message: "timeout" }, 500) : undefined,
      });
      await assert.rejects(job.run(), new RegExp(`${target}: Supabase returned 500`));
      assert.equal(job.payloads().length, 0);
      assert.equal(job.stored.length, 0);
    });
  }

  const corruptions: Array<[string, (call: Call) => Response, RegExp]> = [
    ["a missing count", () => json([{ id: id(1001) }], 200, { "content-range": "1000-1000/*" }), /no exact row count/],
    ["a changed total", () => json([{ id: id(1001) }], 206, { "content-range": "1000-1000/1501" }), /changed while it was being read/],
    ["a short result", () => json([], 206, { "content-range": "*/1500" }), /ended after 1000 of 1500 rows/],
    ["a misplaced page", () => json([{ id: id(1001) }], 206, { "content-range": "0-0/1500" }), /inconsistent page/],
    ["a duplicate row", () => json([{ id: id(1) }], 206, { "content-range": "1000-1000/1500" }), /duplicate row/],
    ["an invalid row", () => json([{}], 206, { "content-range": "1000-1000/1500" }), /invalid row/],
    ["a non-list body", () => json({}, 206, { "content-range": "1000-1000/1500" }), /list of rows/],
  ];
  for (const [name, response, error] of corruptions) {
    it(`does not publish after ${name}`, async () => {
      const job = fixture({
        ...many(1500),
        intercept: (call) => (call.path === PORTFOLIOS && call.query.get("offset") === "1000" ? response(call) : undefined),
      });
      await assert.rejects(job.run(), error);
      assert.equal(job.payloads().length, 0);
    });
  }
});

describe("portfolio history failures", () => {
  const expected: Record<string, string[]> = {
    [PORTFOLIOS]: [PORTFOLIOS],
    [HOLDINGS]: [PORTFOLIOS, DAYS, HOLDINGS],
    [PUBLISH]: [PORTFOLIOS, DAYS, HOLDINGS, PRICES, PUBLISH],
  };
  for (const [target, paths] of Object.entries(expected)) {
    it(`fails without a direct-table fallback when ${target} fails`, async () => {
      const job = fixture({ intercept: (call) => (call.path === target ? json({ code: "PGRST202", message: "missing" }, 404) : undefined) });
      await assert.rejects(job.run(), new RegExp(`${target}: Supabase returned 404`));
      assert.deepEqual(job.paths(), paths);
      assert.deepEqual(job.sleeps, []);
    });
  }

  it("fails on a price read error", async () => {
    const job = fixture({ intercept: (call) => (call.path === PRICES ? json({ message: "down" }, 503) : undefined) });
    await assert.rejects(job.run(), /normalized_price_bars: Supabase returned 503/);
    assert.equal(job.payloads().length, 0);
  });

  it("rejects an invalid publish result", async () => {
    const job = fixture({ intercept: (call) => (call.path === PUBLISH ? json(null) : undefined) });
    await assert.rejects(job.run(), /invalid result/);
  });

  it("rejects missing credentials before any request", async () => {
    await assert.rejects(
      publishPortfolioHistory({ url: "https://local.test", key: "", snapshotDate: DAY, fetch: async () => assert.fail("unexpected request") }),
      /Supabase credentials are missing/,
    );
  });

  for (const code of ["40P01", "55P03"]) {
    it(`retries the same publish payload after ${code}`, async () => {
      let failures = 1;
      const job = fixture({
        intercept: (call) => (call.path === PUBLISH && failures-- > 0 ? json({ code, message: "lock" }, 500) : undefined),
      });
      assert.deepEqual(await job.run(), { daysInserted: 1, holdingsInserted: 1 });
      const [first, second] = job.payloads();
      assert.deepEqual(second, first);
      assert.deepEqual(job.sleeps, [1000]);
    });
  }

  it("stops retrying the publish call after three attempts", async () => {
    const job = fixture({ intercept: (call) => (call.path === PUBLISH ? json({ code: "40P01", message: "deadlock" }, 500) : undefined) });
    await assert.rejects(job.run(), /40P01/);
    assert.equal(job.payloads().length, 3);
    assert.deepEqual(job.sleeps, [1000, 2000]);
  });
});

describe("portfolio history semantics", () => {
  it("plans a new portfolio valuation from stored prices and skips missing prices", () => {
    const planned = planPortfolioHistorySnapshot({
      snapshotDate: "2026-12-19",
      portfolioIds: ["p-new", "p-missing"],
      holdings: [
        { portfolioId: "p-new", ticker: "aapl", shares: 2 },
        { portfolioId: "p-missing", ticker: "ECHO", shares: 3 },
      ],
      knownPortfolioIds: new Set(),
      prices: new Map([["AAPL", [{ date: "2026-12-19", price: 100 }]]]),
    });
    assert.equal(planned.days.length, 1);
    assert.equal(planned.days[0]?.portfolio_id, "p-new");
    assert.equal(planned.rows[0]?.ticker, "AAPL");
    assert.equal(planned.rows[0]?.marketValue, 200);
    assert.equal(planned.rows[0]?.closePrice, 100);
    assert.deepEqual(planned.skipped, [{ portfolioId: "p-missing", reason: "missing-price" }]);
  });

  it("preserves valuation, empty-portfolio, and missing-price behavior", async () => {
    const job = fixture({
      portfolios: [1, 2, 3, 4].map((index) => ({ id: id(index) })),
      holdings: [
        { portfolio_id: id(1), ticker: "AAPL", shares: "2" },
        { portfolio_id: id(1), ticker: "MSFT", shares: 4 },
        { portfolio_id: id(4), ticker: "ECHO", shares: 1 },
      ],
      days: [{ portfolio_id: id(2), snapshot_date: "2026-12-17" }],
      prices: {
        AAPL: [
          { trading_date: "2026-12-16", close: 90 },
          { trading_date: "2026-12-17", close: 100 },
          { trading_date: "2026-12-21", close: 500 },
        ],
        MSFT: [{ trading_date: DAY, close: 50 }],
      },
    });
    await job.run();
    const [payload] = job.payloads();
    assert.deepEqual(payload.p_days, [
      { portfolio_id: id(1), snapshot_date: DAY, currency: "USD" },
      { portfolio_id: id(2), snapshot_date: DAY, currency: "USD" },
    ]);
    assert.deepEqual(payload.p_holdings, [
      { portfolio_id: id(1), snapshot_date: DAY, ticker: "AAPL", shares: 2, close_price: 100, price_date: "2026-12-17", market_value: 200, allocation_percent: 50, currency: "USD" },
      { portfolio_id: id(1), snapshot_date: DAY, ticker: "MSFT", shares: 4, close_price: 50, price_date: DAY, market_value: 200, allocation_percent: 50, currency: "USD" },
    ]);
    assert.ok(job.logs.includes(`${id(4)}: skipped because a close was unavailable.`));
    const price = job.calls.find((call) => call.path === PRICES)!;
    assert.deepEqual(Object.fromEntries(price.query), {
      select: "trading_date,close",
      ticker: "eq.AAPL",
      validation_status: "eq.valid",
      normalization_version: "eq.1",
      trading_date: "gte.2026-12-04",
      order: "trading_date.asc",
    });
  });

  it("leaves existing rows unchanged on a repeated run", async () => {
    const prices = { AAPL: [{ trading_date: DAY, close: 100 }] };
    const job = fixture({ prices });
    assert.deepEqual(await job.run(), { daysInserted: 1, holdingsInserted: 1 });
    prices.AAPL[0].close = 120;
    assert.deepEqual(await job.run(), { daysInserted: 0, holdingsInserted: 0 });
    assert.equal(job.stored.length, 1);
    assert.equal(job.stored[0].close_price, 100);
    assert.equal(job.logs.at(-1), `Stored 0 holding rows across 0 portfolios for ${DAY}. Existing rows were left unchanged.`);
  });

  it("runs against the migrated functions as service_role", async () => {
    const db = new PGlite();
    try {
      await db.exec(`
        create role anon nologin;
        create role authenticated nologin;
        create role service_role nologin bypassrls;
        create table public.portfolios (id uuid primary key);
        create table public.portfolio_stocks (portfolio_id uuid references public.portfolios (id), ticker text, shares numeric, unique (portfolio_id, ticker));
        create table public.portfolio_history_days (
          portfolio_id uuid not null references public.portfolios (id), snapshot_date date not null, currency text not null default 'USD',
          primary key (portfolio_id, snapshot_date));
        create table public.portfolio_holding_history (
          portfolio_id uuid not null references public.portfolios (id), snapshot_date date not null, ticker text not null,
          shares numeric not null check (shares > 0), close_price numeric, price_date date, market_value numeric, allocation_percent numeric,
          currency text not null default 'USD', primary key (portfolio_id, snapshot_date, ticker));
        grant select, insert on public.portfolio_history_days, public.portfolio_holding_history to service_role;
        insert into public.portfolios select ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid from generate_series(1, 1001) n;
        insert into public.portfolio_stocks select id, 'AAPL', 2 from public.portfolios;
      `);
      await db.exec(source(MIGRATION));
      await db.exec("set role service_role");
      await assert.rejects(db.query("select id from public.portfolios"), /permission denied/);

      const signatures = await db.query<{ proname: string; args: string[] | null }>(
        "select proname, proargnames as args from pg_proc where proname like '%portfolio_history%'",
      );
      const argsOf = new Map(signatures.rows.map((row) => [row.proname, row.args ?? []]));
      const reads: Record<string, string> = {
        [PORTFOLIOS]: "select id::text as id from public.portfolio_history_job_portfolios()",
        [HOLDINGS]: "select portfolio_id::text as portfolio_id, ticker, shares::float8 as shares from public.portfolio_history_job_holdings()",
        [DAYS]: "select portfolio_id::text as portfolio_id, snapshot_date::text as snapshot_date from public.portfolio_history_days",
      };
      const fetch = async (input: string, init?: RequestInit) => {
        const call = record(input, init);
        if (call.path.startsWith("rpc/")) {
          const declared = argsOf.get(call.path.slice(4)) ?? [];
          assert.deepEqual(Object.keys(call.body ?? {}), declared.filter((name) => name.startsWith("p_")));
        }
        if (reads[call.path]) return page((await db.query<Row>(reads[call.path])).rows, call, 1000);
        if (call.path === PRICES) return json([{ trading_date: DAY, close: 100 }]);
        assert.equal(call.path, PUBLISH);
        const payload = call.body as Payload;
        const result = await db.query<{ result: unknown }>(
          "select public.publish_portfolio_history_snapshot(p_days => $1::jsonb, p_holdings => $2::jsonb) as result",
          [JSON.stringify(payload.p_days), JSON.stringify(payload.p_holdings)],
        );
        return json(result.rows[0].result);
      };
      const options = { url: "https://local.test", key: KEY, snapshotDate: DAY, fetch, log: () => undefined };
      assert.deepEqual(await publishPortfolioHistory(options), { daysInserted: 1001, holdingsInserted: 1001 });
      assert.deepEqual(await publishPortfolioHistory(options), { daysInserted: 0, holdingsInserted: 0 });
      const stored = await db.query<{ n: number; total: number }>(
        "select count(*)::int as n, sum(market_value)::float8 as total from public.portfolio_holding_history",
      );
      assert.deepEqual(stored.rows[0], { n: 1001, total: 200200 });
    } finally {
      await db.close();
    }
  });
});

describe("portfolio history entry point", () => {
  async function launch(status: number) {
    const seen: Array<{ url: string; auth: string | undefined }> = [];
    const server = http.createServer((request, response) => {
      seen.push({ url: request.url ?? "", auth: request.headers.authorization });
      request.resume();
      request.on("end", () => {
        response.writeHead(status, { "content-type": "application/json", "content-range": "*/0" });
        response.end(status === 200 ? "[]" : JSON.stringify({ code: "42501", message: "denied" }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    try {
      const child = spawn(process.execPath, [path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs"), SCRIPT], {
        cwd: ROOT,
        env: { ...process.env, SUPABASE_URL: `http://127.0.0.1:${port}`, SUPABASE_SERVICE_ROLE_KEY: KEY },
      });
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      const code = await new Promise<number | null>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", resolve);
      });
      return { code, output, seen };
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it("runs the job when executed directly", async () => {
    const result = await launch(200);
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /No portfolios are available for history publication\./);
    assert.deepEqual(result.seen, [{ url: `/rest/v1/${PORTFOLIOS}?order=id.asc&limit=1000&offset=0`, auth: `Bearer ${KEY}` }]);
  });

  it("exits with a failure code when an RPC fails", async () => {
    const result = await launch(403);
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /rpc\/portfolio_history_job_portfolios: Supabase returned 403/);
    assert.equal(result.output.includes(KEY), false);
  });
});
