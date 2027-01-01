import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  fetchCompanyfactsForIngest,
  ingestCompanyfactsEvidence,
  ingestEvidenceBatch,
  ingestFilingEvidence,
  retryFailedEvidenceBatch,
  type IngestIdentityResolver,
} from "./canonical-evidence-ingest";
import {
  assertSecureEvidenceIngestUrl,
  createEvidenceWriterFromQuery,
  type EvidenceWriter,
} from "./canonical-evidence-ingest-writer";
import { rawContentHash } from "./canonical-evidence-store";
import { createSecRequestPolicy } from "./sec-request-policy";
import { filingContentHash } from "./filing-evidence-persistence";

const DRAFT = readFileSync(path.join(process.cwd(), "docs", "m5-optimization-phase11", "database-schema-proposal.sql"), "utf8");
const CAT_CIK = "0000018230";
const OTHER_CIK = "0001403161";
const RETRIEVED = "2026-12-26T00:00:00.000Z";
const CAT_FACTS_FILE = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase3", "companyfacts", "0000018230.json");

const BOOTSTRAP = `
  create role anon nologin noinherit;
  create role authenticated nologin noinherit;
  create role service_role nologin noinherit bypassrls;
  create role sec_ticker_ingest nologin noinherit;
  create role app_owner login createrole;
  grant usage, create on schema public to app_owner with grant option;
  grant usage on schema public to anon, authenticated, service_role, sec_ticker_ingest;
`;

function compactCompanyfacts(cik: string, value = 100) {
  return JSON.stringify({
    cik: Number(cik),
    entityName: "TEST ISSUER",
    facts: {
      "us-gaap": {
        Revenues: {
          units: {
            USD: [{ start: "2025-01-01", end: "2025-12-31", val: value, accn: "0000018230-26-000001", form: "10-K", filed: "2026-02-01" }],
          },
        },
      },
    },
  });
}

function syntheticFiling(cik: string, revenues = "100") {
  return `<html><body><ix:header><ix:resources>
    <xbrli:context id="annual"><xbrli:entity><xbrli:identifier scheme="http://www.sec.gov/CIK">${cik}</xbrli:identifier></xbrli:entity><xbrli:period><xbrli:startDate>2025-01-01</xbrli:startDate><xbrli:endDate>2025-12-31</xbrli:endDate></xbrli:period></xbrli:context>
    <xbrli:unit id="usd"><xbrli:measure>iso4217:USD</xbrli:measure></xbrli:unit>
  </ix:resources></ix:header>
  <ix:nonFraction name="us-gaap:Revenues" contextRef="annual" unitRef="usd" decimals="0">${revenues}</ix:nonFraction>
  </body></html>`;
}

function catIdentity(): IngestIdentityResolver {
  return (ticker, issuerCik) => {
    if (ticker !== "CAT") return null;
    return {
      cik: issuerCik === CAT_CIK ? CAT_CIK : issuerCik,
      validationStatus: issuerCik === CAT_CIK ? "verified" : "conflicting",
      listedSecurityClass: "Common Stock",
      shareClassIdentifier: "us-gaap:CommonStockMember",
    };
  };
}

async function as(db: PGlite, role: string, sql: string, params: unknown[] = []) {
  await db.exec("begin");
  try {
    await db.exec(`set local role ${role}`);
    const result = await db.query(sql, params);
    await db.exec("commit");
    return result;
  } catch (error) {
    await db.exec("rollback");
    throw error;
  }
}

function pgliteWriter(db: PGlite, role = "sec_ticker_ingest"): EvidenceWriter {
  let chain = Promise.resolve();
  const query = (sql: string, params: unknown[] = []) => {
    const run = chain.then(async () => {
      const result = await as(db, role, sql, params);
      return result.rows as Array<{ key: string | null }>;
    });
    chain = run.then(() => undefined, () => undefined);
    return run;
  };
  return createEvidenceWriterFromQuery(query);
}

