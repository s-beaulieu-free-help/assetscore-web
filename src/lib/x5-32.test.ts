import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { INDEX_LISTS, membersFromDataset } from "../../scripts/index-constituents";
import { loadLastKnownGoodMembership, uniqueMembershipSymbols } from "./index-membership";
import { planPortfolioHistorySnapshot } from "./portfolio-history-job";
import { assembleRankingPublication, type PublishedScoreRow } from "./ranking-publication";
import { historyForSymbol, historyForSymbolResolved } from "./score-history";
import { loadCuratedUniverse, classifyPopulation, scheduledUniverse } from "./universe-population";
import { MARKETSTACK_QUOTA_POLICY } from "./marketstack-quota";

const ROOT = process.cwd();

function source(file: string) {
  return readFileSync(path.join(ROOT, file), "utf8");
}

function scoredRow(symbol: string, score = 70): PublishedScoreRow {
  return {
    symbol,
    name: symbol,
    score,
    band: "Solid",
    indexes: ["sp500"],
    price: 10,
    marketCap: 1000,
    pe: 12,
    annualPe: null,
    revenueGrowth: 0.1,
    netMargin: 0.2,
    currentRatio: 1.1,
    debtToEquity: 0.4,
    value: 60,
    growth: 70,
    quality: 80,
    health: 75,
    momentum: 65,
    sector: "Technology",
    industry: "Software",
    industryGroup: "general",
    methodologyVersion: "3",
  };
}

describe("X5.32 ranking membership integrity", () => {
  const membership = loadLastKnownGoodMembership(ROOT);

  it("keeps the canonical 518-stock last-known-good membership", () => {
    assert.equal(membership.length, 518);
    assert.equal(uniqueMembershipSymbols(membership).length, 518);
    assert.equal(membership.filter((row) => row.indexes.includes("sp500")).length, 503);
    assert.equal(membership.filter((row) => row.indexes.includes("nasdaq100")).length, 101);
    assert.equal(membership.filter((row) => row.indexes.includes("dow")).length, 30);
    assert.equal(membership.some((row) => row.symbol === "ECHO"), true);
    assert.equal(loadCuratedUniverse().length, 518);
    assert.equal(scheduledUniverse().includes("ECHO"), true);
    assert.equal(classifyPopulation("ECHO"), "curated");
    assert.equal(MARKETSTACK_QUOTA_POLICY.curatedMonthly, 65_000);
    assert.equal(MARKETSTACK_QUOTA_POLICY.onDemandMonthly, 20_000);
  });

  it("publishes all 518 members when every stock has a valid score", () => {
    const scored = membership.map((row) => scoredRow(row.symbol, 55));
    const published = assembleRankingPublication({
      publishedAt: "2026-12-20T13:00:00.000Z",
      members: membership,
      scored,
      reasons: new Map(),
    });
    assert.equal(published.membership.length, 518);
    assert.equal(published.universe.length, 518);
    assert.equal(published.unavailable.length, 0);
    assert.equal(published.universe.every((row) => Number.isFinite(row.score)), true);
  });

  it("keeps ECHO in membership when its price is missing", () => {
    const scored = membership.filter((row) => row.symbol !== "ECHO").map((row) => scoredRow(row.symbol));
    const published = assembleRankingPublication({
      publishedAt: "2026-12-20T13:00:00.000Z",
      members: membership,
      scored,
      reasons: new Map([["ECHO", "missing-price"]]),
    });
    assert.equal(published.membership.length, 518);
    assert.equal(published.universe.length, 517);
    assert.equal(published.universe.some((row) => row.symbol === "ECHO"), false);
    assert.deepEqual(published.unavailable, [{ symbol: "ECHO", name: "EchoStar", indexes: ["sp500"], reason: "missing-price" }]);
    assert.equal(published.membership.find((row) => row.symbol === "ECHO")?.status, "unavailable");
    assert.equal(published.membership.find((row) => row.symbol === "ECHO")?.reason, "missing-price");
  });

  it("keeps membership at 518 when several prices, fundamentals, provider calls, or scores fail", () => {
    const failed = new Map<string, string>([
      ["ECHO", "missing-price"],
      ["AAPL", "missing-price"],
      ["MSFT", "missing-fundamentals"],
      ["JPM", "provider-failure"],
      ["O", "missing-score"],
    ]);
    const scored = membership.filter((row) => !failed.has(row.symbol)).map((row) => scoredRow(row.symbol));
    const first = assembleRankingPublication({
      publishedAt: "2026-12-20T13:00:00.000Z",
      members: membership,
      scored,
      reasons: failed,
    });
    const second = assembleRankingPublication({
      publishedAt: "2026-12-21T13:00:00.000Z",
      members: loadLastKnownGoodMembership(ROOT),
      scored,
      reasons: failed,
    });
    assert.equal(first.membership.length, 518);
    assert.equal(second.membership.length, 518);
    assert.equal(first.universe.length, 513);
    assert.equal(second.unavailable.length, 5);
    for (const symbol of failed.keys()) {
      assert.equal(first.universe.some((row) => row.symbol === symbol), false);
      assert.equal(first.membership.some((row) => row.symbol === symbol && row.status === "unavailable"), true);
    }
  });

  it("recovers a previously unavailable member when valid data returns", () => {
    const recovered = membership.map((row) => scoredRow(row.symbol, row.symbol === "ECHO" ? 41 : 60));
    const published = assembleRankingPublication({
      publishedAt: "2026-12-21T13:00:00.000Z",
      members: loadLastKnownGoodMembership(ROOT),
      scored: recovered,
      reasons: new Map(),
    });
    const echo = published.universe.find((row) => row.symbol === "ECHO");
    assert.equal(published.membership.length, 518);
    assert.equal(published.unavailable.length, 0);
    assert.equal(echo?.score, 41);
  });

  it("starts the next ranking run from preserved membership rather than a reduced scored universe", () => {
    const reduced = JSON.stringify({
      universe: membership.filter((row) => row.symbol !== "ECHO").map((row) => ({
        symbol: row.symbol,
        name: row.name,
        indexes: row.indexes,
        score: 50,
      })),
      membership: membership.map((row) => ({
        symbol: row.symbol,
        name: row.name,
        indexes: row.indexes,
        status: row.symbol === "ECHO" ? "unavailable" : "scored",
      })),
    });
    const sp500 = INDEX_LISTS.find((list) => list.id === "sp500");
    assert.ok(sp500);
    assert.equal(membersFromDataset(reduced, sp500).length, 503);
    assert.equal(membersFromDataset(reduced, sp500).some((row) => row.symbol === "ECHO"), true);
    const universeOnly = JSON.stringify({
      universe: membership.filter((row) => row.symbol !== "ECHO").map((row) => ({
        symbol: row.symbol,
        name: row.name,
        indexes: row.indexes,
      })),
    });
    assert.equal(membersFromDataset(universeOnly, sp500).length, 502);
    assert.equal(loadLastKnownGoodMembership(ROOT, universeOnly).length, 518);
  });

  it("refuses to publish a non-finite score", () => {
    assert.throws(
      () =>
        assembleRankingPublication({
          publishedAt: "2026-12-20T13:00:00.000Z",
          members: membership,
          scored: [scoredRow("AAPL", Number.NaN)],
          reasons: new Map(),
        }),
      /fabricated or invalid score/,
    );
  });
});

