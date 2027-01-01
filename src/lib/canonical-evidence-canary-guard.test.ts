import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ingestCompanyfactsEvidence,
  ingestEvidenceBatch,
  retryCanaryWriteAfterHashReconciliation,
  retryFailedEvidenceBatch,
} from "./canonical-evidence-ingest";
import {
  ingestThreeCikCanaryBatch,
  prepareRemainingCanaryIssuerWork,
  PRESERVED_CAT_EVIDENCE,
  remainingThreeCikCanaryIssuers,
  REMAINING_TWO_CIK_CANARY_ISSUERS,
  THREE_CIK_CANARY_CONCURRENCY,
} from "./canonical-evidence-canary-runtime";
import {
  assertSecureEvidenceIngestUrl,
  assertThreeCikCanaryEvidenceIngestUrl,
  bindThreeCikCanaryWriter,
  createEvidenceWriterFromEnvironment,
  createEvidenceWriterFromQuery,
  createThreeCikCanaryEvidenceWriterFromClient,
  evidenceIngestPoolConfig,
  threeCikCanaryEvidenceIngestPoolConfig,
  THREE_CIK_CANARY_ALLOWLIST,
  THREE_CIK_CANARY_OPT_IN_ENV,
  THREE_CIK_CANARY_OPT_IN_VALUE,
  type CanaryQueryClient,
} from "./canonical-evidence-ingest-writer";

const PROD_URL = "postgresql://sec_ticker_ingest:secret@db.egmjrygfanjnsfldzmsy.supabase.co:5432/postgres";
const POOLER_URL = "postgresql://sec_ticker_ingest.egmjrygfanjnsfldzmsy:secret@aws-1-us-east-2.pooler.supabase.com:5432/postgres";
const OTHER_POOLER_URL = "postgresql://sec_ticker_ingest.egmjrygfanjnsfldzmsy:secret@aws-0-us-east-1.pooler.supabase.com:5432/postgres";
const OPT_IN = {
  [THREE_CIK_CANARY_OPT_IN_ENV]: THREE_CIK_CANARY_OPT_IN_VALUE,
  ASSETSCORE_EVIDENCE_INGEST_DATABASE_SSL_CA: "C:\\Users\\Admin\\supabase-cert\\prod-ca-2021.crt",
} as unknown as NodeJS.ProcessEnv;

function companyfactsRaw(cik: string, payload = JSON.stringify({ cik: Number(cik), facts: { dei: {} } })) {
  return {
    issuer_cik: cik,
    source_identity: cik,
    raw_payload: payload,
  };
}

function filingDocument(cik: string) {
  return {
    issuer_cik: cik,
    raw_document: "<html></html>",
  };
}

