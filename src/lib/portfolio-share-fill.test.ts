import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { entryShareUpdates } from "./portfolio-allocation";
import {
  applyShareFillDisplay,
  classifyShareWrite,
  isPreservationRefusal,
  PRESERVATION_MESSAGE,
  shareDisplayForHolding,
} from "./portfolio-share-fill";

const legacy = {
  id: "legacy",
  allocation: 50,
  amount: 100,
  shares: 1.2345678901234567,
  price: 80,
  freezePrice: null,
  freezePriceDate: null,
  freezeSource: null,
  freezeCurrency: null,
  freezeExchange: null,
};

const empty = {
  id: "empty",
  allocation: 50,
  amount: 100,
  shares: null,
  price: 100,
  freezePrice: null,
  freezePriceDate: null,
  freezeSource: null,
  freezeCurrency: null,
  freezeExchange: null,
};

const frozen = {
  id: "frozen",
  allocation: 100,
  amount: 100,
  shares: 1,
  price: 125,
  freezePrice: 100,
  freezePriceDate: "2026-12-24",
  freezeSource: "latest_prices",
  freezeCurrency: "USD",
  freezeExchange: "SYNTH",
};

describe("portfolio share fill display", () => {
  it("does not propose a page-load share write for an unresolved legacy row that already stores shares", () => {
    const updates = entryShareUpdates([legacy], { mode: "dollar", baseValue: null });
    assert.deepEqual(updates, []);
    const display = shareDisplayForHolding(legacy, undefined, undefined);
    assert.equal(display.storedShares, legacy.shares);
    assert.equal(display.provisionalShares, null);
    assert.equal(display.writeOutcome, "none");
    assert.match(display.notice ?? "", /Stored shares: 1\.2345678901234567/);
    assert.match(display.notice ?? "", /preserved and has not been recalculated/);
  });

  it("keeps stored shares and labels provisional shares after a preservation refusal", () => {
    const updates = entryShareUpdates([empty], { mode: "dollar", baseValue: null });
    assert.equal(updates.length, 1);
    const result = {
      id: "empty",
      error: { code: "55000", message: PRESERVATION_MESSAGE },
      updatedIds: [],
    };
    assert.equal(classifyShareWrite(result), "preserved");
    const [shown] = applyShareFillDisplay([empty], updates, [result]);
    assert.equal(shown.shares, null);
    assert.equal(shown.amount, 100);
    assert.equal(shown.provisionalShares, updates[0].shares);
    assert.equal(shown.shareWriteOutcome, "preserved");
    assert.match(shown.shareNotice ?? "", /Stored shares: none stored/);
    assert.match(shown.shareNotice ?? "", /preserved and has not been recalculated/);
    assert.match(shown.shareNotice ?? "", /Provisional shares: .*Not saved/);
    assert.notEqual(shown.shares, updates[0].shares);
  });

  it("shows persisted shares only after the write reports the updated row", () => {
    const updates = entryShareUpdates([empty], { mode: "dollar", baseValue: null });
    const [shown] = applyShareFillDisplay([empty], updates, [{ id: "empty", error: null, updatedIds: ["empty"] }]);
    assert.equal(shown.shares, updates[0].shares);
    assert.equal(shown.amount, updates[0].amount);
    assert.equal(shown.provisionalShares, null);
    assert.equal(shown.shareNotice, null);
    assert.equal(shown.shareWriteOutcome, "persisted");
  });

  it("does not treat a permission error, a different 55000, or a missing row as preservation", () => {
    assert.equal(isPreservationRefusal({ code: "42501", message: PRESERVATION_MESSAGE }), false);
    assert.equal(isPreservationRefusal({ code: "55000", message: "portfolio_guard: inconsistent freeze data needs a reviewed repair" }), false);
    assert.equal(classifyShareWrite({ id: "empty", error: { code: "42501", message: "permission denied" }, updatedIds: [] }), "failed");
    assert.equal(classifyShareWrite({ id: "empty", error: null, updatedIds: [] }), "failed");
    const display = shareDisplayForHolding(empty, { id: "empty", shares: 1, amount: 100 }, {
      id: "empty",
      error: { code: "42501", message: "permission denied for table portfolio_stocks" },
      updatedIds: [],
    });
    assert.equal(display.storedShares, null);
    assert.equal(display.writeOutcome, "failed");
    assert.match(display.notice ?? "", /Share update was not saved/);
    assert.match(display.notice ?? "", /permission denied for table portfolio_stocks/);
    assert.doesNotMatch(display.notice ?? "", /preserved and has not been recalculated/);
  });

  it("leaves a fully frozen holding unchanged and does not invent a provisional share count", () => {
    assert.deepEqual(entryShareUpdates([frozen], { mode: "dollar", baseValue: null }), []);
    const display = shareDisplayForHolding(frozen, undefined, undefined);
    assert.equal(display.storedShares, 1);
    assert.equal(display.notice, null);
    assert.equal(display.provisionalShares, null);
  });

  it("does not substitute computed shares in the portfolio page after an unchecked write", () => {
    const page = readFileSync(path.join(process.cwd(), "src/app/portfolios/[id]/page.tsx"), "utf8");
    const editor = readFileSync(path.join(process.cwd(), "src/components/portfolio-editor.tsx"), "utf8");
    assert.match(page, /applyShareFillDisplay\(quoted, shareUpdates, fillResults\)/);
    assert.match(page, /shareFillWrite\(current, update, null\)/);
    assert.match(page, /\.select\("id"\)/);
    assert.doesNotMatch(page, /shares: update\.shares, amount: update\.amount \} : holding/);
    assert.doesNotMatch(page, /update\(\{ shares: update\.shares, amount: update\.amount \}\)/);
    assert.match(editor, /Stored shares \{holding\.shares == null \? "—" : holding\.shares\}/);
    assert.match(editor, /Provisional shares \$\{holding\.provisionalShares\} \(not saved\)/);
    assert.match(editor, /holding\.shareNotice/);
    assert.match(editor, /Value and gain use provisional shares and are not based on a stored share count/);
    assert.match(editor, /result\.error\.code === "55000"/);
    assert.match(editor, /The stored share count is preserved and was not recalculated/);
  });
});
