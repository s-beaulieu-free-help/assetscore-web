import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const ROOT = process.cwd();
const FROZEN = {
  "docs/m5-optimization-phase12-stage-b1-21/scope-b/candidate/sql/scope_b_deletion_only_v1.sql":
    "439feb24c7df8461d71cd24b24fd9c6a608659efee7fb23e2484b183cdb245bc",
  "docs/m5-optimization-phase12-stage-b1-21/scope-b/candidate/sql/scope_b_verify.sql":
    "5aac43595374da5253f88fb833e8dec81a3634ab8c29fa8714f4cdf27c790dc4",
  "docs/m5-optimization-phase12-stage-b1-21/scope-b/candidate/sql/scope_b_rollback.sql":
    "61b16ef48c837933a6483b190f3dd8cc77df7f042299bc9d3e361b32a1de4236",
  "docs/m5-optimization-phase12-stage-b1-21/scope-b/candidate/manifest.json":
    "978fcbd23391f1955e732e0ef759432fce63dc62936bdcf31c331c363682ab52",
  "docs/m5-optimization-phase12-stage-b1-21/scope-b/production/scope_b_production_install.sql":
    "6dd96d231a14c664222dcac37e6592872a7c8305cbf874b01d6e9dd241ed8753",
  "docs/m5-optimization-phase12-stage-b1-21/scope-b/production/scope_b_production_verify.sql":
    "a870c73b19b56d28b545ebef276301ef9c732dc62c73933acbe466a9c2b02dfd",
  "docs/m5-optimization-phase12-stage-b1-21/scope-b/production/scope_b_production_verify_v2.sql":
    "2a49865d152b687c4c8ec0bb2ad90355089e736f7279d7eb33e3dd3c4031a15a",
  "docs/m5-optimization-phase12-stage-b1-21/scope-b/production/scope_b_production_rollback.sql":
    "f1a831e0caaefb508da9b124a514b8ebf3b4bd0f86fd779440a9562693425216",
  "docs/m5-optimization-phase12-stage-b1-21/scope-b/validation/evidence/local-pg17-evidence.json":
    "017288867c09d4b0393bcf7f75b6276fec85aaee1cd0d5212717c2872bf33c81",
};

const REVISED = "docs/m5-optimization-phase12-stage-b1-21/scope-b/revised-v2";

function read(rel: string) {
  return readFileSync(path.join(ROOT, rel), "utf8");
}

function sha256(rel: string) {
  return createHash("sha256").update(readFileSync(path.join(ROOT, rel))).digest("hex");
}

function parentGuard(sql: string) {
  const match = sql.match(/create function portfolio_guard\.portfolio_parent_guard\(\)[\s\S]*?end \$\$;/);
  assert.ok(match, "portfolio_parent_guard is missing");
  return match[0];
}

