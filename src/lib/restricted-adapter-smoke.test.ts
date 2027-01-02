import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  APPROVED_CA_SHA256,
  CANONICAL_SMOKE_ALLOWED_SQL,
  CANONICAL_SMOKE_DENIED_SQL,
  MARKET_SMOKE_ALLOWED_SQL,
  MARKET_SMOKE_DENIED_SQL,
  RESTRICTED_ADAPTER_SMOKE_REF,
  RESTRICTED_ADAPTER_SMOKE_SECRETS,
  assertApprovedCaFingerprint,
  assertRestrictedAdapterSmokeEnvironment,
  assertRestrictedSmokeSql,
  sanitizeSmokeError,
  sha256Upper,
} from "./restricted-adapter-smoke";

const ROOT = process.cwd();
const WORKFLOW = readFileSync(
  path.join(ROOT, ".github/workflows/restricted-adapter-smoke-test.yml"),
  "utf8",
).replace(/\r\n/g, "\n");
const SCRIPT = readFileSync(path.join(ROOT, "scripts/restricted-adapter-smoke-test.ts"), "utf8");
const HELPER = readFileSync(path.join(ROOT, "src/lib/restricted-adapter-smoke.ts"), "utf8");

describe("restricted adapter smoke-test workflow", () => {
  it("is manual-only, read-only, and pinned to the release branch", () => {
    assert.match(WORKFLOW, /^on:\n  workflow_dispatch:\n/m);
    assert.doesNotMatch(WORKFLOW, /^\s+(schedule|push|pull_request|workflow_call|repository_dispatch):/m);
    assert.match(WORKFLOW, /\npermissions:\n  contents: read\n/);
    assert.match(WORKFLOW, /environment: restricted-adapter-smoke/);
    assert.match(WORKFLOW, /github\.ref == 'refs\/heads\/release\/m5-canonical-foundation'/);
    assert.match(WORKFLOW, /npx --no-install tsx scripts\/restricted-adapter-smoke-test\.ts/);
    assert.doesNotMatch(WORKFLOW, /set -x/);
    assert.doesNotMatch(WORKFLOW, /contents: write/);
    assert.doesNotMatch(WORKFLOW, /publish-top-rated|PUBLISH RANKINGS|git push|git commit/);
  });

  it("exposes only the four restricted-role secrets and keeps the market adapter unset", () => {
    const secretRefs = [...WORKFLOW.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((match) => match[1]);
    assert.deepEqual(secretRefs.sort(), [...RESTRICTED_ADAPTER_SMOKE_SECRETS].sort());
    assert.doesNotMatch(WORKFLOW, /SUPABASE_URL|SUPABASE_SERVICE_ROLE_KEY|MARKETSTACK_API_KEY/);
    assert.doesNotMatch(WORKFLOW, /ASSETSCORE_MARKET_DATA_ADAPTER/);
    assert.doesNotMatch(WORKFLOW, /vars\./);
  });

  it("hashes both CA secrets before any database client is created", () => {
    const main = SCRIPT.slice(SCRIPT.indexOf("async function main"));
    const fingerprintIndex = main.indexOf("assertApprovedCaFingerprint(evidenceCa");
    const marketFingerprintIndex = main.indexOf("assertApprovedCaFingerprint(marketCa");
    const connectIndex = main.indexOf("await testRole");
    assert.ok(fingerprintIndex >= 0 && marketFingerprintIndex >= 0 && connectIndex >= 0);
    assert.ok(fingerprintIndex < connectIndex);
    assert.ok(marketFingerprintIndex < connectIndex);
    assert.match(SCRIPT, /assertApprovedCaFingerprint\(evidenceCa, "canonical"\)/);
    assert.match(SCRIPT, /assertApprovedCaFingerprint\(marketCa, "market"\)/);
    assert.equal(APPROVED_CA_SHA256, "700723581420DD1AC98FD7E9AC529F0EF210EADCAF87FC868A3AD7D114C2F3B7");
  });

  it("keeps identity, TLS, and unrelated-table checks on the same session", () => {
    assert.match(SCRIPT, /pool\.connect\(\)/);
    assert.match(SCRIPT, /RESTRICTED_DATABASE_READ_ONLY_SQL/);
    assert.match(SCRIPT, /RESTRICTED_DATABASE_IDENTITY_SQL/);
    assert.match(SCRIPT, /inspectTls\(client\)/);
    assert.match(SCRIPT, /canonical_scoring_read/);
    assert.match(SCRIPT, /market_data_scoring_read/);
    assert.match(SCRIPT, /transaction_read_only/);
    const tlsIndex = SCRIPT.indexOf("inspectTls(client)");
    const readOnlyIndex = SCRIPT.indexOf("await client.query(RESTRICTED_DATABASE_READ_ONLY_SQL)");
    const identityIndex = SCRIPT.indexOf("await client.query(RESTRICTED_DATABASE_IDENTITY_SQL)");
    const allowedIndex = SCRIPT.indexOf("await expectSelect(client, sql)");
    assert.ok(tlsIndex >= 0 && readOnlyIndex >= 0 && identityIndex >= 0 && allowedIndex >= 0);
    assert.ok(tlsIndex < readOnlyIndex);
    assert.ok(readOnlyIndex < identityIndex);
    assert.ok(identityIndex < allowedIndex);
    assert.doesNotMatch(SCRIPT, /SUPABASE_SERVICE_ROLE_KEY|createClient\(|service.role/i);
    assert.doesNotMatch(SCRIPT, /ASSETSCORE_MARKET_DATA_ADAPTER:\s*"database"/);
    assert.match(HELPER, /service-role credentials are forbidden/);
    assert.doesNotMatch(HELPER, /createClient\(/);
  });

  it("allows only minimal SELECT checks and rejects write SQL", () => {
    for (const sql of [
      ...CANONICAL_SMOKE_ALLOWED_SQL,
      ...CANONICAL_SMOKE_DENIED_SQL,
      ...MARKET_SMOKE_ALLOWED_SQL,
      ...MARKET_SMOKE_DENIED_SQL,
    ]) {
      assert.equal(assertRestrictedSmokeSql(sql), sql);
    }
    assert.throws(() => assertRestrictedSmokeSql("insert into public.latest_prices values (1)"), /minimal read|read-only/);
    assert.throws(() => assertRestrictedSmokeSql("select * from public.latest_prices"), /minimal read/);
    assert.doesNotMatch(SCRIPT, /\b(insert|update|delete|alter|drop|grant|revoke)\b/i);
  });

  it("refuses missing fingerprints, service-role credentials, and a set market adapter", () => {
    assert.throws(() => assertApprovedCaFingerprint("not-a-certificate", "canonical"), /malformed/);
    assert.throws(
      () => assertApprovedCaFingerprint("-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----", "canonical"),
      /fingerprint mismatch/,
    );
    const pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
    assert.notEqual(sha256Upper(Buffer.from(pem, "utf8")), APPROVED_CA_SHA256);

    const valid: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REF: RESTRICTED_ADAPTER_SMOKE_REF,
      ASSETSCORE_EVIDENCE_DATABASE_URL: "postgresql://example",
      ASSETSCORE_EVIDENCE_DATABASE_SSL_CA: "pem",
      ASSETSCORE_MARKET_DATA_DATABASE_URL: "postgresql://example",
      ASSETSCORE_MARKET_DATA_DATABASE_SSL_CA: "pem",
    };
    assert.doesNotThrow(() => assertRestrictedAdapterSmokeEnvironment(valid));
    assert.throws(
      () => assertRestrictedAdapterSmokeEnvironment({ ...valid, GITHUB_REF: "refs/heads/cursor/fmp-market-data" }),
      /release branch/,
    );
    assert.throws(
      () => assertRestrictedAdapterSmokeEnvironment({ ...valid, SUPABASE_SERVICE_ROLE_KEY: "forbidden" }),
      /service-role/,
    );
    assert.throws(
      () => assertRestrictedAdapterSmokeEnvironment({ ...valid, ASSETSCORE_MARKET_DATA_ADAPTER: "database" }),
      /market adapter/,
    );
    assert.throws(
      () => assertRestrictedAdapterSmokeEnvironment({ ...valid, GITHUB_ACTIONS: "" }),
      /GitHub Actions/,
    );
  });

  it("sanitizes driver errors without returning secret material", () => {
    assert.equal(
      sanitizeSmokeError(new Error("connect failed postgresql://role:secret@host/postgres")),
      "database connection failed",
    );
    assert.equal(
      sanitizeSmokeError(new Error("unable to verify the first certificate")),
      "tls verification failed",
    );
    assert.doesNotMatch(
      sanitizeSmokeError(new Error("password=super-secret")),
      /super-secret/,
    );
  });
});
