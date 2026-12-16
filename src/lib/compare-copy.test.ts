import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { COMPARE_DATA_SOURCE_NOTE } from "./compare-copy";

describe("Compare data-source wording", () => {
  it("states that Compare uses FMP while stock pages use validated data", () => {
    assert.match(COMPARE_DATA_SOURCE_NOTE, /Compare currently uses FMP market data/i);
    assert.match(COMPARE_DATA_SOURCE_NOTE, /Individual stock pages use our validated SEC and Marketstack data/i);
    assert.doesNotMatch(COMPARE_DATA_SOURCE_NOTE, /same quote|same price|as the stock page/i);
  });

  it("is used on Compare surfaces instead of stock-page parity claims", () => {
    const root = process.cwd();
    const view = readFileSync(path.join(root, "src/components/compare-view.tsx"), "utf8");
    const pick = readFileSync(path.join(root, "src/app/compare/[left]/page.tsx"), "utf8");
    assert.match(view, /COMPARE_DATA_SOURCE_NOTE/);
    assert.match(pick, /COMPARE_DATA_SOURCE_NOTE/);
    assert.doesNotMatch(view, /same quote[\s\S]{0,40}stock page/);
    assert.doesNotMatch(pick, /same price, score, pillars/);
  });
});
