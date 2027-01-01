import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const ROOT = process.cwd();

function read(rel: string) {
  return readFileSync(path.join(ROOT, rel), "utf8");
}

function walk(dir: string, files: string[] = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".next") continue;
      walk(full, files);
    } else if (/\.(ts|tsx|sql)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

describe("Stage B3.2 portfolio mutation-path static audit", () => {
  it("finds every application write to portfolio_stocks", () => {
    const editor = read("src/components/portfolio-editor.tsx");
    const page = read("src/app/portfolios/[id]/page.tsx");
    assert.match(editor, /from\("portfolio_stocks"\)\.insert/);
    assert.match(editor, /from\("portfolio_stocks"\)\.update\(\{ allocation: weights\[index\] \}\)/);
    assert.match(editor, /holdingAllocationWrite\(entered\)/);
    assert.match(editor, /holdingAmountWrite\(holding, amount, null, holding\.freezeKnown !== false\)/);
    assert.match(editor, /from\("portfolio_stocks"\)\.delete\(\)\.eq\("id", holdingId\)/);
    assert.match(editor, /rpc\("complete_portfolio"/);
    assert.match(page, /shareFillWrite\(current, update, null\)/);
    assert.doesNotMatch(editor, /update\(\{ allocation: entered, shares \}\)/);
    assert.doesNotMatch(editor, /update\(\{ amount, shares \}\)/);
    assert.doesNotMatch(page, /update\(\{ shares: update\.shares, amount: update\.amount \}\)/);
  });

  it("shows those writes are direct table mutations, not an allocation RPC", () => {
    const editor = read("src/components/portfolio-editor.tsx");
    assert.doesNotMatch(editor, /rpc\("(?!complete_portfolio)[^"]*portfolio/);
    assert.match(editor, /createSupabaseBrowser\(\)/);
  });

  it("records that the holdings RLS policy does not check portfolio status", () => {
    const sql = read("supabase/migrations/20261125010000_user_features.sql");
    const policy = sql.slice(sql.indexOf("assetscore_holdings_own"), sql.indexOf("assetscore_holdings_public_read"));
    assert.match(policy, /portfolios\.user_id = auth\.uid\(\)/);
    assert.doesNotMatch(policy, /status/);
  });

  it("records that complete_portfolio locks portfolios and sums unlocked child rows", () => {
    const draft = read("supabase/manual/b3_unsafe_definer_hardening.sql");
    const production = read("src/lib/m5-phase12-stage-b3-security.test.ts");
    assert.match(draft, /from public\.portfolios[\s\S]*for update/);
    assert.match(draft, /from public\.portfolio_stocks/);
    assert.doesNotMatch(draft, /from public\.portfolio_stocks[\s\S]*for update/);
    assert.match(draft, /pg_catalog\.abs\(v_total - 100\) > 0\.0001/);
    assert.match(production, /FROM public\.portfolio_stocks/);
    assert.doesNotMatch(production, /FROM public\.portfolio_stocks[\s\S]*FOR UPDATE/);
  });

  it("finds no repository trigger that locks the parent portfolio before child mutation", () => {
    const files = walk(path.join(ROOT, "supabase"));
    const hits = files.filter((file) => {
      const text = readFileSync(file, "utf8");
      return /create trigger/i.test(text) && /portfolio_stocks/.test(text) && /for update/i.test(text);
    });
    assert.deepEqual(hits, []);
    const holdingsTrigger = read("supabase/migrations/20261125020000_subscriptions.sql");
    assert.match(holdingsTrigger, /before insert or update on public\.portfolio_stocks/);
    assert.doesNotMatch(holdingsTrigger, /before insert or update or delete on public\.portfolio_stocks/);
  });

  it("keeps the UI completion lock out of the database write policies", () => {
    const editor = read("src/components/portfolio-editor.tsx");
    assert.match(editor, /const locked = status === "complete"/);
    assert.match(editor, /const editable = canEdit && !locked/);
    const page = read("src/app/portfolios/[id]/page.tsx");
    assert.match(page, /canEdit=\{owner && access\.canUseAdvancedPortfolioAnalysis\}/);
    const shareWrite = page.slice(
      page.indexOf("const shareUpdates"),
      page.indexOf("const holdings"),
    );
    assert.match(shareWrite, /from\("portfolio_stocks"\)\.update/);
    assert.doesNotMatch(shareWrite, /status/);
  });

  it("documents delete_own_account as a SECURITY DEFINER child-row delete", () => {
    const sql = read("supabase/migrations/20261125020000_subscriptions.sql");
    assert.match(sql, /delete from public\.portfolio_stocks/);
    assert.match(sql, /security definer/);
    const account = read("src/components/account-settings.tsx");
    assert.match(account, /rpc\("delete_own_account"\)/);
  });

  it("records that portfolio status can be rewritten without complete_portfolio", () => {
    const editor = read("src/components/portfolio-editor.tsx");
    assert.match(editor, /from\("portfolios"\)\.update\(\{ status: "draft" \}\)/);
    const grants = read("supabase/migrations/20261125010000_user_features.sql");
    assert.match(grants, /grant select, insert, update, delete on public\.portfolios to authenticated/);
    assert.match(grants, /grant select, insert, update, delete on public\.portfolio_stocks to authenticated/);
  });

  it("records local-versus-production SECURITY DEFINER path differences used by this stage", () => {
    const account = read("supabase/migrations/20261125020000_subscriptions.sql");
    const evaluation = read("supabase/migrations/20261201180000_free_evaluation_limit.sql");
    const pin = read("supabase/migrations/20261222192500_x535_definer_search_path.sql");
    assert.match(account, /create or replace function public\.delete_own_account\(\)[\s\S]*set search_path = public, auth/);
    assert.match(evaluation, /create or replace function public\.record_stock_evaluation\(p_ticker text\)[\s\S]*set search_path = public/);
    assert.match(pin, /public\.delete_own_account\(\)/);
    assert.match(pin, /public\.record_stock_evaluation\(text\)/);
    assert.doesNotMatch(pin, /complete_portfolio/);
    assert.doesNotMatch(pin, /handle_new_user/);
  });
});
