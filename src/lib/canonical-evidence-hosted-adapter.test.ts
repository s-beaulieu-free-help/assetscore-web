import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  activateEvidenceStoreFromEnvironment,
} from "./canonical-evidence-select";
import { currentEvidenceStore, resetEvidenceStoreAdapter } from "./canonical-evidence-store";
import {
  createEvidenceQueryClientFromEnvironment,
  evidenceDatabasePoolConfig,
  loadEvidenceCa,
} from "./canonical-evidence-query-client";
import { activateFilesystemEvidenceStoreForTests } from "./m5-test-evidence";
import {
  clearCanonicalStoredDataCache,
  reconcileCanonicalStoredEvidence,
  scoreCanonicalStoredData,
} from "./canonical-stored-data";

const ROOT = process.cwd();
const SAMPLE_PEM = [
  "-----BEGIN CERTIFICATE-----",
  "MIIBkTCB+wIJAKHBfpegOrmAMA0GCSqGSIb3DQEBCwUAMBAxDjAMBgNVBAMMBWxvY2Fs",
  "-----END CERTIFICATE-----",
].join("\n");
const REMOTE_URL = "postgresql://canonical_scoring_read@aws-1-us-east-2.pooler.supabase.com:5432/postgres";

afterEach(() => {
  resetEvidenceStoreAdapter();
  activateFilesystemEvidenceStoreForTests();
  clearCanonicalStoredDataCache();
});

describe("hosted canonical evidence adapter wiring", { concurrency: false }, () => {
  it("parses a hosted CA certificate environment value and keeps TLS verification enabled", () => {
    const pem = loadEvidenceCa(SAMPLE_PEM);
    assert.equal(pem, SAMPLE_PEM);
    const escaped = loadEvidenceCa(SAMPLE_PEM.replace(/\n/g, "\\n"));
    assert.equal(escaped, SAMPLE_PEM);
    const config = evidenceDatabasePoolConfig(REMOTE_URL, {
      NODE_ENV: "test",
      ASSETSCORE_EVIDENCE_DATABASE_SSL_CA: SAMPLE_PEM,
    });
    assert.equal(config.ssl && typeof config.ssl === "object" ? config.ssl.rejectUnauthorized : null, true);
    assert.equal(config.ssl && typeof config.ssl === "object" ? config.ssl.ca : null, SAMPLE_PEM);
    assert.equal(typeof (config.ssl && typeof config.ssl === "object" ? config.ssl.checkServerIdentity : null), "function");
    assert.equal(config.statement_timeout, 5_000);
    assert.equal(config.query_timeout, 5_000);
  });

  it("preserves local filesystem CA-path support", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "evidence-ca-"));
    const caPath = path.join(directory, "prod-ca.crt");
    writeFileSync(caPath, `${SAMPLE_PEM}\n`);
    assert.equal(loadEvidenceCa(caPath), SAMPLE_PEM);
    const config = evidenceDatabasePoolConfig(REMOTE_URL, {
      NODE_ENV: "test",
      ASSETSCORE_EVIDENCE_DATABASE_SSL_CA: caPath,
    });
    assert.equal(config.ssl && typeof config.ssl === "object" ? config.ssl.rejectUnauthorized : null, true);
    assert.equal(config.ssl && typeof config.ssl === "object" ? config.ssl.ca : null, SAMPLE_PEM);
  });

  it("fails closed on missing, malformed, and invalid CA configuration", () => {
    assert.throws(
      () => evidenceDatabasePoolConfig(REMOTE_URL, { NODE_ENV: "test" }),
      /CA certificate is required/,
    );
    assert.throws(
      () => loadEvidenceCa("not-a-certificate"),
      /path could not be read|malformed/,
    );
    assert.throws(
      () => loadEvidenceCa("-----BEGIN CERTIFICATE-----\ntruncated"),
      /malformed/,
    );
    const directory = mkdtempSync(path.join(tmpdir(), "evidence-ca-bad-"));
    const caPath = path.join(directory, "bad.crt");
    writeFileSync(caPath, "not-a-certificate");
    assert.throws(() => loadEvidenceCa(caPath), /malformed/);
    assert.throws(
      () => evidenceDatabasePoolConfig(`${REMOTE_URL}?sslmode=disable`, {
        NODE_ENV: "test",
        ASSETSCORE_EVIDENCE_DATABASE_SSL_CA: SAMPLE_PEM,
      }),
      /insecure TLS/,
    );
  });

  it("activates the database adapter only when explicitly configured", () => {
    resetEvidenceStoreAdapter();
    assert.equal(activateEvidenceStoreFromEnvironment({ NODE_ENV: "test" }), null);
    assert.equal(currentEvidenceStore(), null);
    const missing = reconcileCanonicalStoredEvidence({ ticker: "ORCL" });
    assert.equal(missing.identityValid, false);
    const scored = scoreCanonicalStoredData({
      ticker: "ORCL",
      price: 100,
      bars: [],
      coverageGates: true,
    });
    assert.equal(scored.revenue, null);
    assert.equal(scored.eps, null);
    assert.throws(
      () => activateEvidenceStoreFromEnvironment({
        NODE_ENV: "test",
        ASSETSCORE_EVIDENCE_ADAPTER: "database",
      }),
      /ASSETSCORE_EVIDENCE_DATABASE_URL/,
    );
    assert.equal(createEvidenceQueryClientFromEnvironment({ NODE_ENV: "test" }), null);
  });

  it("wires GitHub ranking publication to the canonical scoring-read adapter only", () => {
    const workflow = readFileSync(path.join(ROOT, ".github", "workflows", "publish-rankings.yml"), "utf8");
    const publisher = readFileSync(path.join(ROOT, "scripts", "publish-top-rated.ts"), "utf8");
    const queryClient = readFileSync(path.join(ROOT, "src", "lib", "canonical-evidence-query-client.ts"), "utf8");
    assert.match(workflow, /ASSETSCORE_EVIDENCE_ADAPTER: database/);
    assert.match(workflow, /ASSETSCORE_EVIDENCE_DATABASE_URL: \$\{\{ secrets\.ASSETSCORE_EVIDENCE_DATABASE_URL \}\}/);
    assert.match(workflow, /ASSETSCORE_EVIDENCE_DATABASE_SSL_CA: \$\{\{ secrets\.ASSETSCORE_EVIDENCE_DATABASE_SSL_CA \}\}/);
    assert.doesNotMatch(workflow, /ASSETSCORE_EVIDENCE_DATABASE_URL: \$\{\{ secrets\.SUPABASE_SERVICE_ROLE_KEY \}\}/);
    assert.match(workflow, /Automatic ranking publication is temporarily suspended/);
    assert.match(workflow, /PUBLISH RANKINGS/);
    assert.doesNotMatch(workflow, /sec_ticker_ingest|SEC_TICKER_INGEST/);
    assert.doesNotMatch(queryClient, /SUPABASE_SERVICE_ROLE_KEY|SEC_TICKER_INGEST|postgres:\/\//);
    assert.match(publisher, /preloadCanonicalCompanyfactsBatch\(symbols\)/);
    assert.match(publisher, /scoreCanonicalStoredData/);
    assert.doesNotMatch(queryClient, /NEXT_PUBLIC_ASSETSCORE_EVIDENCE/);
  });
});
