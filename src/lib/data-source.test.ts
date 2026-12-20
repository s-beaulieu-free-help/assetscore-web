import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { marketstackDataSourceEnabled, resolveDataSource, validatedDataSourceEnabled } from "./data-source";

describe("Marketstack data source", () => {
  it("uses Marketstack and SEC data when the flag is unset or blank", () => {
    assert.equal(resolveDataSource(undefined), "validated");
    assert.equal(resolveDataSource(""), "validated");
    assert.equal(resolveDataSource("   "), "validated");
    assert.equal(validatedDataSourceEnabled(undefined), true);
    assert.equal(marketstackDataSourceEnabled(), true);
  });

  it("does not select FMP for unrecognized values", () => {
    assert.equal(resolveDataSource("fmp"), "validated");
    assert.equal(resolveDataSource("true"), "validated");
    assert.equal(resolveDataSource("1"), "validated");
    assert.equal(resolveDataSource("marketstack"), "validated");
    assert.equal(validatedDataSourceEnabled("yes"), true);
  });

  it("keeps the validated Marketstack path for the validated token", () => {
    assert.equal(resolveDataSource("validated"), "validated");
    assert.equal(resolveDataSource("VALIDATED"), "validated");
    assert.equal(resolveDataSource(" Validated "), "validated");
    assert.equal(validatedDataSourceEnabled("validated"), true);
  });
});
