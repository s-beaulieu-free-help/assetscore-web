import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { RANKING_PUBLICATION_CONFIRMATION, RANKING_PUBLICATION_CONFIRMATION_ENV } from "../../scripts/ranking-publication-gate";
import { lastExpectedUsSession } from "./us-market-calendar";

const ROOT = process.cwd();
const DATA_FILES = ["top-rated.json", "score-history.json"];
type SnapshotMode = "fail" | "partial" | "store";

function digest(file: string) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function body(request: IncomingMessage) {
  return new Promise<string>((resolve) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => resolve(text));
  });
}

describe("X5.35 ranking publication fails closed on snapshot persistence", () => {
  let server: Server;
  let mode: SnapshotMode = "store";
  let snapshotPosts: number[] = [];
  let postUrls: string[] = [];
  let supabaseUrl = "";
  let workdir = "";

  before(async () => {
    server = createServer(async (request, response) => {
      if (!/^\/rest\/v1\/[a-z_]+(\?|$)/.test(request.url ?? "")) {
        if (request.method === "POST") postUrls.push(request.url ?? "");
        response.writeHead(404, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ message: "Not found" }));
        return;
      }
      if (request.method === "POST" && request.url?.startsWith("/rest/v1/score_snapshots")) {
        postUrls.push(request.url);
        const rows = JSON.parse(await body(request)) as { symbol: string }[];
        snapshotPosts.push(rows.length);
        if (mode === "fail") {
          response.writeHead(403, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ message: "permission denied for table score_snapshots" }));
          return;
        }
        const stored = mode === "partial" ? rows.slice(1) : rows;
        response.writeHead(201, { "Content-Type": "application/json" });
        response.end(JSON.stringify(stored.map((row) => ({ symbol: row.symbol }))));
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      const aapl = request.url?.includes("ticker=eq.AAPL&") ?? false;
      if (aapl && request.url?.startsWith("/rest/v1/latest_prices?")) {
        response.end(JSON.stringify([{ close: 250, trading_date: lastExpectedUsSession(), exchange: "XNAS", validation_status: "valid" }]));
      } else if (aapl && request.url?.startsWith("/rest/v1/normalized_price_bars?")) {
        response.end(JSON.stringify([
          { trading_date: "2025-12-15", high: 280, low: 200, close: 230 },
          { trading_date: "2026-12-22", high: 260, low: 240, close: 250 },
        ]));
      } else if (aapl && request.url?.startsWith("/rest/v1/sec_statement_facts?")) {
        const period_end = "2026-09-26";
        const metric = (concept: string, value: number) => ({
          concept: `metric:${concept}`,
          value,
          period_end,
          validation_status: "valid",
          filed: "2026-11-03",
          method: "annual",
          limitation: null,
        });
        response.end(JSON.stringify([
          metric("annual_revenue", 400_000_000_000),
          metric("revenue_growth", 0.08),
          metric("net_margin", 0.25),
          metric("current_ratio", 1.02),
          metric("total_debt", 100_000_000_000),
          metric("operating_income", 120_000_000_000),
          metric("shareholders_equity", 70_000_000_000),
          metric("operating_cash_flow", 110_000_000_000),
          metric("ttm_diluted_eps", 7),
          metric("shares_outstanding", 15_000_000_000),
        ]));
      } else {
        response.end("[]");
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    supabaseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (workdir) rmSync(workdir, { recursive: true, force: true });
  });

  async function publish(snapshotMode: SnapshotMode, urlSuffix = "") {
    mode = snapshotMode;
    snapshotPosts = [];
    postUrls = [];
    if (workdir) rmSync(workdir, { recursive: true, force: true });
    workdir = mkdtempSync(path.join(tmpdir(), "x535-snapshot-"));
    const dataDir = path.join(workdir, "src", "data");
    mkdirSync(dataDir, { recursive: true });
    for (const file of DATA_FILES) copyFileSync(path.join(ROOT, "src", "data", file), path.join(dataDir, file));
    cpSync(path.join(ROOT, "shadow", "marketstack", "reports"), path.join(workdir, "shadow", "marketstack", "reports"), { recursive: true });
    const beforeDigests = DATA_FILES.map((file) => digest(path.join(dataDir, file)));
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("GITHUB_") || key.startsWith("SUPABASE_") || key === RANKING_PUBLICATION_CONFIRMATION_ENV) delete env[key];
    }
    Object.assign(env, {
      SUPABASE_URL: `${supabaseUrl}${urlSuffix}`,
      SUPABASE_SERVICE_ROLE_KEY: "test-only-key",
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      [RANKING_PUBLICATION_CONFIRMATION_ENV]: RANKING_PUBLICATION_CONFIRMATION,
      ASSETSCORE_EVIDENCE_ADAPTER: "filesystem",
    });
    const child = spawn(
      process.execPath,
      [
        path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs"),
        "--tsconfig",
        path.join(ROOT, "tsconfig.json"),
        path.join(ROOT, "scripts", "publish-top-rated.ts"),
        "--force",
      ],
      { cwd: workdir, env },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    const afterDigests = DATA_FILES.map((file) => digest(path.join(dataDir, file)));
    return {
      code,
      stdout,
      stderr,
      posts: [...snapshotPosts],
      postUrls: [...postUrls],
      unchanged: beforeDigests.every((value, index) => value === afterDigests[index]),
    };
  }

  it("writes no dataset file and exits non-zero when the snapshot upsert is refused", { timeout: 120_000 }, async () => {
    const result = await publish("fail");
    assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /Snapshot upsert returned 403\. Nothing was published\./);
    assert.equal(result.posts.length, 1);
    assert.ok((result.posts[0] ?? 0) > 0);
    assert.equal(result.unchanged, true);
  });

  it("writes no dataset file and exits non-zero when fewer rows are stored than sent", { timeout: 120_000 }, async () => {
    const result = await publish("partial");
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, /Snapshot upsert stored \d+ of \d+ rows\. Nothing was published\./);
    assert.equal(result.posts.length, 1);
    assert.equal(result.unchanged, true);
  });

  it("sends every snapshot in one request and writes the dataset only after it is stored", { timeout: 120_000 }, async () => {
    const result = await publish("store");
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.posts.length, 1);
    assert.match(result.stdout, new RegExp(`Upserted ${result.posts[0]} score snapshots\\.`));
    assert.equal(result.unchanged, false);
  });

  for (const suffix of ["/rest/v1", "/rest/v1/"]) {
    it(`posts snapshots to a single /rest/v1/score_snapshots when SUPABASE_URL ends in ${suffix}`, { timeout: 120_000 }, async () => {
      const result = await publish("store", suffix);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.postUrls.length, 1);
      const url = result.postUrls[0] ?? "";
      assert.match(url, /^\/rest\/v1\/score_snapshots\?on_conflict=symbol,as_of,methodology_version&select=symbol$/);
      assert.equal(url.split("/rest/v1").length - 1, 1);
      assert.equal(result.unchanged, false);
    });
  }

  it("posts snapshots to a single /rest/v1/score_snapshots when SUPABASE_URL has no /rest/v1", { timeout: 120_000 }, async () => {
    const result = await publish("store");
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.postUrls, ["/rest/v1/score_snapshots?on_conflict=symbol,as_of,methodology_version&select=symbol"]);
  });

  it("still writes nothing when a /rest/v1 SUPABASE_URL meets a refused snapshot upsert", { timeout: 120_000 }, async () => {
    const result = await publish("fail", "/rest/v1");
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, /Snapshot upsert returned 403\. Nothing was published\./);
    assert.equal(result.postUrls.length, 1);
    assert.equal(result.unchanged, true);
  });

  it("commits the dataset only from a step that runs after a successful publish", () => {
    const workflow = readFileSync(path.join(ROOT, ".github", "workflows", "publish-rankings.yml"), "utf8");
    const publishStep = workflow.indexOf("run: npx tsx scripts/publish-top-rated.ts");
    const saveStep = workflow.indexOf("- name: Save the dataset when it changes");
    assert.ok(publishStep > 0 && saveStep > publishStep);
    const save = workflow.slice(saveStep);
    assert.doesNotMatch(save, /\bif:|continue-on-error/);
    assert.match(save, /git add src\/data\/top-rated\.json src\/data\/score-history\.json\r?\n/);
    assert.match(save, /if git diff --cached --quiet; then/);
  });
});
