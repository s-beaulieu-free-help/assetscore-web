import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const ROOT = process.cwd();
const ORIGINAL = "docs/m5-optimization-phase12-stage-b1-21/scope-b/production/scope_b_production_verify.sql";
const CURRENT = "docs/m5-optimization-phase12-stage-b1-21/scope-b/production/scope_b_production_verify_v2.sql";
const ORIGINAL_SHA256 = "a870c73b19b56d28b545ebef276301ef9c732dc62c73933acbe466a9c2b02dfd";

function read(rel: string) {
  return readFileSync(path.join(ROOT, rel), "utf8");
}

function sha256(rel: string) {
  return createHash("sha256").update(readFileSync(path.join(ROOT, rel))).digest("hex");
}

describe("Scope B production verifier O3 trigger pins", () => {
  it("preserves the superseded production verifier unchanged", () => {
    assert.equal(sha256(ORIGINAL), ORIGINAL_SHA256);
    assert.doesNotMatch(read(ORIGINAL), /pg_get_triggerdef/);
  });

  it("pins actual trigger definitions, ownership, enablement, and function identity", () => {
    const sql = read(CURRENT);
    assert.match(sql, /scope_b_production_verify_v2/);
    assert.match(sql, /Supersedes scope_b_production_verify\.sql/);
    assert.match(sql, /'supersedes', 'scope_b_production_verify\.sql'/);
    assert.match(sql, /pg_get_triggerdef\(t\.oid\)/);
    assert.doesNotMatch(sql, /pg_get_triggerdef\(t\.oid, true\)/);
    assert.match(sql, /pg_get_userbyid\(c\.relowner\) = 'postgres'/);
    assert.match(sql, /p\.oid = t\.tgfoid/);
    assert.match(sql, /CREATE TRIGGER zz_portfolio_stocks_legacy_delete BEFORE DELETE ON public\.portfolio_stocks FOR EACH ROW EXECUTE FUNCTION portfolio_guard\.legacy_delete_guard\(\)/);
    assert.match(sql, /CREATE TRIGGER zz_portfolio_stocks_legacy_truncate BEFORE TRUNCATE ON public\.portfolio_stocks FOR EACH STATEMENT EXECUTE FUNCTION portfolio_guard\.legacy_delete_guard\(\)/);
    assert.match(sql, /CREATE TRIGGER zz_portfolio_stocks_legacy_preserve BEFORE INSERT OR DELETE OR UPDATE ON public\.portfolio_stocks FOR EACH ROW EXECUTE FUNCTION portfolio_guard\.legacy_share_preserve\(\)/);
    assert.match(sql, /CREATE TRIGGER zzz_portfolio_stocks_gate BEFORE INSERT OR DELETE OR UPDATE ON public\.portfolio_stocks FOR EACH ROW EXECUTE FUNCTION portfolio_guard\.holding_gate\(\)/);
    assert.match(sql, /t\.tgenabled = v\.enabled/);
    assert.match(sql, /'zzz_portfolio_stocks_gate'[\s\S]*'O'/);
    assert.match(sql, /'zz_portfolio_stocks_legacy_delete'[\s\S]*'A'/);
  });

  it("fails closed when a trigger pin is missing or does not match", () => {
    const sql = read(CURRENT);
    assert.match(sql, /'scope_b_triggers', coalesce\(\(/);
    assert.match(sql, /bool_and\(ok\)/);
    assert.match(sql, /\), false\)/);
    assert.match(sql, /passed', coalesce\(\(select bool_and\(value::boolean\)/);
    assert.doesNotMatch(sql, /t\.tgname \|\| ' ' \|\| t\.tgenabled/);
  });
});
