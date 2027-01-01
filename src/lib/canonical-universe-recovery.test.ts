import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  assertFullUniverseEvidenceIngestUrl,
  assertSecureEvidenceIngestUrl,
  assertThreeCikCanaryEvidenceIngestUrl,
  FULL_UNIVERSE_OPT_IN_ENV,
  FULL_UNIVERSE_OPT_IN_VALUE,
  THREE_CIK_CANARY_OPT_IN_ENV,
  THREE_CIK_CANARY_OPT_IN_VALUE,
} from "./canonical-evidence-ingest-writer";
import {
  STAGE1_ACCEPTED_CIK_COUNT,
  STAGE1_RECOVERY_CIKS,
  STAGE1_RECOVERY_CONCURRENCY,
  assertStage1RecoveryAllowlist,
  companyfactsRecoveryInputForCik,
  dryRunStage1Recovery,
  executeStage1Recovery,
  recoveryHasUnresolved,
  stage1AcceptedCikAllowlist,
} from "./canonical-universe-recovery";
import {
  STAGE1_RECOVERY_OPT_IN_ENV,
  STAGE1_RECOVERY_OPT_IN_VALUE,
  STAGE1_RECOVERY_QUERY_TIMEOUT_MS,
  STAGE1_RECOVERY_STATEMENT_TIMEOUT_MS,
  assertStage1RecoveryEvidenceIngestUrl,
  bindStage1RecoveryCompanyfactsWriter,
  createStage1RecoveryEvidenceWriterFromClient,
  stage1RecoveryEvidenceIngestClientConfig,
} from "./canonical-universe-recovery-writer";
import { createEvidenceWriterFromQuery, type CanaryQueryClient } from "./canonical-evidence-ingest-writer";
import { remainingUniqueIssuerCiks } from "./canonical-universe-dry-run";
import { lookupMappedIssuerCik } from "./issuer-cik-map";

const PROD_URL = "postgresql://sec_ticker_ingest:secret@db.egmjrygfanjnsfldzmsy.supabase.co:5432/postgres";
const POOLER_URL = "postgresql://sec_ticker_ingest.egmjrygfanjnsfldzmsy:secret@aws-1-us-east-2.pooler.supabase.com:5432/postgres";
const RECOVERY_OPT_IN = {
  [STAGE1_RECOVERY_OPT_IN_ENV]: STAGE1_RECOVERY_OPT_IN_VALUE,
  ASSETSCORE_EVIDENCE_INGEST_DATABASE_SSL_CA: "C:\\Users\\Admin\\supabase-cert\\prod-ca-2021.crt",
} as unknown as NodeJS.ProcessEnv;
const SCRIPT = readFileSync(path.join(process.cwd(), "scripts", "run-universe-canonical-recovery.ts"), "utf8");
const WRITER_SOURCE = readFileSync(path.join(process.cwd(), "src", "lib", "canonical-evidence-ingest-writer.ts"));
const CANARY_TEST_SOURCE = readFileSync(path.join(process.cwd(), "src", "lib", "canonical-evidence-canary-guard.test.ts"));
const ORIGINAL_GUARD_TEST_SOURCE = readFileSync(path.join(process.cwd(), "src", "lib", "canonical-universe-ingest-guard.test.ts"));

function sha256(buffer: Buffer) {
  return createHash("sha256").update(buffer).digest("hex").toUpperCase();
}

function payload(cik: string) {
  return JSON.stringify({
    cik: Number(cik),
    facts: { "us-gaap": { Revenues: { units: { USD: [{ start: "2025-01-01", end: "2025-12-31", val: 1, accn: "a", form: "10-K", filed: "2026-02-01" }] } } } },
  });
}

function companyfactsRaw(cik: string, raw = payload(cik)) {
  return {
    issuer_cik: cik,
    source_identity: cik,
    raw_payload: raw,
  };
}

