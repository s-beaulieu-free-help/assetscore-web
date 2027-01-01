import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { Pool } from "pg";
import {
  C1_SQL_TIMEOUT_MS,
  connectManyBounded,
  endPoolBounded,
  readStdinPassword,
  withTimeout,
} from "./c1-readonly-runtime";

describe("C1 read-only runtime bounds", { concurrency: false }, () => {
  it("keeps the SQL timeout at five seconds", () => {
    assert.equal(C1_SQL_TIMEOUT_MS, 5_000);
  });

  it("times out a hung operation with the stage name", async () => {
    await assert.rejects(
      () => withTimeout(new Promise(() => undefined), 30, "tls handshake"),
      /tls handshake timed out after 30ms/,
    );
  });

  it("times out stdin when EOF never arrives", async () => {
    const stdin = new PassThrough();
    stdin.write("secret-value");
    await assert.rejects(
      () => readStdinPassword(stdin, 40),
      /stdin password delivery timed out after 40ms/,
    );
    stdin.end();
  });

  it("reads a password only after stdin closes", async () => {
    const stdin = new PassThrough();
    const pending = readStdinPassword(stdin, 200);
    stdin.end("local-secret\n");
    assert.equal(await pending, "local-secret");
  });

  it("releases acquired clients when a later pool checkout fails", async () => {
    let released = 0;
    let attempts = 0;
    await assert.rejects(
      () => connectManyBounded(async () => {
        attempts += 1;
        if (attempts > 2) throw new Error("timeout exceeded when trying to connect");
        return { release() { released += 1; } };
      }, 4, "batch pool checkout"),
      /batch pool checkout failed: timeout exceeded when trying to connect/,
    );
    assert.equal(released, 2);
  });

  it("times out a local refused database connection without contacting production", async () => {
    const pool = new Pool({
      host: "127.0.0.1",
      port: 1,
      database: "postgres",
      user: "c1_local_timeout_probe",
      connectionTimeoutMillis: 200,
      max: 1,
    });
    const started = Date.now();
    await assert.rejects(() => withTimeout(pool.connect(), 1_000, "database connection"));
    assert.equal(Date.now() - started < 1_000, true);
    await endPoolBounded(pool, 1_000);
  });

  it("bounds pool shutdown instead of waiting forever", async () => {
    await assert.rejects(
      () => endPoolBounded({ end: () => new Promise(() => undefined) }, 40),
      /pool shutdown failed: pool shutdown timed out after 40ms/,
    );
  });

  it("lets a stdin-reading child exit after stdin is closed", async () => {
    const child = spawn(process.execPath, ["-e", "process.stdin.resume(); process.stdin.on('end', () => process.exit(0));"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.stdin?.end("unused\n");
    const exited = await withTimeout(new Promise<number>((resolve) => {
      child.on("exit", (code) => resolve(code ?? 1));
    }), 1_000, "child process").catch((error) => {
      child.kill();
      throw error;
    });
    assert.equal(exited, 0);
  });

  it("kills a child that waits forever on open stdin", async () => {
    const child = spawn(process.execPath, ["-e", "process.stdin.resume();"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    await assert.rejects(
      () => withTimeout(new Promise((resolve) => child.on("exit", resolve)), 40, "child process"),
      /child process timed out after 40ms/,
    );
    child.kill();
  });
});
