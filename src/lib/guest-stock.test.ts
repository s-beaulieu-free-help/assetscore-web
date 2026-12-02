import assert from "node:assert/strict";
import test from "node:test";
import { GUEST_STOCK_LIMIT, guestStockGate } from "./guest-stock";

const now = new Date("2026-12-01T15:00:00Z");

test("a visitor can open ten different stocks in a calendar month", () => {
  let cookie = "";
  for (let index = 0; index < GUEST_STOCK_LIMIT; index += 1) {
    const ticker = `A${String(index).padStart(2, "0")}`;
    const gate = guestStockGate(`/stocks/${ticker}`, cookie, false, now);
    assert.equal(gate.action, "remember");
    if (gate.action === "remember") cookie = gate.cookie;
  }
  const extra = guestStockGate("/stocks/MSFT", cookie, false, now);
  assert.equal(extra.action, "register");
  assert.equal(guestStockGate("/stocks/A00", cookie, false, now).action, "continue");
});

test("a new month starts the ten-stock count again", () => {
  const gate = guestStockGate("/stocks/MSFT", "2026-11:AAPL,MSFT,NVDA,AMZN,GOOGL,META,TSLA,AVGO,JPM,XOM", false, now);
  assert.equal(gate.action, "remember");
});

test("a signed-in visit is not counted as a guest search", () => {
  assert.equal(guestStockGate("/stocks/MSFT", "2026-12:AAPL", true, now).action, "continue");
});
