import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { connect as tlsConnect, createServer as createTlsServer } from "node:tls";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import {
  assertRestrictedIngestUrl,
  loadRestrictedIngestCa,
  restrictedIngestClientConfig,
  restrictedIngestTlsOptions,
} from "./sec-ticker-ingest-client";

const ROOT = process.cwd();
const FIXTURE_SCRIPT = path.join(ROOT, "src/lib/sec-ticker-ingest-tls-fixtures.py");

let fixtureDir = "";

function handshake(options: {
  port: number;
  servername: string;
  ca?: string;
}): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect(
      {
        host: "127.0.0.1",
        port: options.port,
        servername: options.servername,
        ca: options.ca,
        rejectUnauthorized: true,
      },
      () => {
        socket.end();
        resolve();
      },
    );
    socket.on("error", reject);
  });
}

async function listenTls(keyPath: string, certPath: string): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createTlsServer(
    {
      key: readFileSync(keyPath),
      cert: readFileSync(certPath),
    },
    (socket) => {
      socket.end("ok");
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("tls test server failed");
  return {
    port: address.port,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function clientSsl(config: ReturnType<typeof restrictedIngestClientConfig>) {
  const client = new Client(config);
  return (client as unknown as { connectionParameters: { ssl: { ca?: string; rejectUnauthorized?: boolean; checkServerIdentity?: unknown } } })
    .connectionParameters.ssl;
}

describe("restricted ingest TLS client", () => {
  before(() => {
    fixtureDir = mkdtempSync(path.join(tmpdir(), "sec-ingest-tls-"));
    execFileSync("python", [FIXTURE_SCRIPT, fixtureDir], { encoding: "utf8" });
  });

  after(() => {
    if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("loads a correct PEM CA bundle", () => {
    const pem = loadRestrictedIngestCa(path.join(fixtureDir, "ca.pem"));
    assert.match(pem, /BEGIN CERTIFICATE/);
    assert.equal(pem.includes("PRIVATE KEY"), false);
  });

  it("fails clearly when the CA file is missing", () => {
    assert.throws(() => loadRestrictedIngestCa(path.join(fixtureDir, "missing.pem")), /unavailable/);
  });

  it("fails clearly when the CA PEM is malformed", () => {
    assert.throws(() => loadRestrictedIngestCa(path.join(fixtureDir, "malformed.pem")), /malformed/);
  });

  it("fails safely when CA configuration is empty", () => {
    assert.throws(() => loadRestrictedIngestCa(""), /unavailable/);
    assert.throws(() => loadRestrictedIngestCa(path.join(fixtureDir, "empty.pem")), /empty/);
  });

  it("keeps TLS verification and hostname verification enabled", () => {
    const pem = loadRestrictedIngestCa(path.join(fixtureDir, "ca.pem"));
    const options = restrictedIngestTlsOptions(pem);
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(typeof options.checkServerIdentity, "function");
    assert.equal(options.ca, pem);
  });

  it("passes the intended CA bundle to the pg client", () => {
    const previous = process.env.SEC_TICKER_INGEST_SSL_CA;
    process.env.SEC_TICKER_INGEST_SSL_CA = path.join(fixtureDir, "ca.pem");
    try {
      const config = restrictedIngestClientConfig(
        "postgresql://sec_ticker_ingest.ynuflqniiwkpcxjtbnto:placeholder@db.example:5432/postgres?sslmode=require",
      );
      const ssl = clientSsl(config);
      assert.equal(ssl.rejectUnauthorized, true);
      assert.equal(ssl.ca, loadRestrictedIngestCa(path.join(fixtureDir, "ca.pem")));
      assert.equal(typeof ssl.checkServerIdentity, "function");
      assert.equal(String(config.connectionString).includes("sslmode="), false);
    } finally {
      if (previous === undefined) delete process.env.SEC_TICKER_INGEST_SSL_CA;
      else process.env.SEC_TICKER_INGEST_SSL_CA = previous;
    }
  });

  it("prevents connection-string parameters from disabling verification", () => {
    const previous = process.env.SEC_TICKER_INGEST_SSL_CA;
    process.env.SEC_TICKER_INGEST_SSL_CA = path.join(fixtureDir, "ca.pem");
    try {
      assert.throws(
        () =>
          restrictedIngestClientConfig(
            "postgresql://sec_ticker_ingest.ynuflqniiwkpcxjtbnto:placeholder@db.example:5432/postgres?sslmode=no-verify",
          ),
        /insecure TLS modes/,
      );
      const config = restrictedIngestClientConfig(
        "postgresql://sec_ticker_ingest.ynuflqniiwkpcxjtbnto:placeholder@db.example:5432/postgres?sslmode=require&uselibpqcompat=true",
      );
      const ssl = clientSsl(config);
      assert.equal(ssl.rejectUnauthorized, true);
      assert.ok(ssl.ca);
    } finally {
      if (previous === undefined) delete process.env.SEC_TICKER_INGEST_SSL_CA;
      else process.env.SEC_TICKER_INGEST_SSL_CA = previous;
    }
  });

  it("rejects unrestricted database identities", () => {
    assert.throws(
      () => assertRestrictedIngestUrl("postgresql://service_role:placeholder@db.example:5432/postgres"),
      /sec_ticker_ingest/,
    );
    assert.throws(
      () => assertRestrictedIngestUrl("postgresql://postgres:placeholder@127.0.0.1:5432/postgres"),
      /sec_ticker_ingest/,
    );
  });

  it("does not expose secrets or certificate contents in errors", () => {
    try {
      loadRestrictedIngestCa(path.join(fixtureDir, "malformed.pem"));
      assert.fail("expected malformed CA failure");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      assert.equal(message.includes("BEGIN CERTIFICATE"), false);
      assert.equal(message.includes("PRIVATE KEY"), false);
      assert.equal(message.includes("placeholder"), false);
    }
  });

  it("accepts a trusted certificate and rejects untrusted, wrong-host, and missing CA", async () => {
    const caPem = loadRestrictedIngestCa(path.join(fixtureDir, "ca.pem"));
    const trusted = await listenTls(path.join(fixtureDir, "server.key"), path.join(fixtureDir, "server.pem"));
    const untrusted = await listenTls(
      path.join(fixtureDir, "untrusted-server.key"),
      path.join(fixtureDir, "untrusted-server.pem"),
    );
    const wrongHost = await listenTls(path.join(fixtureDir, "wrong-host.key"), path.join(fixtureDir, "wrong-host.pem"));
    try {
      await handshake({ port: trusted.port, servername: "localhost", ca: caPem });
      await assert.rejects(() => handshake({ port: untrusted.port, servername: "localhost", ca: caPem }));
      await assert.rejects(() => handshake({ port: wrongHost.port, servername: "localhost", ca: caPem }));
      await assert.rejects(() => handshake({ port: trusted.port, servername: "localhost" }));
    } finally {
      await trusted.close();
      await untrusted.close();
      await wrongHost.close();
    }
  });
});
