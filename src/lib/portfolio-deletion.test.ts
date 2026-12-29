import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DeletionNotice } from "../components/deletion-notice";
import {
  classifyDeletion,
  DELETION_BLOCKED_DB_MESSAGE,
  DELETION_BLOCKED_SQLSTATE,
  deletionBlockedMessage,
  deletionConfirmation,
  isDeletionBlocked,
  performDeletion,
  type DeletionTarget,
} from "./portfolio-deletion";

const blocked = { code: DELETION_BLOCKED_SQLSTATE, message: DELETION_BLOCKED_DB_MESSAGE };
const targets: DeletionTarget[] = ["holding", "portfolio", "account"];
const read = (rel: string) => readFileSync(path.join(process.cwd(), rel), "utf8");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(name) && !/\.test\./.test(name) ? [full] : [];
  });
}

describe("portfolio deletion behavior", () => {
  it("renders the blocked-deletion message for holding, portfolio, and account deletion", async () => {
    for (const target of targets) {
      const outcome = await performDeletion(target, async () => ({ error: blocked, data: null }), target === "account" ? undefined : "row");
      assert.ok(outcome.status === "blocked");
      const html = renderToStaticMarkup(createElement(DeletionNotice, { message: outcome.message }));
      assert.match(html, /role="alert"/);
      assert.match(html, /was not deleted/);
      assert.match(html, /Deletion is blocked because unresolved historical portfolio data remains/);
      assert.doesNotMatch(html, /repair|reinitiali|recalculat|Stock removed/i);
    }
  });

  it("keeps unrelated errors distinguishable from the blocked-deletion refusal", () => {
    const unrelated = [
      { code: "42501", message: "permission denied for table portfolio_stocks" },
      { code: DELETION_BLOCKED_SQLSTATE, message: "some other error" },
      { code: "P0001", message: DELETION_BLOCKED_DB_MESSAGE },
      { code: "", message: "TypeError: fetch failed" },
    ];
    for (const error of unrelated) {
      assert.equal(isDeletionBlocked(error), false);
      const outcome = classifyDeletion("holding", { error }, "row");
      assert.deepEqual(outcome, { status: "failed", message: error.message });
    }
  });

  it("reports thrown network failures and zero-row deletes as failures", async () => {
    const thrown = await performDeletion("portfolio", () => Promise.reject(new Error("network down")), "p1");
    assert.deepEqual(thrown, { status: "failed", message: "network down" });
    assert.equal(classifyDeletion("portfolio", { error: null, data: [] }, "p1").status, "failed");
    assert.equal(classifyDeletion("portfolio", { error: null, data: null }, "p1").status, "failed");
    assert.equal(classifyDeletion("holding", { error: null, data: [{ id: "other" }] }, "h1").status, "failed");
    assert.equal(classifyDeletion("account", { error: { code: "XX000", message: "" } }).status, "failed");
  });

  it("treats a portfolio_guard 55000 deletion refusal as blocked", () => {
    const outcome = classifyDeletion("account", {
      error: { code: "55000", message: "session_replication_role must be origin or local" },
    });
    assert.equal(isDeletionBlocked({ code: "55000", message: "portfolio_guard: legacy share count is preserved" }), true);
    assert.equal(classifyDeletion("holding", { error: { code: "55000", message: "portfolio_guard: deletion is blocked by unresolved legacy shares" } }, "h1").status, "blocked");
    assert.equal(outcome.status, "blocked");
  });

  it("reports success only after the database confirms the deletion", () => {
    assert.deepEqual(classifyDeletion("holding", { error: null, data: [{ id: "h1" }] }, "h1"), { status: "deleted" });
    assert.deepEqual(classifyDeletion("account", { error: null, data: null }), { status: "deleted" });
  });

  it("issues one deletion request and does not retry after a refusal", async () => {
    let calls = 0;
    const outcome = await performDeletion("holding", async () => {
      calls += 1;
      return { error: blocked };
    }, "h1");
    assert.equal(calls, 1);
    assert.deepEqual(outcome, { status: "blocked", message: deletionBlockedMessage("holding") });
  });

  it("states in each confirmation that deletion can be refused", () => {
    assert.match(deletionConfirmation("Remove this stock from the portfolio?"), /refused if unresolved historical portfolio data remains/);
  });

  it("routes every application deletion caller through the shared handler", () => {
    const editor = read("src/components/portfolio-editor.tsx");
    const account = read("src/components/account-settings.tsx");
    const holding = editor.slice(editor.indexOf("async function removeHolding"), editor.indexOf("async function complete"));
    const portfolio = editor.slice(editor.indexOf("export function DeletePortfolioButton"), editor.indexOf("function PortfolioSetup"));
    const closure = account.slice(account.indexOf("async function deleteAccount"), account.indexOf("return ("));
    for (const [body, success] of [[holding, "Stock removed."], [portfolio, 'router.push("/portfolios")'], [closure, "signOut()"]] as const) {
      assert.match(body, /performDeletion\(/);
      assert.match(body, /deletionConfirmation\(/);
      const guard = body.indexOf('if (outcome.status !== "deleted")');
      assert.ok(guard > 0);
      assert.ok(body.indexOf(success) > guard);
      assert.doesNotMatch(body, /rpc\("(?!delete_own_account)/);
    }
    assert.match(holding, /from\("portfolio_stocks"\)\.delete\(\)\.eq\("id", holdingId\)\.select\("id"\)/);
    assert.match(portfolio, /from\("portfolios"\)\.delete\(\)\.eq\("id", id\)\.select\("id"\)/);
    assert.match(portfolio, /<DeletionNotice message=\{message\}/);
    assert.match(account, /<DeletionNotice message=\{deleteMessage\}/);
  });

  it("finds no alternate application deletion path for holdings, portfolios, or accounts", () => {
    const hits: string[] = [];
    for (const file of sourceFiles(path.join(process.cwd(), "src"))) {
      const text = readFileSync(file, "utf8");
      const rel = path.relative(process.cwd(), file).replaceAll("\\", "/");
      const pattern = /from\(\s*["'`](portfolios|portfolio_stocks)["'`]\s*\)\s*\.delete\(|rpc\(\s*["'`](delete_own_account|delete_portfolios|remove_portfolio_holding)["'`]|deleteUser\(|auth\.admin/g;
      for (const match of text.matchAll(pattern)) hits.push(`${rel}:${match[1] ?? match[2] ?? match[0]}`);
    }
    assert.deepEqual(hits.sort(), [
      "src/components/account-settings.tsx:delete_own_account",
      "src/components/portfolio-editor.tsx:portfolio_stocks",
      "src/components/portfolio-editor.tsx:portfolios",
    ]);
  });
});
