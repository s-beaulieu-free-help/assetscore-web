import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildHoldingSnapshots, closeOnOrBefore, filterHistory, portfolioHistory } from "./portfolio-history";

describe("portfolio history", () => {
  it("adds duplicate ticker rows into one holding before pricing", () => {
    const rows = buildHoldingSnapshots({
      portfolioId: "p1",
      snapshotDate: "2026-01-15",
      holdings: [
        { ticker: "nvda", shares: 4 },
        { ticker: "NVDA", shares: 6 },
      ],
      prices: [{ ticker: "NVDA", date: "2026-01-15", price: 100 }],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.shares, 10);
    assert.equal(rows[0]?.marketValue, 1000);
    assert.equal(rows[0]?.allocationPercent, 100);
  });

  it("keeps January at the old share count after a later purchase", () => {
    const january = buildHoldingSnapshots({
      portfolioId: "p1",
      snapshotDate: "2026-01-15",
      holdings: [{ ticker: "NVDA", shares: 10 }],
      prices: [{ ticker: "NVDA", date: "2026-01-15", price: 100 }],
    });
    const march = buildHoldingSnapshots({
      portfolioId: "p1",
      snapshotDate: "2026-03-15",
      holdings: [{ ticker: "NVDA", shares: 20 }],
      prices: [{ ticker: "NVDA", date: "2026-03-13", price: 110 }],
    });
    assert.equal(january[0].marketValue, 1000);
    assert.equal(march[0].shares, 20);
    assert.equal(march[0].priceDate, "2026-03-13");
    const series = portfolioHistory([...january, ...march]);
    assert.equal(series[0].value, 1000);
    assert.equal(series[1].value, 2200);
    assert.equal(series[1].marketMove, 100);
    assert.equal(series[1].flow, 1100);
    assert.equal(series[1].performance, 10);
  });

  it("treats a sale as money out, not as an investment loss", () => {
    const first = buildHoldingSnapshots({
      portfolioId: "p1",
      snapshotDate: "2026-01-15",
      holdings: [{ ticker: "AAPL", shares: 10 }],
      prices: [{ ticker: "AAPL", date: "2026-01-15", price: 50 }],
    });
    const sold = buildHoldingSnapshots({
      portfolioId: "p1",
      snapshotDate: "2026-02-15",
      holdings: [{ ticker: "AAPL", shares: 4 }],
      prices: [{ ticker: "AAPL", date: "2026-02-15", price: 50 }],
    });
    const series = portfolioHistory([...first, ...sold]);
    assert.equal(series[1].value, 200);
    assert.equal(series[1].marketMove, 0);
    assert.equal(series[1].flow, -300);
    assert.equal(series[1].performance, 0);
  });

  it("keeps a removed holding's last stored value out of later growth", () => {
    const held = buildHoldingSnapshots({
      portfolioId: "p1",
      snapshotDate: "2026-01-15",
      holdings: [{ ticker: "CAT", shares: 5 }],
      prices: [{ ticker: "CAT", date: "2026-01-15", price: 80 }],
    });
    const series = portfolioHistory(held, ["2026-01-15", "2026-02-15"]);
    assert.equal(series[1].value, 0);
    assert.equal(series[1].marketMove, 0);
    assert.equal(series[1].flow, -400);
    assert.equal(series[0].value, 400);
  });

  it("does not invent a value when no close exists", () => {
    const rows = buildHoldingSnapshots({
      portfolioId: "p1",
      snapshotDate: "2026-01-15",
      holdings: [{ ticker: "MSFT", shares: 5 }],
      prices: [{ ticker: "MSFT", date: "2026-02-01", price: 400 }],
    });
    assert.deepEqual(rows, []);
    assert.equal(closeOnOrBefore([{ date: "2026-01-10", price: 20 }, { date: "2026-01-20", price: 30 }], "2026-01-15")?.date, "2026-01-10");
  });

  it("leaves an older snapshot unchanged when a new day is added", () => {
    const older = buildHoldingSnapshots({
      portfolioId: "p1",
      snapshotDate: "2026-01-02",
      holdings: [{ ticker: "KO", shares: 8 }],
      prices: [{ ticker: "KO", date: "2026-01-02", price: 60 }],
    });
    const copy = structuredClone(older);
    portfolioHistory([
      ...older,
      ...buildHoldingSnapshots({
        portfolioId: "p1",
        snapshotDate: "2026-04-02",
        holdings: [{ ticker: "KO", shares: 1 }],
        prices: [{ ticker: "KO", date: "2026-04-02", price: 70 }],
      }),
    ]);
    assert.deepEqual(older, copy);
  });

  it("filters a range from the latest stored date and keeps portfolios apart", () => {
    const own = buildHoldingSnapshots({
      portfolioId: "p1",
      snapshotDate: "2026-06-01",
      holdings: [{ ticker: "XOM", shares: 2 }],
      prices: [{ ticker: "XOM", date: "2026-06-01", price: 100 }],
    });
    const other = buildHoldingSnapshots({
      portfolioId: "p2",
      snapshotDate: "2026-06-01",
      holdings: [{ ticker: "XOM", shares: 9 }],
      prices: [{ ticker: "XOM", date: "2026-06-01", price: 100 }],
    });
    const series = portfolioHistory([...own, ...buildHoldingSnapshots({
      portfolioId: "p1",
      snapshotDate: "2026-12-01",
      holdings: [{ ticker: "XOM", shares: 2 }],
      prices: [{ ticker: "XOM", date: "2026-12-01", price: 120 }],
    })]);
    assert.equal(filterHistory(series, "1M").length, 1);
    assert.equal(filterHistory(series, "1Y").length, 2);
    assert.equal(portfolioHistory(other)[0].value, 900);
    assert.notEqual(series[0].value, 900);
  });
});
