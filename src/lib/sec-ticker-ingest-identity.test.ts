import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { assertRestrictedIngestUrl } from "./sec-ticker-ingest-client";

const ROOT = process.cwd();

describe("restricted ingest identity guards", () => {
  it("accepts the isolated test login URL", () => {
    assert.doesNotThrow(() =>
      assertRestrictedIngestUrl(
        "postgresql://sec_ticker_ingest.ynuflqniiwkpcxjtbnto:placeholder@aws-0-us-east-1.pooler.supabase.com:5432/postgres",
      ),
    );
  });

  it("rejects production URLs", () => {
    assert.throws(
      () =>
        assertRestrictedIngestUrl(
          "postgresql://sec_ticker_ingest.egmjrygfanjnsfldzmsy:placeholder@aws-1-us-east-2.pooler.supabase.com:5432/postgres",
        ),
      /production execution is blocked/,
    );
  });

  it("rejects service_role and unexpected logins", () => {
    assert.throws(
      () => assertRestrictedIngestUrl("postgresql://service_role:placeholder@127.0.0.1:5432/postgres"),
      /sec_ticker_ingest/,
    );
    assert.throws(
      () => assertRestrictedIngestUrl("https://ynuflqniiwkpcxjtbnto.supabase.co"),
      /Postgres login URL/,
    );
  });

  it("does not fall back to direct table upsert or service_role", () => {
    const files = [
      "scripts/ingest-sec-ticker.ts",
      "scripts/ingest-sec-ticker-production.ts",
      "src/lib/sec-ticker-ingest-client.ts",
      "src/lib/sec-ticker-ingest.ts",
      "src/lib/sec-ticker-production.ts",
    ];
    for (const file of files) {
      const source = readFileSync(path.join(ROOT, file), "utf8");
      assert.doesNotMatch(source, /requireAdmin\(/);
      assert.doesNotMatch(source, /SUPABASE_SERVICE_ROLE_KEY/);
      assert.doesNotMatch(source, /\.upsert\(/);
    }
    const client = readFileSync(path.join(ROOT, "src/lib/sec-ticker-ingest-client.ts"), "utf8");
    assert.match(client, /upsert_sec_ticker_facts/);
    const cli = readFileSync(path.join(ROOT, "scripts/ingest-sec-ticker.ts"), "utf8");
    assert.match(cli, /createRestrictedIngestClient/);
    assert.match(cli, /production execution is blocked/);
  });

  it("keeps the bulk ingestion script unchanged by this identity path", () => {
    const source = readFileSync(path.join(ROOT, "scripts/ingest-sec.ts"), "utf8");
    assert.doesNotMatch(source, /sec_ticker_ingest/);
    assert.doesNotMatch(source, /upsert_sec_ticker_facts/);
  });
});