describe("Scope B revised-v2 candidate", () => {
  it("preserves the frozen Scope B candidate, installer, verifiers, rollback, and Stage 5 evidence", () => {
    for (const [rel, hash] of Object.entries(FROZEN)) {
      assert.equal(sha256(rel), hash, rel);
    }
  });

  it("adds ENABLE ALWAYS portfolio-parent delete and truncate guards", () => {
    const candidate = read(`${REVISED}/sql/scope_b_deletion_only_v2.sql`);
    const installer = read(`${REVISED}/production/scope_b_production_install_v2.sql`);
    assert.equal(parentGuard(candidate), parentGuard(installer));
    for (const sql of [candidate, installer]) {
      assert.match(sql, /enable always trigger zz_portfolios_parent_delete/);
      assert.match(sql, /enable always trigger zz_portfolios_parent_truncate/);
      assert.match(sql, /portfolio deletion is blocked in replica mode/);
      assert.match(sql, /deletion is blocked by unresolved legacy shares/);
      assert.match(sql, /portfolio truncation is not allowed/);
      assert.match(sql, /session_replication_role must be origin or local/);
      assert.match(sql, /enable always trigger zz_portfolio_stocks_legacy_delete/);
    }
  });

  it("pins parent trigger definitions, enablement, ownership, definer settings, search_path, and privileges", () => {
    const verify = read(`${REVISED}/production/scope_b_production_verify_v3.sql`);
    assert.match(verify, /scope_b_production_verify_v3/);
    assert.match(verify, /pg_get_triggerdef\(t\.oid\)/);
    assert.match(verify, /zz_portfolios_parent_delete/);
    assert.match(verify, /zz_portfolios_parent_truncate/);
    assert.match(verify, /t\.tgenabled = v\.enabled/);
    assert.match(verify, /pg_get_userbyid\(c\.relowner\) = 'postgres'/);
    assert.match(verify, /p\.prosecdef/);
    assert.match(verify, /search_path=""/);
    assert.match(verify, /portfolio_guard\.portfolio_parent_guard\(\)/);
    assert.match(verify, /b825a5f61ff79f05bc7551c851f71048/);
    assert.match(verify, /fk_triggers_remain_ordinary/);
    assert.match(verify, /auth_users_scope_b_trigger_absent/);
    assert.match(verify, /After restore, re-run this verifier/);
  });

  it("documents residual replica auth.users deletion, superuser bypass, and restore requirements", () => {
    const review = read(`${REVISED}/review/revised-v2-review.md`);
    assert.match(review, /Replica-mode `auth\.users` deletion/);
    assert.match(review, /supabase_admin/);
    assert.match(review, /ENABLE ALWAYS/);
    assert.match(review, /Do not install/);
    const restore = read(`${REVISED}/production/scope_b_production_restore_verify_v2.sql`);
    assert.match(restore, /parent_delete_always/);
    assert.match(restore, /orphaned_holdings/);
    assert.match(restore, /orphaned_portfolios/);
  });

  it("preserves historical restore verifiers and pins restore verifier v3", () => {
    assert.equal(
      sha256(`${REVISED}/production/scope_b_production_restore_verify_v2.sql`),
      "e7f6fb056235d251f608f97449dba4cd2217944c88d92f8f755fb1ef6a39917f",
    );
    assert.equal(
      sha256(`${REVISED}/sql/scope_b_restore_verify_v2.sql`),
      "19ef0bef95eab0c5b2474f8407907e1513de0bdd7d16d55996f25b756b5240f7",
    );
    assert.equal(
      sha256(`${REVISED}/evidence/local-pg17-revised-v2.json`),
      "8f0f56db5d6805bb37fc9453c280827767c386570df5b822b97124270a47336e",
    );
    for (const rel of [
      `${REVISED}/sql/scope_b_restore_verify_v3.sql`,
      `${REVISED}/production/scope_b_production_restore_verify_v3.sql`,
    ]) {
      const sql = read(rel);
      assert.match(sql, /'passed'/);
      assert.match(sql, /holding_legacy_delete/);
      assert.match(sql, /holding_legacy_truncate/);
      assert.match(sql, /holding_legacy_preserve/);
      assert.match(sql, /holding_gate/);
      assert.match(sql, /pg_get_triggerdef\(t\.oid\)/);
      assert.match(sql, /t\.tgenabled = 'A'/);
      assert.match(sql, /portfolio_guard\.legacy_delete_guard\(\)/);
      assert.match(sql, /portfolio_guard\.legacy_share_preserve\(\)/);
      assert.match(sql, /portfolio_guard\.holding_gate\(\)/);
      assert.match(sql, /portfolio_guard\.portfolio_parent_guard\(\)/);
      assert.match(sql, /b825a5f61ff79f05bc7551c851f71048/);
      assert.match(sql, /778861523473d29be54d3a7f22ca8175/);
      assert.match(sql, /b39f255644f11f94168ac32b11f57633/);
      assert.match(sql, /aafe2a4626c9d819f003035c156d1596/);
      assert.match(sql, /fk_triggers_ordinary/);
      assert.match(sql, /no_orphaned_holdings/);
      assert.match(sql, /no_orphaned_portfolios/);
      assert.match(sql, /Replica-mode auth\.users deletion/);
      assert.match(sql, /supabase_admin/);
    }
    assert.match(read(`${REVISED}/sql/scope_b_restore_verify_v3.sql`), /scope_b_deletion_only_v2/);
    assert.match(read(`${REVISED}/production/scope_b_production_restore_verify_v3.sql`), /scope_b_production_deletion_v2/);
    const note = read(`${REVISED}/review/restore-verify-v3.md`);
    assert.match(note, /scope_b_deletion_only_v2/);
    assert.match(note, /scope_b_production_deletion_v2/);
    assert.match(note, /Replica-mode `auth\.users` deletion/);
    assert.match(note, /supabase_admin/);
  });
});
