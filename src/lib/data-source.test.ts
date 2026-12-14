import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveDataSource, validatedDataSourceEnabled } from "./data-source";

describe("ASSETSCORE_DATA_SOURCE flag", () => {
  it("defaults to FMP when unset or blank", () => {
    assert.equal(resolveDataSource(undefined), "fmp");
    assert.equal(resolveDataSource(""), "fmp");
    assert.equal(resolveDataSource("   "), "fmp");
    assert.equal(validatedDataSourceEnabled(undefined), false);
  });

  it("treats unrecognized values as FMP", () => {
    assert.equal(resolveDataSource("fmp"), "fmp");
    assert.equal(resolveDataSource("true"), "fmp");
    assert.equal(resolveDataSource("1"), "fmp");
    assert.equal(resolveDataSource("marketstack"), "fmp");
    assert.equal(validatedDataSourceEnabled("yes"), false);
  });

  it("enables only the exact validated token", () => {
    assert.equal(resolveDataSource("validated"), "validated");
    assert.equal(resolveDataSource("VALIDATED"), "validated");
    assert.equal(resolveDataSource(" Validated "), "validated");
    assert.equal(validatedDataSourceEnabled("validated"), true);
  });
});
