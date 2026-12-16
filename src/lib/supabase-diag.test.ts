import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { diagTokenAuthorized, runSupabaseAdminDiag } from "./supabase-diag";

const TOKEN = "test-diag-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function adminStub(outcome: "ok" | "not-found" | "query-failed" | "throw"): () => SupabaseClient {
  return () =>
    ({
      from() {
        return {
          select() {
            return this;
          },
          eq() {
            return this;
          },
          async maybeSingle() {
            if (outcome === "throw") throw new Error("should stay sanitized");
            if (outcome === "query-failed") return { data: null, error: { message: "secret db detail" } };
            if (outcome === "not-found") return { data: null, error: null };
            return { data: { ticker: "AAPL" }, error: null };
          },
        };
      },
    }) as unknown as SupabaseClient;
}

describe("supabase admin diagnostic", () => {
  it("rejects missing token before any admin call", async () => {
    let created = false;
    const result = await runSupabaseAdminDiag(null, {
      expectedToken: TOKEN,
      createAdmin: () => {
        created = true;
        return null;
      },
    });
    assert.equal(created, false);
    assert.equal(result.status, 401);
    assert.equal(result.body.code, "unauthorized");
    assert.equal(result.body.admin_client_initialized, false);
    assert.equal(result.body.database_read, false);
  });

  it("rejects incorrect token before any admin call", async () => {
    let created = false;
    const result = await runSupabaseAdminDiag("wrong-token", {
      expectedToken: TOKEN,
      createAdmin: () => {
        created = true;
        return null;
      },
    });
    assert.equal(created, false);
    assert.equal(result.status, 401);
    assert.equal(result.body.code, "unauthorized");
  });

  it("returns sanitized failure when admin client cannot initialize", async () => {
    const result = await runSupabaseAdminDiag(TOKEN, {
      expectedToken: TOKEN,
      createAdmin: () => null,
    });
    assert.equal(result.status, 503);
    assert.equal(result.body.status, "error");
    assert.equal(result.body.code, "admin-unavailable");
    assert.equal(result.body.admin_client_initialized, false);
    assert.equal(result.body.database_read, false);
    assert.equal(result.body.table, "latest_prices");
    assert.equal(result.body.symbol, "AAPL");
    assert.equal(JSON.stringify(result.body).includes(TOKEN), false);
  });

  it("returns minimal success when the read-only AAPL query works", async () => {
    const result = await runSupabaseAdminDiag(TOKEN, {
      expectedToken: TOKEN,
      createAdmin: adminStub("ok"),
    });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, {
      status: "ok",
      admin_client_initialized: true,
      database_read: true,
      table: "latest_prices",
      symbol: "AAPL",
    });
    assert.equal("close" in result.body, false);
    assert.equal("price" in result.body, false);
  });

  it("returns sanitized not-found without row payloads", async () => {
    const result = await runSupabaseAdminDiag(TOKEN, {
      expectedToken: TOKEN,
      createAdmin: adminStub("not-found"),
    });
    assert.equal(result.status, 404);
    assert.equal(result.body.code, "not-found");
    assert.equal(result.body.admin_client_initialized, true);
    assert.equal(result.body.database_read, false);
    assert.equal(JSON.stringify(result.body).includes("secret"), false);
  });

  it("returns sanitized query-failed without database error details", async () => {
    const result = await runSupabaseAdminDiag(TOKEN, {
      expectedToken: TOKEN,
      createAdmin: adminStub("query-failed"),
    });
    assert.equal(result.status, 503);
    assert.equal(result.body.code, "query-failed");
    assert.equal(JSON.stringify(result.body).includes("secret db detail"), false);
  });

  it("sanitizes unexpected query exceptions", async () => {
    const result = await runSupabaseAdminDiag(TOKEN, {
      expectedToken: TOKEN,
      createAdmin: adminStub("throw"),
    });
    assert.equal(result.status, 503);
    assert.equal(result.body.code, "query-failed");
    assert.equal(JSON.stringify(result.body).includes("should stay sanitized"), false);
  });

  it("authorizes only exact matching tokens", () => {
    assert.equal(diagTokenAuthorized(TOKEN, TOKEN), true);
    assert.equal(diagTokenAuthorized("nope", TOKEN), false);
    assert.equal(diagTokenAuthorized(null, TOKEN), false);
  });
});