describe("M5 stage 1 recovery guard and failure handling", () => {
  it("targets exactly the 35 unresolved CIKs and excludes the 477 accepted CIKs", () => {
    const allowlist = assertStage1RecoveryAllowlist();
    const accepted = stage1AcceptedCikAllowlist();
    assert.equal(allowlist.length, 35);
    assert.equal(new Set(allowlist).size, 35);
    assert.equal(accepted.length, STAGE1_ACCEPTED_CIK_COUNT);
    assert.equal(remainingUniqueIssuerCiks().length, 512);
    assert.equal(accepted.some((cik) => allowlist.includes(cik)), false);
    assert.equal(allowlist.includes("0000018230"), false);
    assert.equal(allowlist.includes("0001341439"), false);
    assert.equal(allowlist.includes("0001467373"), false);
    assert.equal(lookupMappedIssuerCik("SWKS"), "0000004127");
    assert.equal(lookupMappedIssuerCik("PSA"), "0001393311");
    assert.equal(lookupMappedIssuerCik("KO"), "0000021344");
    assert.throws(() => assertStage1RecoveryAllowlist([...STAGE1_RECOVERY_CIKS, "0000320193"]), /exactly 35|cannot expand/);
    assert.throws(() => companyfactsRecoveryInputForCik({
      issuerCik: "0000320193",
      rawPayload: payload("0000320193"),
      retrievedAt: "2026-12-31T00:00:00.000Z",
    }), /outside the authorized allowlist/);
  });

  it("keeps the general production guard, three-CIK canary, and original writer file unchanged", () => {
    assert.equal(sha256(WRITER_SOURCE), "27C00CEF2F7BFEB6DAC145DE6E48E359AA51835C317C4B2F5D263E453183DAB5");
    assert.equal(sha256(CANARY_TEST_SOURCE), "E1444B566E5C0BF3C058112C47776D0EB65F08D9D5E94546B17F42CE0DF5607E");
    assert.equal(sha256(ORIGINAL_GUARD_TEST_SOURCE), "3A04B6F8DCF522DE2579A60E5EE6487324CFC4EAAFB3A809CB07BD48FE298797");
    assert.throws(() => assertSecureEvidenceIngestUrl(PROD_URL), /production evidence ingestion is blocked/);
    assert.throws(() => assertThreeCikCanaryEvidenceIngestUrl(PROD_URL, RECOVERY_OPT_IN), /opt-in is required/);
    assert.throws(() => assertFullUniverseEvidenceIngestUrl(PROD_URL, RECOVERY_OPT_IN), /opt-in is required/);
    assert.throws(() => assertStage1RecoveryEvidenceIngestUrl(PROD_URL, {} as unknown as NodeJS.ProcessEnv), /opt-in is required/);
    assert.throws(
      () => assertStage1RecoveryEvidenceIngestUrl(PROD_URL, {
        ...RECOVERY_OPT_IN,
        [THREE_CIK_CANARY_OPT_IN_ENV]: THREE_CIK_CANARY_OPT_IN_VALUE,
      }),
      /three-CIK canary opt-in cannot authorize stage 1 recovery/,
    );
    assert.throws(
      () => assertStage1RecoveryEvidenceIngestUrl(PROD_URL, {
        ...RECOVERY_OPT_IN,
        [FULL_UNIVERSE_OPT_IN_ENV]: FULL_UNIVERSE_OPT_IN_VALUE,
      }),
      /full-universe opt-in cannot authorize stage 1 recovery/,
    );
    assert.doesNotThrow(() => assertStage1RecoveryEvidenceIngestUrl(PROD_URL, RECOVERY_OPT_IN));
    assert.doesNotThrow(() => assertStage1RecoveryEvidenceIngestUrl(POOLER_URL, RECOVERY_OPT_IN));
  });

  it("uses a justified recovery timeout with client wait longer than the server timeout", () => {
    const config = stage1RecoveryEvidenceIngestClientConfig(PROD_URL, RECOVERY_OPT_IN);
    assert.equal(STAGE1_RECOVERY_STATEMENT_TIMEOUT_MS, 60_000);
    assert.equal(STAGE1_RECOVERY_QUERY_TIMEOUT_MS, 75_000);
    assert.equal(config.statement_timeout, 60_000);
    assert.equal(config.query_timeout, 75_000);
    assert.ok(STAGE1_RECOVERY_QUERY_TIMEOUT_MS > STAGE1_RECOVERY_STATEMENT_TIMEOUT_MS);
    assert.equal(STAGE1_RECOVERY_CONCURRENCY, 1);
  });

  it("rejects preserved, accepted, unauthorized, mismatched, and filing writes before SQL", async () => {
    const calls: string[] = [];
    const writer = bindStage1RecoveryCompanyfactsWriter(createEvidenceWriterFromQuery(async (sql) => {
      calls.push(sql);
      return [{ key: "k" }];
    }));
    await assert.rejects(
      async () => writer.insertCompanyfacts(companyfactsRaw("0000018230"), [{ issuer_cik: "0000018230" }]),
      /preserved CAT\/ORCL\/ACN/,
    );
    await assert.rejects(
      async () => writer.insertCompanyfacts(companyfactsRaw("0000320193"), [{ issuer_cik: "0000320193" }]),
      /outside the authorized allowlist/,
    );
    await assert.rejects(
      async () => writer.insertCompanyfacts(companyfactsRaw("0000000001"), [{ issuer_cik: "0000000001" }]),
      /outside the authorized allowlist/,
    );
    const allowed = STAGE1_RECOVERY_CIKS[0]!;
    await assert.rejects(
      async () => writer.insertCompanyfacts(companyfactsRaw(allowed, JSON.stringify({ cik: 18230, facts: {} })), [{ issuer_cik: allowed }]),
      /does not match the issuer/,
    );
    await assert.rejects(async () => writer.insertFiling({ issuer_cik: allowed }, []), /Companyfacts only/);
    assert.equal(await writer.insertCompanyfacts(companyfactsRaw(allowed), [{
      issuer_cik: allowed,
      taxonomy: "us-gaap",
      concept: "Revenues",
      unit: "USD",
      period_start: "2025-01-01",
      period_end: "2025-12-31",
      accession: "a",
      dimensions: [],
    }]), "k");
    assert.equal(calls.length, 1);
  });

  it("records a rejected CIK and does not continue to later CIKs", async () => {
    const writes: string[] = [];
    const writer = {
      async insertCompanyfacts(raw: Record<string, unknown>) {
        writes.push(String(raw.issuer_cik));
        throw new Error("Companyfacts payload is malformed");
      },
      async insertFiling() {
        throw new Error("unused");
      },
    };
    const payloads = new Map(STAGE1_RECOVERY_CIKS.map((cik) => [cik, payload(cik)]));
    const result = await executeStage1Recovery({
      payloads,
      writer,
      hashReconciler: async () => ({ present: false }),
    });
    assert.equal(writes.length, 1);
    assert.equal(result.records.length, 1);
    assert.equal(result.records[0]?.issuerCik, STAGE1_RECOVERY_CIKS[0]);
    assert.equal(result.records[0]?.outcome, "REJECTED");
    assert.equal(result.records[0]?.errorMessage?.includes("malformed"), true);
    assert.equal(recoveryHasUnresolved(result.records), true);
    assert.equal(result.stopped, true);
  });

  it("stops on an ambiguous write and does not retry or continue", async () => {
    let writes = 0;
    const writer = {
      async insertCompanyfacts() {
        writes += 1;
        throw new Error("ambiguous evidence write; hash reconciliation is required: Query read timeout");
      },
      async insertFiling() {
        throw new Error("unused");
      },
    };
    const payloads = new Map(STAGE1_RECOVERY_CIKS.map((cik) => [cik, payload(cik)]));
    const result = await executeStage1Recovery({
      payloads,
      writer,
      hashReconciler: async () => ({ present: false }),
    });
    assert.equal(writes, 1);
    assert.equal(result.records[0]?.outcome, "AMBIGUOUS");
    assert.equal(result.records[0]?.errorCategory, "timeout_or_connection");
    assert.equal(result.stopped, true);
    assert.equal(result.unresolved.length, 35);
  });

  it("skips a verified existing payload and does not rewrite it", async () => {
    const writes: string[] = [];
    const writer = {
      async insertCompanyfacts(raw: Record<string, unknown>) {
        writes.push(String(raw.issuer_cik));
        return "k";
      },
      async insertFiling() {
        throw new Error("unused");
      },
    };
    const first = STAGE1_RECOVERY_CIKS[0]!;
    const payloads = new Map(STAGE1_RECOVERY_CIKS.map((cik) => [cik, payload(cik)]));
    const firstHash = createHash("sha256").update(payloads.get(first)!).digest("hex");
    const result = await executeStage1Recovery({
      payloads,
      writer,
      hashReconciler: async ({ issuerCik }) => (
        issuerCik === first ? { present: true, contentHash: firstHash } : { present: false }
      ),
    });
    assert.equal(result.records[0]?.skippedExisting, true);
    assert.equal(result.records[0]?.outcome, "ACCEPTED");
    assert.equal(writes.includes(first), false);
    assert.equal(writes.length, 34);
    assert.equal(recoveryHasUnresolved(result.records), false);
  });

  it("dry-runs the recovery set without writing", async () => {
    const payloads = new Map(STAGE1_RECOVERY_CIKS.map((cik) => [cik, payload(cik)]));
    const dryRun = await dryRunStage1Recovery({ payloads, retrievedAt: "2026-12-31T00:00:00.000Z" });
    assert.equal(dryRun.mode, "dry-run");
    assert.equal(dryRun.recoveryCikCount, 35);
    assert.equal(dryRun.acceptedCikCountExcluded, 477);
    assert.equal(dryRun.records.every((row) => row.outcome === "ACCEPTED"), true);
    assert.match(SCRIPT, /Default is dry-run/);
    assert.match(SCRIPT, /--execute-stage1-recovery/);
    assert.match(SCRIPT, /--prewrite-reconciliation/);
    assert.doesNotMatch(SCRIPT, /insertFiling/);
  });

  it("uses one restricted connection for recovery writes", async () => {
    const events: string[] = [];
    const client: CanaryQueryClient = {
      async connect() { events.push("connect"); },
      async query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string) {
        events.push(sql.includes("current_user") ? "identity" : "write");
        if (sql.includes("current_user")) {
          return { rows: [{ current_user: "sec_ticker_ingest", session_user: "sec_ticker_ingest" } as unknown as T] };
        }
        return { rows: [{ key: "k" } as unknown as T] };
      },
      async end() { events.push("end"); },
    };
    const writer = createStage1RecoveryEvidenceWriterFromClient(client);
    const cik = STAGE1_RECOVERY_CIKS[0]!;
    await writer.insertCompanyfacts(companyfactsRaw(cik), [{
      issuer_cik: cik,
      taxonomy: "us-gaap",
      concept: "Revenues",
      unit: "USD",
      period_end: "2025-12-31",
      dimensions: [],
    }]);
    await writer.close();
    assert.deepEqual(events, ["connect", "identity", "write", "end"]);
  });
});
