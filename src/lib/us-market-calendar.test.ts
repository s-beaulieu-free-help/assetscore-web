import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  etCalendarDate,
  isUsEquityEarlyClose,
  isUsEquityHoliday,
  isUsEquityTradingDay,
  lastExpectedUsSession,
  sessionCloseMinutesEt,
} from "./us-market-calendar";

describe("us market calendar", () => {
  it("marks weekends as non-trading days", () => {
    assert.equal(isUsEquityTradingDay("2026-12-12"), false); // Saturday
    assert.equal(isUsEquityTradingDay("2026-12-13"), false); // Sunday
    assert.equal(isUsEquityTradingDay("2026-12-14"), true); // Monday
  });

  it("includes Good Friday and other US equity holidays", () => {
    assert.equal(isUsEquityHoliday("2026-04-03"), true);
    assert.equal(isUsEquityTradingDay("2026-04-03"), false);
    assert.equal(isUsEquityHoliday("2027-03-26"), true);
    assert.equal(isUsEquityHoliday("2026-12-25"), true);
    assert.equal(isUsEquityHoliday("2027-12-24"), true); // Christmas observed
  });

  it("treats early-close days as trading days with a 13:00 ET close", () => {
    assert.equal(isUsEquityEarlyClose("2026-11-27"), true);
    assert.equal(isUsEquityTradingDay("2026-11-27"), true);
    assert.equal(sessionCloseMinutesEt("2026-11-27"), 13 * 60);
    assert.equal(sessionCloseMinutesEt("2026-12-15"), 16 * 60);
    assert.equal(isUsEquityEarlyClose("2026-12-24"), true);
    assert.equal(isUsEquityEarlyClose("2027-11-26"), true);
  });

  it("computes ET calendar dates", () => {
    assert.equal(etCalendarDate(new Date("2026-12-15T04:30:00Z")), "2026-12-14");
    assert.equal(etCalendarDate(new Date("2026-12-15T05:30:00Z")), "2026-12-15");
  });

  it("uses the prior session before regular close", () => {
    // Tuesday 2026-12-15 15:59 ET = 20:59 UTC (EST)
    assert.equal(lastExpectedUsSession(new Date("2026-12-15T20:59:00Z")), "2026-12-14");
  });

  it("uses today after regular close", () => {
    // Tuesday 2026-12-15 16:00 ET = 21:00 UTC (EST)
    assert.equal(lastExpectedUsSession(new Date("2026-12-15T21:00:00Z")), "2026-12-15");
  });

  it("skips weekends when resolving the last expected session", () => {
    // Sunday evening → Friday
    assert.equal(lastExpectedUsSession(new Date("2026-12-13T22:00:00Z")), "2026-12-11");
  });

  it("does not treat a holiday as a missing session", () => {
    // Good Friday 2026-04-03 after close → prior Thursday
    assert.equal(lastExpectedUsSession(new Date("2026-04-03T21:00:00Z")), "2026-04-02");
    // Saturday after Independence Day observed Friday 2026-07-03 → prior Thursday 07-02
    assert.equal(lastExpectedUsSession(new Date("2026-07-04T16:00:00Z")), "2026-07-02");
  });

  it("uses 13:00 ET on early-close days", () => {
    // 2026-11-27 early close: 12:59 ET = 17:59 UTC → prior session Wed Thanksgiving week = 2026-11-25
    assert.equal(lastExpectedUsSession(new Date("2026-11-27T17:59:00Z")), "2026-11-25");
    // 13:00 ET = 18:00 UTC → early-close session itself
    assert.equal(lastExpectedUsSession(new Date("2026-11-27T18:00:00Z")), "2026-11-27");
  });
});
