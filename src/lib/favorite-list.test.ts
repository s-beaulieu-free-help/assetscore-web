import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyFavorites, capCategory, EMPTY_FAVORITE_FILTERS, favoriteReturns, type FavoriteFilters, type FavoriteRow } from "./favorite-list";

function row(overrides: Partial<FavoriteRow> & Pick<FavoriteRow, "ticker">): FavoriteRow {
  return {
    id: overrides.ticker,
    name: overrides.ticker,
    addedAt: "2026-01-01T00:00:00.000Z",
    score: null,
    health: null,
    marketCap: null,
    exchange: null,
    sector: null,
    daily: null,
    weekly: null,
    monthly: null,
    threeMonth: null,
    yearly: null,
    ...overrides,
  };
}

describe("favorite sorting and filters", () => {
  it("sorts AssetScore numerically and leaves a missing score at the end", () => {
    const rows = [row({ ticker: "LOW", score: 9 }), row({ ticker: "MISS" }), row({ ticker: "HIGH", score: 90 }), row({ ticker: "MID", score: 40 })];
    assert.deepEqual(applyFavorites(rows, EMPTY_FAVORITE_FILTERS, "score-desc").map((item) => item.ticker), ["HIGH", "MID", "LOW", "MISS"]);
    assert.deepEqual(applyFavorites(rows, EMPTY_FAVORITE_FILTERS, "score-asc").map((item) => item.ticker), ["LOW", "MID", "HIGH", "MISS"]);
  });

  it("does not treat a missing return or market cap as zero", () => {
    const rows = [
      row({ ticker: "DOWN", daily: -2, monthly: -5, marketCap: 1_000 }),
      row({ ticker: "FLAT", daily: 0, monthly: 0, marketCap: 500 }),
      row({ ticker: "UP", daily: 3, monthly: 8, marketCap: 5_000 }),
      row({ ticker: "MISS" }),
    ];
    assert.deepEqual(applyFavorites(rows, EMPTY_FAVORITE_FILTERS, "daily-desc").map((item) => item.ticker), ["UP", "FLAT", "DOWN", "MISS"]);
    assert.deepEqual(applyFavorites(rows, EMPTY_FAVORITE_FILTERS, "cap-asc").map((item) => item.ticker), ["FLAT", "DOWN", "UP", "MISS"]);
    const positive: FavoriteFilters = { ...EMPTY_FAVORITE_FILTERS, performancePeriod: "daily", performanceDirection: "positive" };
    assert.deepEqual(applyFavorites(rows, positive, "added-desc").map((item) => item.ticker), ["UP"]);
  });

  it("combines sector, score, and monthly performance", () => {
    const rows = [
      row({ ticker: "TECH", name: "Tech", sector: "Technology", score: 88, monthly: 4, health: 70 }),
      row({ ticker: "LOW", sector: "Technology", score: 60, monthly: 9 }),
      row({ ticker: "BANK", sector: "Financial Services", score: 91, monthly: 6 }),
      row({ ticker: "LOSS", sector: "Technology", score: 92, monthly: -1 }),
      row({ ticker: "NONE", sector: null, score: 99, monthly: 12 }),
    ];
    const filters: FavoriteFilters = {
      ...EMPTY_FAVORITE_FILTERS,
      sector: "information-technology",
      scoreMin: 80,
      performancePeriod: "monthly",
      performanceDirection: "positive",
    };
    assert.deepEqual(applyFavorites(rows, filters, "score-desc").map((item) => item.ticker), ["TECH"]);
  });

  it("filters market cap, exchange, and financial health without filling gaps", () => {
    const rows = [
      row({ ticker: "MEGA", marketCap: 250_000_000_000, exchange: "NASDAQ", health: 80 }),
      row({ ticker: "MID", marketCap: 5_000_000_000, exchange: "NYSE", health: 40 }),
      row({ ticker: "MICRO", marketCap: 100_000_000, exchange: "NYSE", health: null }),
      row({ ticker: "UNKNOWN", marketCap: null, exchange: "NYSE", health: 90 }),
    ];
    assert.equal(capCategory(null), null);
    assert.equal(capCategory(0), null);
    assert.deepEqual(
      applyFavorites(rows, { ...EMPTY_FAVORITE_FILTERS, cap: "mega", exchange: "NASDAQ", healthMin: 70 }, "name-asc").map((item) => item.ticker),
      ["MEGA"],
    );
    assert.deepEqual(applyFavorites(rows, { ...EMPTY_FAVORITE_FILTERS, healthMin: 70 }, "name-asc").map((item) => item.ticker), ["MEGA", "UNKNOWN"]);
  });

  it("sorts names and the saved order, and can return no matches", () => {
    const rows = [
      row({ ticker: "B", name: "Beta", addedAt: "2026-03-01T00:00:00.000Z" }),
      row({ ticker: "A", name: "alpha", addedAt: "2026-01-01T00:00:00.000Z" }),
      row({ ticker: "C", name: "Cedar", addedAt: "not-a-date" }),
    ];
    assert.deepEqual(applyFavorites(rows, EMPTY_FAVORITE_FILTERS, "name-asc").map((item) => item.ticker), ["A", "B", "C"]);
    assert.deepEqual(applyFavorites(rows, EMPTY_FAVORITE_FILTERS, "name-desc").map((item) => item.ticker), ["C", "B", "A"]);
    assert.deepEqual(applyFavorites(rows, EMPTY_FAVORITE_FILTERS, "added-desc").map((item) => item.ticker), ["B", "A", "C"]);
    assert.deepEqual(applyFavorites(rows, EMPTY_FAVORITE_FILTERS, "added-asc").map((item) => item.ticker), ["A", "B", "C"]);
    assert.deepEqual(applyFavorites(rows, { ...EMPTY_FAVORITE_FILTERS, scoreMin: 80 }, "score-desc"), []);
  });

  it("measures performance from earlier closes and skips a period with no close", () => {
    const points = [
      { date: "2025-06-01", price: 100 },
      { date: "2026-03-01", price: 110 },
      { date: "2026-05-01", price: 115 },
      { date: "2026-05-29", price: 120 },
      { date: "2026-06-01", price: 126 },
    ];
    const returns = favoriteReturns(points);
    assert.equal(returns.daily, 5);
    assert.equal(returns.weekly, null);
    assert.ok(returns.monthly != null && Math.abs(returns.monthly - ((126 - 115) / 115) * 100) < 0.0001);
    assert.ok(returns.threeMonth != null && Math.abs(returns.threeMonth - ((126 - 110) / 110) * 100) < 0.0001);
    assert.ok(returns.yearly != null && Math.abs(returns.yearly - 26) < 0.0001);
    assert.equal(favoriteReturns([{ date: "2026-06-01", price: 50 }]).daily, null);
    assert.equal(favoriteReturns([]).monthly, null);
  });
});
