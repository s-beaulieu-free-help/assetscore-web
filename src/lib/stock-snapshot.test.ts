import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FmpSnapshot } from "./fmp";
import { selectStockSnapshot } from "./stock-snapshot-select";

function snapshot(symbol: string, mark: string): FmpSnapshot {
  return {
    symbol,
    companyName: mark,
    exchange: "TEST",
    price: 1,
    change: 0,
    marketCap: null,
    pe: null,
    annualPe: null,
    revenue: null,
    revenueGrowth: null,
    netMargin: null,
    currentRatio: null,
    debtToEquity: null,
    operatingIncome: null,
    eps: null,
    shareholdersEquity: null,
    volume: null,
    yearLow: null,
    yearHigh: null,
    sector: null,
    industry: null,
    isEtf: false,
    statementDate: null,
    fetchedAt: "2026-12-13T00:00:00.000Z",
    history: [],
  };
}

describe("selectStockSnapshot", () => {
  it("uses the Marketstack adapter when the flag is unset", async () => {
    const calls: string[] = [];
    const result = await selectStockSnapshot("AAPL", {
      source: undefined,
      loadFmp: async (symbol) => {
        calls.push(`fmp:${symbol}`);
        return snapshot(symbol, "fmp");
      },
      loadValidated: async (symbol) => {
        calls.push(`validated:${symbol}`);
        return snapshot(symbol, "validated");
      },
    });
    assert.equal(result.companyName, "validated");
    assert.deepEqual(calls, ["validated:AAPL"]);
  });

  it("uses the validated adapter when the flag is enabled", async () => {
    const calls: string[] = [];
    const result = await selectStockSnapshot("AAPL", {
      source: "validated",
      loadFmp: async (symbol) => {
        calls.push(`fmp:${symbol}`);
        return snapshot(symbol, "fmp");
      },
      loadValidated: async (symbol) => {
        calls.push(`validated:${symbol}`);
        return snapshot(symbol, "validated");
      },
    });
    assert.equal(result.companyName, "validated");
    assert.deepEqual(calls, ["validated:AAPL"]);
  });

  it("does not fall back to FMP when Marketstack data fails", async () => {
    const calls: string[] = [];
    await assert.rejects(
      () =>
        selectStockSnapshot("AAPL", {
          source: "validated",
          loadFmp: async (symbol) => {
            calls.push(`fmp:${symbol}`);
            return snapshot(symbol, "fmp");
          },
          loadValidated: async () => {
            calls.push("validated:fail");
            throw new Error("validated failed");
          },
        }),
      /validated failed/,
    );
    assert.deepEqual(calls, ["validated:fail"]);
  });
});
