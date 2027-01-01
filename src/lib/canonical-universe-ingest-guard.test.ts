import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ingestCompanyfactsEvidence,
  retryCanaryWriteAfterHashReconciliation,
  retryFailedEvidenceBatch,
} from "./canonical-evidence-ingest";
import {
  assertFullUniverseEvidenceIngestUrl,
  assertSecureEvidenceIngestUrl,
  assertThreeCikCanaryEvidenceIngestUrl,
  bindFullUniverseCompanyfactsWriter,
  createEvidenceWriterFromEnvironment,
  createEvidenceWriterFromQuery,
  createFullUniverseEvidenceWriterFromClient,
  FULL_UNIVERSE_EXECUTE_FLAG,
  FULL_UNIVERSE_OPT_IN_ENV,
  FULL_UNIVERSE_OPT_IN_VALUE,
  THREE_CIK_CANARY_OPT_IN_ENV,
  THREE_CIK_CANARY_OPT_IN_VALUE,
  type CanaryQueryClient,
} from "./canonical-evidence-ingest-writer";
import {
  companyfactsIngestInputForCik,
  FULL_UNIVERSE_BATCH_SIZE,
  FULL_UNIVERSE_CONCURRENCY,
  fullUniverseMissingCikAllowlist,
  ingestFullUniverseCompanyfactsBatch,
} from "./canonical-universe-ingest-runtime";
import {
  remainingUniverseMembers,
  SHARED_CIK_TICKER_PAIRS,
  uniqueIssuerCiks,
} from "./canonical-universe-dry-run";
import { lookupMappedIssuerCik } from "./issuer-cik-map";

const PROD_URL = "postgresql://sec_ticker_ingest:secret@db.egmjrygfanjnsfldzmsy.supabase.co:5432/postgres";
const POOLER_URL = "postgresql://sec_ticker_ingest.egmjrygfanjnsfldzmsy:secret@aws-1-us-east-2.pooler.supabase.com:5432/postgres";
const OPT_IN = {
  [FULL_UNIVERSE_OPT_IN_ENV]: FULL_UNIVERSE_OPT_IN_VALUE,
  ASSETSCORE_EVIDENCE_INGEST_DATABASE_SSL_CA: "C:\\Users\\Admin\\supabase-cert\\prod-ca-2021.crt",
} as unknown as NodeJS.ProcessEnv;
const SCRIPT = readFileSync(path.join(process.cwd(), "scripts", "run-universe-canonical-ingest.ts"), "utf8");

function companyfactsRaw(cik: string, payload = JSON.stringify({
  cik: Number(cik),
  facts: { "us-gaap": { Revenues: { units: { USD: [{ start: "2025-01-01", end: "2025-12-31", val: 1, accn: "a", form: "10-K", filed: "2026-02-01" }] } } } },
})) {
  return {
    issuer_cik: cik,
    source_identity: cik,
    raw_payload: payload,
  };
}

