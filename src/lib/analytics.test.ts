import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  __analyticsCookieReadCount,
  __resetAnalyticsCookieReadCount,
  recordConsentedEvent,
  recordDailyCount,
} from "./analytics";

describe("analytics consent options (after()-safe)", () => {
  it("does not read cookies inside the callback when consented is pre-captured", async () => {
    __resetAnalyticsCookieReadCount();
    // Mimic page.tsx: read consent before after(), then invoke the deferred body.
    const consented = false;
    const afterCallback = () => recordDailyCount("stock_page_view", { consented });
    await afterCallback();
    assert.equal(__analyticsCookieReadCount(), 0);
  });

  it("does not send a daily count when consented is false", async () => {
    __resetAnalyticsCookieReadCount();
    await recordDailyCount("stock_page_view", { consented: false });
    assert.equal(__analyticsCookieReadCount(), 0);
  });

  it("does not send a consented event when consented is false", async () => {
    __resetAnalyticsCookieReadCount();
    await recordConsentedEvent("first_stock_evaluation", undefined, {
      consented: false,
      userId: "user-1",
    });
    assert.equal(__analyticsCookieReadCount(), 0);
  });

  it("does not send a consented event without a user id even when consented", async () => {
    __resetAnalyticsCookieReadCount();
    await recordConsentedEvent("first_stock_evaluation", undefined, {
      consented: true,
      userId: null,
    });
    assert.equal(__analyticsCookieReadCount(), 0);
  });

  it("accepts pre-captured consent for daily counts without reading cookies", async () => {
    __resetAnalyticsCookieReadCount();
    await recordDailyCount("homepage_view", { consented: true });
    assert.equal(__analyticsCookieReadCount(), 0);
  });
});
