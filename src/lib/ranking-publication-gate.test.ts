import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  RANKING_PUBLICATION_CONFIRMATION,
  RANKING_PUBLICATION_CONFIRMATION_ENV,
  SCHEDULED_PUBLICATION_SUSPENDED_MESSAGE,
  rankingPublicationGate,
} from "../../scripts/ranking-publication-gate";

const ROOT = process.cwd();
const WORKFLOW = readFileSync(path.join(ROOT, ".github/workflows/publish-rankings.yml"), "utf8").replace(/\r\n/g, "\n");
const PUBLISHER = readFileSync(path.join(ROOT, "scripts/publish-top-rated.ts"), "utf8").replace(/\r\n/g, "\n");
const DATA_FILES = ["top-rated.json", "score-history.json"];

function digest(file: string) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function job(name: string) {
  const start = WORKFLOW.indexOf(`\n  ${name}:\n`);
  assert.ok(start >= 0, name);
  const next = WORKFLOW.slice(start + 1).search(/\n  [a-z][\w-]*:\n/);
  return next < 0 ? WORKFLOW.slice(start) : WORKFLOW.slice(start, start + 1 + next);
}

describe("ranking publication gate", () => {
  it("refuses scheduled runs even when a confirmation is present", () => {
    const gate = rankingPublicationGate({
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "schedule",
      [RANKING_PUBLICATION_CONFIRMATION_ENV]: RANKING_PUBLICATION_CONFIRMATION,
    });
    assert.deepEqual(gate, { allowed: false, reason: SCHEDULED_PUBLICATION_SUSPENDED_MESSAGE });
    assert.match(SCHEDULED_PUBLICATION_SUSPENDED_MESSAGE, /temporarily suspended pending explicit authorization/);
  });

  it("refuses manual runs without the exact confirmation", () => {
    for (const confirmation of [undefined, "", "publish rankings", " PUBLISH RANKINGS", "PUBLISH RANKINGS ", "yes"]) {
      const gate = rankingPublicationGate({
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "workflow_dispatch",
        [RANKING_PUBLICATION_CONFIRMATION_ENV]: confirmation,
      });
      assert.equal(gate.allowed, false, String(confirmation));
    }
    assert.equal(rankingPublicationGate({}).allowed, false);
  });

  it("refuses every other GitHub event", () => {
    for (const event of ["push", "pull_request", "repository_dispatch", "workflow_run", undefined]) {
      const gate = rankingPublicationGate({
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: event,
        [RANKING_PUBLICATION_CONFIRMATION_ENV]: RANKING_PUBLICATION_CONFIRMATION,
      });
      assert.equal(gate.allowed, false, String(event));
    }
  });

  it("allows only an exactly confirmed manual run", () => {
    assert.deepEqual(
      rankingPublicationGate({
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "workflow_dispatch",
        [RANKING_PUBLICATION_CONFIRMATION_ENV]: "PUBLISH RANKINGS",
      }),
      { allowed: true },
    );
    assert.deepEqual(rankingPublicationGate({ [RANKING_PUBLICATION_CONFIRMATION_ENV]: "PUBLISH RANKINGS" }), { allowed: true });
  });

  it("checks the gate before the publisher reads, fetches or writes anything", () => {
    const main = PUBLISHER.slice(PUBLISHER.indexOf("async function main()"));
    const gate = main.indexOf("rankingPublicationGate(process.env)");
    assert.ok(gate > 0);
    for (const marker of ["datasetIsCurrent()", "readFileSync(", "storedSnapshot(", "writeFile(", "writeFileSync(", "upsertSnapshots("]) {
      const position = main.indexOf(marker);
      assert.ok(position > gate, marker);
    }
    assert.match(main.slice(gate, main.indexOf("datasetIsCurrent()")), /if \(!gate\.allowed\)[\s\S]*process\.exitCode = 1;[\s\S]*return;/);
  });
});

