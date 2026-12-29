import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  holdingAllocationWrite,
  holdingAmountWrite,
  holdingInsertWrite,
  shareFillWrite,
} from "./portfolio-holding-write";
import { classifyDeletion, isDeletionBlocked } from "./portfolio-deletion";

const freeze = {
  freeze_price: 100,
  freeze_price_date: "2026-12-24",
  freeze_source: "latest_prices" as const,
  freeze_currency: "USD",
  freeze_exchange: "NYSE",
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
  freezeKnown: true,
};

const unresolved = {
  ...empty,
  id: "legacy",
  shares: 1.25,
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(name) && !/\.test\./.test(name) ? [full] : [];
  });
}

describe("portfolio holding writes", () => {
  it("inserts without shares when no complete freeze set is available", () => {
    assert.deepEqual(holdingInsertWrite({
      portfolio_id: "p1",
      ticker: "AAPL",
      allocation: 100,
      amount: 250,
    }), {
      portfolio_id: "p1",
      ticker: "AAPL",
      allocation: 100,
      amount: 250,
      shares: null,
    });
  });

  it("persists a valid frozen-share insert and update", () => {
    assert.deepEqual(holdingInsertWrite({
      portfolio_id: "p1",
      ticker: "AAPL",
      allocation: 100,
      amount: 100,
      shares: 1,
      freeze,
      freezeColumnsAvailable: true,
    }), {
      portfolio_id: "p1",
      ticker: "AAPL",
      allocation: 100,
      amount: 100,
      shares: 1,
      ...freeze,
    });
    assert.deepEqual(holdingAmountWrite(empty, 200, freeze, true), {
      amount: 200,
      shares: 2,
      ...freeze,
    });
  });

  it("does not persist shares after an amount change without valid freeze data", () => {
    assert.deepEqual(holdingAmountWrite(empty, 180, null, true), {
      amount: 180,
      shares: null,
      freeze_price: null,
      freeze_price_date: null,
      freeze_source: null,
      freeze_currency: null,
      freeze_exchange: null,
    });
    assert.deepEqual(holdingAmountWrite({ ...empty, freezeKnown: false }, 180, freeze, false), {
      amount: 180,
      shares: null,
    });
    assert.deepEqual(holdingAmountWrite({ ...unresolved, freezeKnown: false }, 180, null, false), {
      amount: 180,
      shares: null,
    });
  });

  it("writes allocation without touching shares or freeze fields", () => {
    assert.deepEqual(holdingAllocationWrite(40), { allocation: 40 });
  });

  it("does not persist page-load share fill without a complete freeze set", () => {
    assert.equal(shareFillWrite(empty, { shares: 1, amount: 100 }, null), null);
    assert.deepEqual(shareFillWrite(empty, { shares: 1, amount: 100 }, freeze), {
      shares: 1,
      amount: 100,
      ...freeze,
    });
  });

  it("refuses to rewrite an unresolved holding", () => {
    assert.equal(holdingAmountWrite(unresolved, 180, null, true), null);
    assert.equal(shareFillWrite(unresolved, { shares: 2, amount: 180 }, freeze), null);
  });

  it("handles holding, portfolio, and account deletion refusals", () => {
    assert.equal(isDeletionBlocked({ code: "LSD01", message: "portfolio_guard: deletion is blocked by unresolved legacy shares" }), true);
    assert.equal(classifyDeletion("holding", { error: { code: "LSD01", message: "portfolio_guard: deletion is blocked by unresolved legacy shares" } }, "h1").status, "blocked");
    assert.equal(classifyDeletion("portfolio", { error: { code: "LSD01", message: "portfolio_guard: deletion is blocked by unresolved legacy shares" } }, "p1").status, "blocked");
    assert.equal(classifyDeletion("account", { error: { code: "55000", message: "session_replication_role must be origin or local" } }).status, "blocked");
  });

  it("finds no application write that persists shares without the freeze helper", () => {
    const hits: string[] = [];
    for (const file of sourceFiles(path.join(process.cwd(), "src"))) {
      const text = readFileSync(file, "utf8");
      const rel = path.relative(process.cwd(), file).replaceAll("\\", "/");
      if (/from\(\s*["']portfolio_stocks["']\s*\)\s*\.(insert|update|upsert)/.test(text)) hits.push(rel);
    }
    assert.deepEqual(hits.sort(), [
      "src/app/portfolios/[id]/page.tsx",
      "src/components/portfolio-editor.tsx",
    ]);
    const editor = readFileSync(path.join(process.cwd(), "src/components/portfolio-editor.tsx"), "utf8");
    const page = readFileSync(path.join(process.cwd(), "src/app/portfolios/[id]/page.tsx"), "utf8");
    assert.match(editor, /holdingInsertWrite\(/);
    assert.match(editor, /holdingAmountWrite\(/);
    assert.match(editor, /holdingAllocationWrite\(/);
    assert.match(page, /shareFillWrite\(/);
    assert.doesNotMatch(editor, /sharesForCost/);
    assert.doesNotMatch(page, /update\(\{ shares: update\.shares/);
  });
});