describe("X5.32 snapshot persistence and portfolio planner", () => {
  it("keeps score history on the JSON publication path without a score_snapshots write", async () => {
    const publisher = source("scripts/publish-top-rated.ts");
    const history = source("src/lib/score-history.ts");
    assert.doesNotMatch(publisher, /score_snapshots/);
    assert.doesNotMatch(publisher, /upsertSnapshots/);
    assert.doesNotMatch(history, /score_snapshots/);
    assert.match(publisher, /score-history\.json/);
    const local = historyForSymbol("AAPL");
    const resolved = await historyForSymbolResolved("AAPL");
    assert.deepEqual(resolved, local);
    assert.ok(local.length > 0);
  });

  it("plans a new portfolio valuation from stored prices and skips missing prices", () => {
    const planned = planPortfolioHistorySnapshot({
      snapshotDate: "2026-12-19",
      portfolioIds: ["p-new", "p-missing"],
      holdings: [
        { portfolioId: "p-new", ticker: "AAPL", shares: 2 },
        { portfolioId: "p-missing", ticker: "ECHO", shares: 3 },
      ],
      knownPortfolioIds: new Set(),
      prices: new Map([["AAPL", [{ date: "2026-12-19", price: 100 }]]]),
    });
    assert.equal(planned.days.length, 1);
    assert.equal(planned.days[0]?.portfolio_id, "p-new");
    assert.equal(planned.rows[0]?.marketValue, 200);
    assert.equal(planned.rows[0]?.closePrice, 100);
    assert.deepEqual(planned.skipped, [{ portfolioId: "p-missing", reason: "missing-price" }]);
  });

  it("does not read portfolios through service_role table selects", () => {
    const job = source("scripts/publish-portfolio-history.ts");
    assert.match(job, /portfolio_history_job_portfolios/);
    assert.match(job, /portfolio_history_job_holdings/);
    assert.match(job, /publish_portfolio_history_snapshot/);
    assert.doesNotMatch(job, /portfolios\?select=/);
    assert.doesNotMatch(job, /portfolio_stocks\?select=/);
    assert.doesNotMatch(job, /financialmodelingprep|FMP_API_KEY/);
    assert.match(job, /normalized_price_bars/);
  });
});