describe("publish-rankings workflow gate", () => {
  it("keeps the schedule but routes it only to the gate job", () => {
    assert.match(WORKFLOW, /schedule:\n\s+# .*\n\s+- cron: "0 7 \* \* \*"/);
    const gate = job("gate");
    assert.match(gate, /permissions: \{\}/);
    assert.match(gate, /if \[ "\$EVENT_NAME" = "schedule" \]; then\n\s+echo "::notice::Automatic ranking publication is temporarily suspended pending explicit authorization\./);
    assert.match(gate, /echo "publish=false" >> "\$GITHUB_OUTPUT"\n\s+if \[ "\$EVENT_NAME" = "schedule" \]/);
    for (const forbidden of ["actions/checkout", "secrets.", "npx", "npm ", "git ", "publish-top-rated"]) {
      assert.equal(gate.includes(forbidden), false, forbidden);
    }
  });

  it("requires an explicit manual confirmation input with no publishing default", () => {
    assert.match(
      WORKFLOW,
      /workflow_dispatch:\n\s+inputs:\n\s+confirm_publication:\n\s+description: .*\n\s+required: true\n\s+default: ""\n\s+type: string/,
    );
    assert.match(job("gate"), /if \[ "\$CONFIRMATION" != "PUBLISH RANKINGS" \]; then\n[^\n]*\n\s+exit 1/);
  });

  it("puts publication, secrets, commit and push only behind the confirmed manual condition", () => {
    const publish = job("publish");
    assert.match(
      publish,
      /needs: gate\n\s+if: github\.event_name == 'workflow_dispatch' && needs\.gate\.outputs\.publish == 'true' && inputs\.confirm_publication == 'PUBLISH RANKINGS'\n/,
    );
    assert.match(publish, /ASSETSCORE_RANKING_PUBLISH_CONFIRM: \$\{\{ inputs\.confirm_publication \}\}/);
    assert.match(publish, /ASSETSCORE_EVIDENCE_ADAPTER: database/);
    assert.match(publish, /ASSETSCORE_EVIDENCE_DATABASE_URL: \$\{\{ secrets\.ASSETSCORE_EVIDENCE_DATABASE_URL \}\}/);
    assert.match(publish, /ASSETSCORE_EVIDENCE_DATABASE_SSL_CA: \$\{\{ secrets\.ASSETSCORE_EVIDENCE_DATABASE_SSL_CA \}\}/);
    assert.match(publish, /permissions:\n\s+contents: write/);
    const outsidePublish = WORKFLOW.replace(publish, "");
    for (const guarded of ["publish-top-rated", "secrets.", "git push", "git commit", "git add", "contents: write"]) {
      assert.equal(outsidePublish.includes(guarded), false, guarded);
    }
    assert.equal(WORKFLOW.match(/git push/g)?.length, 1);
    assert.match(WORKFLOW, /\npermissions:\n\s+contents: read\n/);
  });

  it("has no alternate workflow that publishes, writes or pushes rankings", () => {
    const directory = path.join(ROOT, ".github/workflows");
    for (const file of readdirSync(directory)) {
      if (file === "publish-rankings.yml") continue;
      const source = readFileSync(path.join(directory, file), "utf8");
      for (const forbidden of [
        "publish-top-rated",
        "record-published-history",
        "top-rated.json",
        "score-history.json",
        "score_snapshots",
        "git push",
        "git commit",
        "contents: write",
      ]) {
        assert.equal(source.includes(forbidden), false, `${file}: ${forbidden}`);
      }
    }
  });
});

describe("publish-top-rated script under the gate", () => {
  let server: Server;
  let requests: string[] = [];
  let supabaseUrl = "";
  let workdir = "";

  before(async () => {
    server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end("[]");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    supabaseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (workdir) rmSync(workdir, { recursive: true, force: true });
  });

  async function runPublisher(env: Record<string, string>, args: string[] = []) {
    requests = [];
    if (workdir) rmSync(workdir, { recursive: true, force: true });
    workdir = mkdtempSync(path.join(tmpdir(), "ranking-gate-"));
    const dataDir = path.join(workdir, "src", "data");
    mkdirSync(dataDir, { recursive: true });
    for (const file of DATA_FILES) copyFileSync(path.join(ROOT, "src", "data", file), path.join(dataDir, file));
    const before = DATA_FILES.map((file) => digest(path.join(dataDir, file)));
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(childEnv)) {
      if (key.startsWith("GITHUB_") || key.startsWith("SUPABASE_") || key === RANKING_PUBLICATION_CONFIRMATION_ENV) delete childEnv[key];
    }
    Object.assign(childEnv, { SUPABASE_URL: supabaseUrl, SUPABASE_SERVICE_ROLE_KEY: "test-only-key" }, env);
    const child = spawn(
      process.execPath,
      [
        path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs"),
        "--tsconfig",
        path.join(ROOT, "tsconfig.json"),
        path.join(ROOT, "scripts", "publish-top-rated.ts"),
        ...args,
      ],
      { cwd: workdir, env: childEnv },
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
      requests: [...requests],
      unchanged: before.every((value, index) => value === afterDigests[index]),
      files: readdirSync(dataDir).sort(),
    };
  }

  it("exits a scheduled run before any fetch, ranking write or snapshot upsert", { timeout: 60_000 }, async () => {
    const result = await runPublisher(
      { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "schedule", [RANKING_PUBLICATION_CONFIRMATION_ENV]: RANKING_PUBLICATION_CONFIRMATION },
      ["--force"],
    );
    assert.equal(result.code, 1);
    assert.match(result.stderr, /temporarily suspended pending explicit authorization/);
    assert.deepEqual(result.requests, []);
    assert.equal(result.unchanged, true);
    assert.deepEqual(result.files, DATA_FILES.slice().sort());
  });

  it("exits a manual run without confirmation before any fetch or write", { timeout: 60_000 }, async () => {
    const result = await runPublisher({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch" }, ["--force"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /requires ASSETSCORE_RANKING_PUBLISH_CONFIRM/);
    assert.deepEqual(result.requests, []);
    assert.equal(result.unchanged, true);
  });

  it("exits a manual run with an incorrect confirmation before any fetch or write", { timeout: 60_000 }, async () => {
    const result = await runPublisher(
      { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", [RANKING_PUBLICATION_CONFIRMATION_ENV]: "publish rankings" },
      ["--force"],
    );
    assert.equal(result.code, 1);
    assert.match(result.stderr, /requires ASSETSCORE_RANKING_PUBLISH_CONFIRM/);
    assert.deepEqual(result.requests, []);
    assert.equal(result.unchanged, true);
  });

  it("refuses a direct local invocation without confirmation", { timeout: 60_000 }, async () => {
    const result = await runPublisher({}, ["--force"]);
    assert.equal(result.code, 1);
    assert.deepEqual(result.requests, []);
    assert.equal(result.unchanged, true);
  });

  it("lets a confirmed manual run reach the existing publication path", { timeout: 60_000 }, async () => {
    const result = await runPublisher(
      { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", [RANKING_PUBLICATION_CONFIRMATION_ENV]: RANKING_PUBLICATION_CONFIRMATION },
      ["--probe"],
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /constituents from last-known-good cache/);
    assert.deepEqual(result.requests, []);
    assert.equal(result.unchanged, true);
  });
});