describe("M5 canonical evidence ingestion", { concurrency: false }, () => {
  let db: PGlite;

  before(async () => {
    db = new PGlite();
    await db.exec(BOOTSTRAP);
    await db.exec("set role app_owner");
    await db.exec(DRAFT);
    await db.exec("reset role");
  });

  it("ingests valid Companyfacts through the restricted writer and keeps a duplicate idempotent", async () => {
    const rawPayload = compactCompanyfacts(CAT_CIK);
    const input = {
      issuerCik: CAT_CIK,
      ticker: "CAT",
      rawPayload,
      sourceUrl: "https://data.sec.gov/api/xbrl/companyfacts/CIK0000018230.json",
      retrievedAt: RETRIEVED,
      expectedHash: rawContentHash(rawPayload),
    };
    const options = { writer: pgliteWriter(db), identityResolver: catIdentity(), execute: true };
    const first = await ingestCompanyfactsEvidence(input, options);
    const second = await ingestCompanyfactsEvidence(input, options);
    assert.equal(first.status, "accepted");
    assert.equal(second.status, "accepted");
    assert.equal(first.writerKey, second.writerKey);
    assert.equal(first.observationCount, 1);
    const rows = await db.query<{ count: string }>("select count(*)::text as count from public.sec_companyfacts_raw");
    const observations = await db.query<{ count: string }>("select count(*)::text as count from public.sec_companyfacts_observations");
    assert.equal(rows.rows[0]?.count, "1");
    assert.equal(observations.rows[0]?.count, "1");
  });

  it("ingests representative CAT Companyfacts and valid filing evidence", async () => {
    const fullPayload = JSON.parse(readFileSync(CAT_FACTS_FILE, "utf8")) as {
      cik: number;
      entityName: string;
      facts: { "us-gaap": Record<string, unknown> };
    };
    const rawPayload = JSON.stringify({
      cik: fullPayload.cik,
      entityName: fullPayload.entityName,
      facts: {
        "us-gaap": {
          Revenues: fullPayload.facts["us-gaap"].Revenues,
          NetIncomeLoss: fullPayload.facts["us-gaap"].NetIncomeLoss,
          Assets: fullPayload.facts["us-gaap"].Assets,
        },
      },
    });
    const facts = await ingestCompanyfactsEvidence({
      issuerCik: CAT_CIK,
      rawPayload,
      sourceUrl: "local://companyfacts/CAT",
      retrievedAt: RETRIEVED,
    }, { writer: pgliteWriter(db), execute: true });
    assert.equal(facts.status, "accepted");
    assert.ok(facts.observationCount > 0);

    const html = syntheticFiling(CAT_CIK);
    const filing = await ingestFilingEvidence({
      issuerCik: CAT_CIK,
      ticker: "CAT",
      accession: "0000018230-26-000001",
      document: "cat-20251231.htm",
      rawDocument: html,
      sourceUrl: "local://filings/CAT",
      retrievedAt: RETRIEVED,
      expectedHash: filingContentHash(html),
      form: "10-K",
      filingDate: "2026-02-01",
      reportDate: "2025-12-31",
    }, { writer: pgliteWriter(db), identityResolver: catIdentity(), execute: true });
    assert.equal(filing.status, "accepted");
    assert.equal(filing.observationCount, 1);
    const stored = await db.query<{ scoring_eligible: boolean }>("select scoring_eligible from public.sec_filing_evidence_observations");
    assert.equal(stored.rows[0]?.scoring_eligible, false);
  });

  it("rejects hash mismatch, CIK mismatch, malformed payloads, and missing required fields", async () => {
    const rawPayload = compactCompanyfacts(CAT_CIK);
    const options = { writer: pgliteWriter(db), execute: true };
    const hash = await ingestCompanyfactsEvidence({
      issuerCik: CAT_CIK,
      rawPayload,
      sourceUrl: "local://companyfacts/CAT",
      retrievedAt: RETRIEVED,
      expectedHash: "deadbeef",
    }, options);
    const cik = await ingestCompanyfactsEvidence({
      issuerCik: OTHER_CIK,
      rawPayload,
      sourceUrl: "local://companyfacts/CAT",
      retrievedAt: RETRIEVED,
    }, options);
    const malformed = await ingestCompanyfactsEvidence({
      issuerCik: CAT_CIK,
      rawPayload: "{not-json",
      sourceUrl: "local://companyfacts/CAT",
      retrievedAt: RETRIEVED,
    }, options);
    const missing = await ingestCompanyfactsEvidence({
      issuerCik: CAT_CIK,
      rawPayload,
      sourceUrl: "",
      retrievedAt: RETRIEVED,
    }, options);
    assert.equal(hash.status, "rejected");
    assert.match(hash.reason, /hash/);
    assert.equal(cik.status, "rejected");
    assert.match(cik.reason, /CIK/);
    assert.equal(malformed.status, "rejected");
    assert.equal(missing.status, "rejected");
    assert.match(missing.reason, /source URL/);
  });

  it("preserves conflicting Companyfacts versions and rejects filing entity mismatches", async () => {
    const first = compactCompanyfacts(OTHER_CIK, 10);
    const second = compactCompanyfacts(OTHER_CIK, 20);
    const options = { writer: pgliteWriter(db), execute: true };
    const a = await ingestCompanyfactsEvidence({
      issuerCik: OTHER_CIK,
      rawPayload: first,
      sourceUrl: "local://companyfacts/V",
      retrievedAt: "2026-12-26T00:00:00.000Z",
    }, options);
    const b = await ingestCompanyfactsEvidence({
      issuerCik: OTHER_CIK,
      rawPayload: second,
      sourceUrl: "local://companyfacts/V",
      retrievedAt: "2026-12-27T00:00:00.000Z",
    }, options);
    assert.equal(a.status, "accepted");
    assert.equal(b.status, "accepted");
    assert.notEqual(a.contentHash, b.contentHash);
    const versions = await db.query<{ count: string }>(
      "select count(*)::text as count from public.sec_companyfacts_raw where issuer_cik = $1",
      [OTHER_CIK],
    );
    assert.equal(versions.rows[0]?.count, "2");

    const mismatch = await ingestFilingEvidence({
      issuerCik: CAT_CIK,
      accession: "0000018230-26-000099",
      document: "wrong.htm",
      rawDocument: syntheticFiling(OTHER_CIK),
      retrievedAt: RETRIEVED,
    }, options);
    assert.equal(mismatch.status, "rejected");
    assert.match(mismatch.reason, /entity CIK/);
  });

  it("rejects writer permission errors, closed writers, and missing identity", async () => {
    const rawPayload = compactCompanyfacts(CAT_CIK);
    const denied = await ingestCompanyfactsEvidence({
      issuerCik: CAT_CIK,
      rawPayload,
      sourceUrl: "local://companyfacts/CAT",
      retrievedAt: RETRIEVED,
    }, { writer: pgliteWriter(db, "authenticated"), execute: true });
    assert.equal(denied.status, "rejected");
    assert.match(denied.reason, /permission denied/);

    const closed = await ingestCompanyfactsEvidence({
      issuerCik: CAT_CIK,
      rawPayload,
      sourceUrl: "local://companyfacts/CAT",
      retrievedAt: RETRIEVED,
    }, { execute: true });
    assert.equal(closed.status, "failed");
    assert.match(closed.reason, /writer is unavailable/);

    const identity = await ingestCompanyfactsEvidence({
      issuerCik: CAT_CIK,
      ticker: "CAT",
      rawPayload,
      sourceUrl: "local://companyfacts/CAT",
      retrievedAt: RETRIEVED,
    }, { writer: pgliteWriter(db), execute: true });
    assert.equal(identity.status, "rejected");
    assert.match(identity.reason, /identity is unavailable/);
  });

  it("retries transient writer failure, isolates partial batch failure, and accepts concurrent duplicates", async () => {
    let attempts = 0;
    const flaky: EvidenceWriter = {
      async insertCompanyfacts(raw, observations) {
        attempts += 1;
        if (attempts < 3) throw new Error("connection timeout");
        return pgliteWriter(db).insertCompanyfacts(raw, observations);
      },
      async insertFiling(document, observations) {
        return pgliteWriter(db).insertFiling(document, observations);
      },
    };
    const retryPayload = compactCompanyfacts("0000000001", 7);
    const retried = await ingestCompanyfactsEvidence({
      issuerCik: "0000000001",
      rawPayload: retryPayload,
      sourceUrl: "local://companyfacts/retry",
      retrievedAt: RETRIEVED,
    }, { writer: flaky, execute: true });
    assert.equal(retried.status, "accepted");
    assert.equal(retried.attempts, 3);

    const good = compactCompanyfacts("0000000002", 8);
    const batch = await ingestEvidenceBatch([
      {
        kind: "companyfacts",
        input: {
          issuerCik: "0000000002",
          rawPayload: good,
          sourceUrl: "local://companyfacts/good",
          retrievedAt: RETRIEVED,
        },
      },
      {
        kind: "companyfacts",
        input: {
          issuerCik: "0000000003",
          rawPayload: "{bad",
          sourceUrl: "local://companyfacts/bad",
          retrievedAt: RETRIEVED,
        },
      },
    ], { writer: pgliteWriter(db), execute: true });
    assert.equal(batch.accepted, 1);
    assert.equal(batch.rejected, 1);

    const failedBatch = await ingestEvidenceBatch([
      {
        kind: "companyfacts",
        input: {
          issuerCik: "0000000003",
          rawPayload: compactCompanyfacts("0000000003", 9),
          sourceUrl: "local://companyfacts/retry-failed",
          retrievedAt: RETRIEVED,
        },
      },
    ], { execute: true });
    assert.equal(failedBatch.failed, 1);
    const repaired = await retryFailedEvidenceBatch(failedBatch, [
      {
        kind: "companyfacts",
        input: {
          issuerCik: "0000000003",
          rawPayload: compactCompanyfacts("0000000003", 9),
          sourceUrl: "local://companyfacts/retry-failed",
          retrievedAt: RETRIEVED,
        },
      },
    ], { writer: pgliteWriter(db), execute: true });
    assert.equal(repaired.accepted, 1);
    assert.equal(repaired.failed, 0);

    const concurrentPayload = compactCompanyfacts("0000000004", 11);
    const concurrentInput = {
      issuerCik: "0000000004",
      rawPayload: concurrentPayload,
      sourceUrl: "local://companyfacts/concurrent",
      retrievedAt: RETRIEVED,
    };
    const [left, right] = await Promise.all([
      ingestCompanyfactsEvidence(concurrentInput, { writer: pgliteWriter(db), execute: true }),
      ingestCompanyfactsEvidence(concurrentInput, { writer: pgliteWriter(db), execute: true }),
    ]);
    assert.equal(left.status, "accepted");
    assert.equal(right.status, "accepted");
    const concurrentRows = await db.query<{ count: string }>(
      "select count(*)::text as count from public.sec_companyfacts_raw where issuer_cik = $1",
      ["0000000004"],
    );
    assert.equal(concurrentRows.rows[0]?.count, "1");
  });

  it("enforces immutability and fails closed when SEC evidence is unavailable", async () => {
    await assert.rejects(
      db.query("update public.sec_companyfacts_raw set content_hash = 'x' where issuer_cik = $1", [CAT_CIK]),
      /immutable|permission denied/,
    );
    const policy = createSecRequestPolicy({
      userAgent: "AssetScore test",
      minIntervalMs: 0,
      timeoutMs: 50,
      maxAttempts: 1,
      transport: async () => ({ status: 404, body: "missing" }),
      sleep: async () => undefined,
    });
    await assert.rejects(
      fetchCompanyfactsForIngest(CAT_CIK, policy, RETRIEVED),
      /404/,
    );
    assert.throws(
      () => assertSecureEvidenceIngestUrl("postgresql://sec_ticker_ingest:secret@db.egmjrygfanjnsfldzmsy.supabase.co:5432/postgres"),
      /production evidence ingestion is blocked/,
    );
    const dry = await ingestCompanyfactsEvidence({
      issuerCik: CAT_CIK,
      rawPayload: compactCompanyfacts(CAT_CIK),
      sourceUrl: "local://companyfacts/CAT",
      retrievedAt: RETRIEVED,
    });
    assert.equal(dry.status, "accepted");
    assert.equal(dry.writerKey, null);
    assert.match(dry.reason, /dry-run/);
  });
});