describe("Phase 12 three-CIK canary guard", () => {
  it("keeps the general production guard and ordinary writer closed", () => {
    assert.throws(() => assertSecureEvidenceIngestUrl(PROD_URL), /production evidence ingestion is blocked/);
    assert.throws(
      () => createEvidenceWriterFromEnvironment({
        ASSETSCORE_EVIDENCE_INGEST_DATABASE_URL: PROD_URL,
        [THREE_CIK_CANARY_OPT_IN_ENV]: THREE_CIK_CANARY_OPT_IN_VALUE,
      } as unknown as NodeJS.ProcessEnv),
      /production evidence ingestion is blocked/,
    );
    const cli = readFileSync(path.join(process.cwd(), "scripts", "ingest-canonical-evidence.ts"), "utf8");
    assert.match(cli, /createEvidenceWriterFromEnvironment/);
    assert.doesNotMatch(cli, /createThreeCikCanaryEvidenceWriterFromEnvironment/);
    assert.doesNotMatch(cli, /THREE_CIK_CANARY/);
  });

  it("accepts only the dedicated canary factory target", () => {
    assert.throws(() => assertThreeCikCanaryEvidenceIngestUrl(PROD_URL, {} as unknown as NodeJS.ProcessEnv), /opt-in is required/);
    assert.throws(
      () => assertThreeCikCanaryEvidenceIngestUrl("postgresql://postgres:secret@db.egmjrygfanjnsfldzmsy.supabase.co:5432/postgres", OPT_IN),
      /production sec_ticker_ingest target/,
    );
    assert.throws(
      () => assertThreeCikCanaryEvidenceIngestUrl("postgresql://sec_ticker_ingest:secret@db.ynuflqniiwkpcxjtbnto.supabase.co:5432/postgres", OPT_IN),
      /production sec_ticker_ingest target/,
    );
    assert.throws(() => assertThreeCikCanaryEvidenceIngestUrl(OTHER_POOLER_URL, OPT_IN), /production sec_ticker_ingest target/);
    assert.throws(() => assertThreeCikCanaryEvidenceIngestUrl(`${PROD_URL}?sslmode=disable`, OPT_IN), /insecure TLS/);
    assert.throws(
      () => threeCikCanaryEvidenceIngestPoolConfig(PROD_URL, { [THREE_CIK_CANARY_OPT_IN_ENV]: THREE_CIK_CANARY_OPT_IN_VALUE } as unknown as NodeJS.ProcessEnv),
      /TLS CA certificate is unavailable/,
    );
    assert.doesNotThrow(() => assertThreeCikCanaryEvidenceIngestUrl(PROD_URL, OPT_IN));
    assert.doesNotThrow(() => assertThreeCikCanaryEvidenceIngestUrl(POOLER_URL, OPT_IN));
  });

  it("rejects missing, malformed, conflicting, and unauthorized CIKs before SQL", async () => {
    const calls: string[] = [];
    const writer = bindThreeCikCanaryWriter(createEvidenceWriterFromQuery(async (sql) => {
      calls.push(sql);
      return [{ key: "k" }];
    }));

    await assert.rejects(async () => writer.insertCompanyfacts({ issuer_cik: "0000018230" }, [{ issuer_cik: "0000018230" }]), /raw payload is missing/);
    await assert.rejects(async () => writer.insertCompanyfacts(companyfactsRaw("0000018230", "{"), [{ issuer_cik: "0000018230" }]), /could not be parsed|malformed/);
    await assert.rejects(
      async () => writer.insertCompanyfacts(companyfactsRaw("0000018230", JSON.stringify({ cik: 1341439, facts: {} })), [{ issuer_cik: "0000018230" }]),
      /does not match the issuer/,
    );
    await assert.rejects(
      async () => writer.insertCompanyfacts(companyfactsRaw("0001403161"), [{ issuer_cik: "0001403161" }]),
      /outside the authorized allowlist/,
    );
    await assert.rejects(
      async () => writer.insertCompanyfacts(companyfactsRaw("0000018230"), [{ issuer_cik: "0001341439" }]),
      /does not match the issuer/,
    );
    await assert.rejects(async () => writer.insertFiling({ issuer_cik: "0000018230" }, [{ issuer_cik: "0000018230", entity_identifier: "0000018230" }]), /raw document is missing/);
    await assert.rejects(
      async () => writer.insertFiling(filingDocument("0000018230"), [{ issuer_cik: "0000018230", entity_identifier: "0001341439" }]),
      /does not match the issuer/,
    );
    await assert.rejects(
      async () => writer.insertFiling(filingDocument("0001467373"), [{ issuer_cik: "0001467373" }]),
      /missing or malformed/,
    );
    assert.equal(calls.length, 0);
  });

  it("accepts all three authorized CIKs on the mock writer", async () => {
    const calls: string[] = [];
    const writer = bindThreeCikCanaryWriter(createEvidenceWriterFromQuery(async (sql) => {
      calls.push(sql);
      return [{ key: "k" }];
    }));
    for (const cik of ["0000018230", "0001341439", "0001467373"]) {
      assert.equal(await writer.insertCompanyfacts(companyfactsRaw(cik), [{ issuer_cik: cik }]), "k");
      assert.equal(
        await writer.insertFiling(filingDocument(cik), [{ issuer_cik: cik, entity_identifier: cik }]),
        "k",
      );
    }
    assert.equal(calls.length, 6);
    assert.match(calls[0] ?? "", /insert_sec_companyfacts_evidence/);
    assert.match(calls[1] ?? "", /insert_sec_filing_evidence/);
  });

  it("limits the canary to one connection and leaves the ordinary pool unchanged", () => {
    const canary = threeCikCanaryEvidenceIngestPoolConfig(PROD_URL, OPT_IN);
    assert.equal(canary.max, 1);
    assert.equal(THREE_CIK_CANARY_CONCURRENCY, 1);
    const ordinary = evidenceIngestPoolConfig("postgresql://sec_ticker_ingest:secret@127.0.0.1:5432/postgres");
    assert.equal(ordinary.max, 4);
    const writerSource = readFileSync(path.join(process.cwd(), "src", "lib", "canonical-evidence-ingest-writer.ts"), "utf8");
    const ordinaryStart = writerSource.indexOf("export function createEvidenceWriterFromEnvironment");
    const ordinaryEnd = writerSource.indexOf("export type CanaryQueryClient");
    const ordinaryWriter = writerSource.slice(ordinaryStart, ordinaryEnd);
    assert.match(ordinaryWriter, /const pool = new Pool\(evidenceIngestPoolConfig\(databaseUrl, env\)\)/);
    assert.match(writerSource, /max: 4/);
    assert.doesNotMatch(ordinaryWriter, /createThreeCikCanaryEvidenceWriterFromClient/);
    assert.match(writerSource, /new Client\(threeCikCanaryEvidenceIngestClientConfig/);
  });

  it("uses one restricted connection for identity checks and writer calls", async () => {
    const events: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const client: CanaryQueryClient = {
      async connect() {
        events.push("connect");
      },
      async query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        events.push(sql.includes("current_user") ? "identity" : "write");
        await new Promise((resolve) => setTimeout(resolve, 15));
        inFlight -= 1;
        if (sql.includes("current_user")) {
          return { rows: [{ current_user: "sec_ticker_ingest", session_user: "sec_ticker_ingest" } as unknown as T] };
        }
        return { rows: [{ key: "k" } as unknown as T] };
      },
      async end() {
        events.push("end");
      },
    };
    const writer = createThreeCikCanaryEvidenceWriterFromClient(client);
    await Promise.all([
      writer.insertCompanyfacts(companyfactsRaw("0001341439"), [{ issuer_cik: "0001341439" }]),
      writer.insertFiling(filingDocument("0001467373"), [{ issuer_cik: "0001467373", entity_identifier: "0001467373" }]),
    ]);
    await writer.close();
    assert.equal(maxInFlight, 1);
    assert.deepEqual(events, ["connect", "identity", "write", "identity", "write", "end"]);
  });

  it("processes the three authorized CIKs sequentially and skips preserved CAT writes", async () => {
    const order: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const writer = {
      async insertCompanyfacts(raw: Record<string, unknown>) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push(`facts:${String(raw.issuer_cik)}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        return "k";
      },
      async insertFiling(document: Record<string, unknown>) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push(`filing:${String(document.issuer_cik)}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        return "k";
      },
    };
    const facts = (cik: string) => ({
      issuerCik: cik,
      rawPayload: JSON.stringify({
        cik: Number(cik),
        facts: { "us-gaap": { Revenues: { units: { USD: [{ start: "2025-01-01", end: "2025-12-31", val: 1, accn: "a", form: "10-K", filed: "2026-02-01" }] } } } },
      }),
      sourceUrl: `local://companyfacts/${cik}`,
      retrievedAt: "2026-12-30T00:00:00.000Z",
      expectedHash: cik === "0000018230" ? PRESERVED_CAT_EVIDENCE.companyfactsHash : undefined,
    });
    const report = await ingestThreeCikCanaryBatch([
      { kind: "companyfacts", input: facts("0000018230") },
      { kind: "companyfacts", input: facts("0001341439") },
      { kind: "companyfacts", input: facts("0001467373") },
    ], { writer, execute: true });
    assert.equal(report.accepted, 3);
    assert.equal(maxInFlight, 1);
    assert.deepEqual(order, ["facts:0001341439", "facts:0001467373"]);
    assert.match(report.items[0]?.reason ?? "", /preserved CAT/);
    assert.deepEqual([...THREE_CIK_CANARY_ALLOWLIST], ["0000018230", "0001341439", "0001467373"]);
  });

  it("does not retry connection-limit errors", async () => {
    let attempts = 0;
    const writer = {
      async insertCompanyfacts() {
        attempts += 1;
        throw new Error('too many connections for role "sec_ticker_ingest"');
      },
      async insertFiling() {
        throw new Error("unused");
      },
    };
    const result = await ingestCompanyfactsEvidence({
      issuerCik: "0001341439",
      rawPayload: JSON.stringify({
        cik: 1341439,
        facts: { "us-gaap": { Revenues: { units: { USD: [{ start: "2025-01-01", end: "2025-12-31", val: 1, accn: "a", form: "10-K", filed: "2026-02-01" }] } } } },
      }),
      sourceUrl: "local://companyfacts/ORCL",
      retrievedAt: "2026-12-30T00:00:00.000Z",
    }, { writer, execute: true, retryMode: "canary" });
    assert.equal(attempts, 1);
    assert.equal(result.status, "rejected");
    assert.match(result.reason, /too many connections for role/);
  });

  it("does not automatically replay an ambiguous write and requires hash reconciliation before retry", async () => {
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
    const input = {
      issuerCik: "0001341439",
      rawPayload: JSON.stringify({
        cik: 1341439,
        facts: { "us-gaap": { Revenues: { units: { USD: [{ start: "2025-01-01", end: "2025-12-31", val: 1, accn: "a", form: "10-K", filed: "2026-02-01" }] } } } },
      }),
      sourceUrl: "local://companyfacts/ORCL",
      retrievedAt: "2026-12-30T00:00:00.000Z",
    };
    const failed = await ingestCompanyfactsEvidence(input, { writer, execute: true, retryMode: "canary" });
    assert.equal(writes, 1);
    assert.equal(failed.status, "failed");
    assert.match(failed.reason, /hash reconciliation is required/);
    await assert.rejects(
      retryFailedEvidenceBatch(
        { mode: "execute", startedAt: "", finishedAt: "", accepted: 0, rejected: 0, failed: 1, items: [failed] },
        [{ kind: "companyfacts", input }],
        { writer, execute: true, retryMode: "canary" },
      ),
      /hash reconciliation is required before retry/,
    );
    assert.equal(writes, 1);
    await assert.rejects(
      retryCanaryWriteAfterHashReconciliation(failed, { kind: "companyfacts", input }, { writer, execute: true }),
      /hash reconciliation is required before retry/,
    );
    const present = await retryCanaryWriteAfterHashReconciliation(
      failed,
      { kind: "companyfacts", input },
      { writer, execute: true, hashReconciler: async () => "present" },
    );
    assert.equal(present.status, "accepted");
    assert.match(present.reason, /duplicate write skipped/);
    assert.equal(writes, 1);
    const absentWriter = {
      async insertCompanyfacts() {
        writes += 1;
        return "k";
      },
      async insertFiling() {
        return "k";
      },
    };
    const retried = await retryCanaryWriteAfterHashReconciliation(
      failed,
      { kind: "companyfacts", input },
      { writer: absentWriter, execute: true, hashReconciler: async () => "absent" },
    );
    assert.equal(retried.status, "accepted");
    assert.equal(writes, 2);
  });

  it("keeps ordinary retry behavior and the ordinary CLI unchanged", async () => {
    let attempts = 0;
    const writer = {
      async insertCompanyfacts() {
        attempts += 1;
        if (attempts < 3) throw new Error("connection timeout");
        return "k";
      },
      async insertFiling() {
        return "k";
      },
    };
    const result = await ingestCompanyfactsEvidence({
      issuerCik: "0000000001",
      rawPayload: JSON.stringify({
        cik: 1,
        facts: { "us-gaap": { Revenues: { units: { USD: [{ start: "2025-01-01", end: "2025-12-31", val: 1, accn: "a", form: "10-K", filed: "2026-02-01" }] } } } },
      }),
      sourceUrl: "local://companyfacts/retry",
      retrievedAt: "2026-12-30T00:00:00.000Z",
    }, { writer, execute: true });
    assert.equal(result.status, "accepted");
    assert.equal(result.attempts, 3);
    const cli = readFileSync(path.join(process.cwd(), "scripts", "ingest-canonical-evidence.ts"), "utf8");
    assert.match(cli, /createEvidenceWriterFromEnvironment/);
    assert.doesNotMatch(cli, /retryMode: "canary"/);
    assert.doesNotMatch(cli, /ingestThreeCikCanaryBatch/);
    const batch = await ingestEvidenceBatch([
      {
        kind: "companyfacts",
        input: {
          issuerCik: "0000000002",
          rawPayload: JSON.stringify({
            cik: 2,
            facts: { "us-gaap": { Revenues: { units: { USD: [{ start: "2025-01-01", end: "2025-12-31", val: 1, accn: "a", form: "10-K", filed: "2026-02-01" }] } } } },
          }),
          sourceUrl: "local://companyfacts/ordinary",
          retrievedAt: "2026-12-30T00:00:00.000Z",
        },
      },
    ], { writer, execute: true });
    assert.equal(batch.accepted, 1);
  });

  it("excludes CAT before any Companyfacts or filing SEC work and processes ORCL before ACN", async () => {
    const authorized = [
      { cik: "0000018230" },
      { cik: "0001341439" },
      { cik: "0001467373" },
    ];
    assert.deepEqual([...THREE_CIK_CANARY_ALLOWLIST], ["0000018230", "0001341439", "0001467373"]);
    assert.deepEqual(remainingThreeCikCanaryIssuers(authorized).map((row) => row.cik), [...REMAINING_TWO_CIK_CANARY_ISSUERS]);

    const companyfactsFetches: string[] = [];
    const filingFetches: string[] = [];
    const secRequests: string[] = [];
    const order: string[] = [];
    const result = await prepareRemainingCanaryIssuerWork(authorized, {
      loadCompanyfacts(issuer) {
        if (issuer.cik === "0000018230") throw new Error("CAT Companyfacts fetch is forbidden");
        companyfactsFetches.push(issuer.cik);
        order.push(`facts:${issuer.cik}`);
        return {
          issuerCik: issuer.cik,
          rawPayload: "{}",
          sourceUrl: `local://companyfacts/${issuer.cik}`,
          retrievedAt: "2026-12-30T00:00:00.000Z",
        };
      },
      async fetchFilings(issuer) {
        if (issuer.cik === "0000018230") throw new Error("CAT filing fetch is forbidden");
        filingFetches.push(issuer.cik);
        secRequests.push(`submissions:${issuer.cik}`, `filing:${issuer.cik}`);
        order.push(`filings:${issuer.cik}`);
        return [];
      },
    });

    assert.deepEqual(companyfactsFetches, ["0001341439", "0001467373"]);
    assert.deepEqual(filingFetches, ["0001341439", "0001467373"]);
    assert.equal(secRequests.some((entry) => entry.includes("0000018230")), false);
    assert.deepEqual(order, [
      "facts:0001341439",
      "filings:0001341439",
      "facts:0001467373",
      "filings:0001467373",
    ]);
    assert.deepEqual(result.executionIssuers.map((row) => row.cik), ["0001341439", "0001467373"]);

    const runner = readFileSync(path.join(process.cwd(), "scripts", "run-phase12-three-cik-canary.ts"), "utf8");
    assert.match(runner, /prepareRemainingCanaryIssuerWork\(ALLOWLIST/);
    assert.match(runner, /fetchSelectedFilingsForIngest\(cik, policy, retrievedAt\)/);
    assert.doesNotMatch(runner, /for \(const issuer of ALLOWLIST\)/);
    const writerSource = readFileSync(path.join(process.cwd(), "src", "lib", "canonical-evidence-ingest-writer.ts"), "utf8");
    assert.match(writerSource, /new Client\(threeCikCanaryEvidenceIngestClientConfig/);
    assert.match(writerSource, /ambiguous evidence write; hash reconciliation is required/);
    const guardSource = readFileSync(path.join(process.cwd(), "src", "lib", "canonical-evidence-ingest-writer.ts"), "utf8");
    assert.match(guardSource, /production evidence ingestion is blocked/);
    const cli = readFileSync(path.join(process.cwd(), "scripts", "ingest-canonical-evidence.ts"), "utf8");
    assert.match(cli, /createEvidenceWriterFromEnvironment/);
    assert.doesNotMatch(cli, /prepareRemainingCanaryIssuerWork/);
  });
});