describe("M5 full-universe production ingestion guard", () => {
  it("derives exactly 512 missing CIKs and 515 tickers from the bundled map", () => {
    const members = remainingUniverseMembers();
    const allowlist = fullUniverseMissingCikAllowlist(members);
    assert.equal(members.length, 515);
    assert.equal(allowlist.length, 512);
    assert.equal(uniqueIssuerCiks(members).length, 512);
    assert.equal(allowlist.includes("0000018230"), false);
    assert.equal(allowlist.includes("0001341439"), false);
    assert.equal(allowlist.includes("0001467373"), false);
    for (const [left, right] of SHARED_CIK_TICKER_PAIRS) {
      assert.equal(lookupMappedIssuerCik(left), lookupMappedIssuerCik(right));
      assert.equal(members.filter((row) => row.ticker === left || row.ticker === right).length, 2);
    }
  });

  it("keeps the general production guard and three-CIK canary closed", () => {
    assert.throws(() => assertSecureEvidenceIngestUrl(PROD_URL), /production evidence ingestion is blocked/);
    assert.throws(
      () => createEvidenceWriterFromEnvironment({
        ASSETSCORE_EVIDENCE_INGEST_DATABASE_URL: PROD_URL,
        [FULL_UNIVERSE_OPT_IN_ENV]: FULL_UNIVERSE_OPT_IN_VALUE,
      } as unknown as NodeJS.ProcessEnv),
      /production evidence ingestion is blocked/,
    );
    assert.throws(() => assertFullUniverseEvidenceIngestUrl(PROD_URL, {} as unknown as NodeJS.ProcessEnv), /opt-in is required/);
    assert.throws(
      () => assertFullUniverseEvidenceIngestUrl(PROD_URL, {
        [FULL_UNIVERSE_OPT_IN_ENV]: FULL_UNIVERSE_OPT_IN_VALUE,
        [THREE_CIK_CANARY_OPT_IN_ENV]: THREE_CIK_CANARY_OPT_IN_VALUE,
      } as unknown as NodeJS.ProcessEnv),
      /three-CIK canary opt-in cannot authorize full-universe ingestion/,
    );
    assert.throws(
      () => assertThreeCikCanaryEvidenceIngestUrl(PROD_URL, OPT_IN),
      /opt-in is required/,
    );
    assert.doesNotThrow(() => assertFullUniverseEvidenceIngestUrl(PROD_URL, OPT_IN));
    assert.doesNotThrow(() => assertFullUniverseEvidenceIngestUrl(POOLER_URL, OPT_IN));
  });

  it("rejects preserved, unauthorized, mismatched, and filing writes before SQL", async () => {
    const allowlist = fullUniverseMissingCikAllowlist();
    const calls: string[] = [];
    const writer = bindFullUniverseCompanyfactsWriter(createEvidenceWriterFromQuery(async (sql) => {
      calls.push(sql);
      return [{ key: "k" }];
    }), allowlist);
    const allowed = allowlist[0]!;
    await assert.rejects(
      async () => writer.insertCompanyfacts(companyfactsRaw("0000018230"), [{ issuer_cik: "0000018230" }]),
      /preserved CAT\/ORCL\/ACN/,
    );
    await assert.rejects(
      async () => writer.insertCompanyfacts(companyfactsRaw("0000000001"), [{ issuer_cik: "0000000001" }]),
      /outside the authorized allowlist/,
    );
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

  it("ingests one Companyfacts payload per shared CIK and rejects duplicate batch CIKs", async () => {
    const googCik = lookupMappedIssuerCik("GOOG");
    assert.ok(googCik);
    const input = companyfactsIngestInputForCik({
      issuerCik: googCik,
      rawPayload: JSON.stringify({
        cik: Number(googCik),
        facts: { "us-gaap": { Revenues: { units: { USD: [{ start: "2025-01-01", end: "2025-12-31", val: 1, accn: "a", form: "10-K", filed: "2026-02-01" }] } } } },
      }),
      retrievedAt: "2026-12-30T00:00:00.000Z",
    });
    assert.equal(input.ticker ?? null, null);
    const dry = await ingestFullUniverseCompanyfactsBatch([input], { execute: false });
    assert.equal(dry[0]?.status, "accepted");
    await assert.rejects(
      ingestFullUniverseCompanyfactsBatch([input, input], { execute: false }),
      /duplicate issuer CIK/,
    );
    assert.equal(FULL_UNIVERSE_BATCH_SIZE, 8);
    assert.equal(FULL_UNIVERSE_CONCURRENCY, 1);
  });

  it("does not automatically retry an ambiguous write and requires hash reconciliation", async () => {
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
    const cik = fullUniverseMissingCikAllowlist()[0]!;
    const input = companyfactsIngestInputForCik({
      issuerCik: cik,
      rawPayload: JSON.stringify({
        cik: Number(cik),
        facts: { "us-gaap": { Revenues: { units: { USD: [{ start: "2025-01-01", end: "2025-12-31", val: 1, accn: "a", form: "10-K", filed: "2026-02-01" }] } } } },
      }),
      retrievedAt: "2026-12-30T00:00:00.000Z",
    });
    const failed = await ingestCompanyfactsEvidence(input, { writer, execute: true, retryMode: "canary" });
    assert.equal(writes, 1);
    assert.equal(failed.status, "failed");
    await assert.rejects(
      retryFailedEvidenceBatch(
        { mode: "execute", startedAt: "", finishedAt: "", accepted: 0, rejected: 0, failed: 1, items: [failed] },
        [{ kind: "companyfacts", input }],
        { writer, execute: true, retryMode: "canary" },
      ),
      /hash reconciliation is required before retry/,
    );
    const present = await retryCanaryWriteAfterHashReconciliation(
      failed,
      { kind: "companyfacts", input },
      { writer, execute: true, hashReconciler: async () => "present" },
    );
    assert.equal(present.status, "accepted");
    assert.equal(writes, 1);
  });

  it("keeps dry-run as the default and requires the dedicated execute flag", () => {
    assert.match(SCRIPT, /Default is dry-run/);
    assert.match(SCRIPT, new RegExp(FULL_UNIVERSE_EXECUTE_FLAG));
    assert.match(SCRIPT, /--execute-full-universe-derive/);
    assert.match(SCRIPT, /--reconciled-companyfacts/);
    assert.doesNotMatch(SCRIPT, /insertFiling/);
    assert.doesNotMatch(SCRIPT, /fetchSelectedFilingsForIngest/);
  });

  it("uses one restricted connection for full-universe writes", async () => {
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
    const allowlist = fullUniverseMissingCikAllowlist();
    const writer = createFullUniverseEvidenceWriterFromClient(client, allowlist);
    const cik = allowlist[0]!;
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
