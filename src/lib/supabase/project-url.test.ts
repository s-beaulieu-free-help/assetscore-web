import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  normalizeSupabaseProjectUrl,
  redactSupabaseUrl,
  resolveSupabaseProjectUrl,
} from "./project-url";

const PROJECT = "https://abcdefghijklmnop.supabase.co";

describe("normalizeSupabaseProjectUrl", () => {
  it("accepts a clean project origin", () => {
    assert.equal(normalizeSupabaseProjectUrl(PROJECT), PROJECT);
  });

  it("strips trailing slashes", () => {
    assert.equal(normalizeSupabaseProjectUrl(`${PROJECT}/`), PROJECT);
    assert.equal(normalizeSupabaseProjectUrl(`${PROJECT}///`), PROJECT);
  });

  it("strips a /rest/v1 suffix used by GitHub Actions publish scripts", () => {
    assert.equal(normalizeSupabaseProjectUrl(`${PROJECT}/rest/v1`), PROJECT);
    assert.equal(normalizeSupabaseProjectUrl(`${PROJECT}/rest/v1/`), PROJECT);
  });

  it("trims whitespace and surrounding quotes", () => {
    assert.equal(normalizeSupabaseProjectUrl(`  "${PROJECT}/rest/v1"  `), PROJECT);
  });

  it("rejects missing, non-https, and unexpected remaining paths", () => {
    assert.throws(() => normalizeSupabaseProjectUrl(""), /missing/i);
    assert.throws(() => normalizeSupabaseProjectUrl("not-a-url"), /malformed/i);
    assert.throws(() => normalizeSupabaseProjectUrl("http://example.supabase.co"), /HTTPS/i);
    assert.throws(() => normalizeSupabaseProjectUrl(`${PROJECT}/rest/v1/latest_prices`), /unexpected path/i);
    assert.throws(() => normalizeSupabaseProjectUrl(`${PROJECT}/auth/v1`), /unexpected path/i);
  });
});

describe("resolveSupabaseProjectUrl", () => {
  it("prefers NEXT_PUBLIC_SUPABASE_URL when both are set", () => {
    const result = resolveSupabaseProjectUrl({
      NEXT_PUBLIC_SUPABASE_URL: PROJECT,
      SUPABASE_URL: `${PROJECT}/rest/v1`,
    });
    assert.deepEqual(result, { url: PROJECT, source: "NEXT_PUBLIC_SUPABASE_URL" });
  });

  it("uses SUPABASE_URL in GitHub Actions style environments", () => {
    const result = resolveSupabaseProjectUrl({
      SUPABASE_URL: `${PROJECT}/rest/v1`,
    });
    assert.deepEqual(result, { url: PROJECT, source: "SUPABASE_URL" });
  });

  it("supports Production-style NEXT_PUBLIC_SUPABASE_URL only", () => {
    const result = resolveSupabaseProjectUrl({
      NEXT_PUBLIC_SUPABASE_URL: PROJECT,
    });
    assert.deepEqual(result, { url: PROJECT, source: "NEXT_PUBLIC_SUPABASE_URL" });
  });

  it("fails clearly when the URL is missing", () => {
    assert.throws(() => resolveSupabaseProjectUrl({}), /not set/i);
  });
});

describe("redactSupabaseUrl", () => {
  it("removes raw URLs and hostnames from error text", () => {
    const message = `latest_prices: request failed for ${PROJECT}/rest/v1/latest_prices`;
    const redacted = redactSupabaseUrl(message, `${PROJECT}/rest/v1`);
    assert.doesNotMatch(redacted, /abcdefghijklmnop/);
    assert.doesNotMatch(redacted, /https:\/\//);
    assert.match(redacted, /\[supabase-url\]|\[supabase-host\]/);
  });
});
