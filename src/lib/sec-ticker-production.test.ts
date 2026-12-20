import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { secFactKey, type SecIngestRow } from "./sec-ingest-accounting";
import { assertRestrictedIngestUrl, loadRestrictedIngestCa } from "./sec-ticker-ingest-client";
import { fingerprintSecFact, hashManifest, withManifestHash, type SecTickerManifest } from "./sec-ticker-manifest";
import {
  assertManifestShape,
  assertProductionExecutionGate,
  createAuthorizedProductionClient,
  createIsolatedProductionClient,
  dryRunProductionTickerIngest,
  executeProductionTickerIngest,
  parseProductionCliArgs,
  PRODUCTION_PROJECT_REF,
  verifyProductionManifest,
  type ProductionAuthorization,
} from "./sec-ticker-production";

const ROOT = process.cwd();
const FIXTURES = path.join(ROOT, "src/lib/fixtures/x521");

function loadJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

function acnManifest(): SecTickerManifest {
  return loadJson(path.join(FIXTURES, "acn-manifest.json"));
}
function orclManifest(): SecTickerManifest {
  return loadJson(path.join(FIXTURES, "orcl-canary-manifest.json"));
}
function acnFacts() {
  return loadJson(path.join(FIXTURES, "acn-companyfacts.json"));
}
function orclFacts() {
  return loadJson(path.join(FIXTURES, "orcl-companyfacts.json"));
}
function acnStored(): SecIngestRow[] {
  return loadJson(path.join(FIXTURES, "acn-pre-facts.json"));
}
function orclStored(): SecIngestRow[] {
  return loadJson(path.join(FIXTURES, "orcl-pre-facts.json"));
}

function authorizationFor(manifest: SecTickerManifest): ProductionAuthorization {
  return {
    ticker: manifest.ticker,
    cik: manifest.cik,
    filingCutoff: manifest.filingCutoff,
    manifestHash: manifest.manifestHash,
    keys: manifest.candidates.map((candidate) => secFactKey(candidate)),
    enabled: true,
  };
}

async function executeFixture(manifest: SecTickerManifest, factsTree: unknown, stored: SecIngestRow[]) {
  const authorization = authorizationFor(manifest);
  const client = createIsolatedProductionClient(stored, { authorization });
  const report = await executeProductionTickerIngest({
    ticker: manifest.ticker,
    cik: manifest.cik,
    factsTree,
    rawManifest: manifest,
    expectedHash: manifest.manifestHash,
    client,
    executeFlag: true,
    authorizeProduction: true,
    authorization,
  });
  return { report, client };
}

describe("generic production runner fixtures", () => {
  it("accepts the approved ACN manifest and isolated execution accounting", async () => {
    const manifest = acnManifest();
    const dryRun = dryRunProductionTickerIngest({
      ticker: "ACN",
      cik: "0001467373",
      factsTree: acnFacts(),
      rawManifest: manifest,
      expectedHash: "83330b44c672cc354d65b2c4bee3b91c766f9fa00023649e86879e5475838ea1",
      existing: acnStored(),
    });
    assert.equal(dryRun.status, "ok");
    assert.equal(dryRun.candidateCount, 28);
    assert.equal(dryRun.expectedAccounting.records_inserted, 5);
    assert.equal(dryRun.expectedAccounting.records_updated, 5);
    assert.equal(dryRun.expectedAccounting.records_unchanged, 18);
    assert.equal(dryRun.expectedAccounting.records_retained_conflict, 0);
    assert.equal(dryRun.writesAttempted, 0);

    const { report, client } = await executeFixture(manifest, acnFacts(), acnStored());
    assert.equal(report.status, "ok");
    assert.equal(report.accounting.records_inserted, 5);
    assert.equal(report.accounting.records_updated, 5);
    assert.equal(report.accounting.records_unchanged, 18);
    assert.equal(report.accounting.records_retained_conflict, 0);
    assert.equal(report.retried, false);
    assert.equal(client.writes, 1);
    for (const candidate of manifest.candidates.filter((item) => item.expectedOutcome === "records_updated")) {
      const stored = client.store.get(secFactKey(candidate));
      const before = acnStored().find((row) => secFactKey(row) === secFactKey(candidate));
      assert.equal(Number(stored?.value), Number(before?.value));
    }
  });

  it("accepts the historical ORCL manifest without ticker-specific execution branches", async () => {
    const manifest = orclManifest();
    const dryRun = dryRunProductionTickerIngest({
      ticker: "ORCL",
      cik: "0001341439",
      factsTree: orclFacts(),
      rawManifest: manifest,
      expectedHash: "418adfa315431e9b43923d5551fa3710442235b238f0c8728b9864ca72e8bc6a",
      existing: orclStored(),
    });
    assert.equal(dryRun.status, "ok");
    assert.equal(dryRun.candidateCount, 8);
    assert.equal(dryRun.expectedAccounting.records_inserted, 4);
    assert.equal(dryRun.expectedAccounting.records_updated, 4);

    const { report } = await executeFixture(manifest, orclFacts(), orclStored());
    assert.equal(report.status, "ok");
    assert.equal(report.candidateCount, 8);
    assert.equal(report.accounting.records_inserted, 4);
    assert.equal(report.accounting.records_updated, 4);
    const source = readFileSync(path.join(ROOT, "src/lib/sec-ticker-production.ts"), "utf8");
    assert.doesNotMatch(source, /APPROVED_TICKER = "ORCL"/);
    assert.doesNotMatch(source, /ticker === "ACN"/);
    assert.doesNotMatch(source, /ticker === "ORCL"/);
  });
});

describe("generic production validation", () => {
  it("rejects a wrong ticker", () => {
    const result = verifyProductionManifest({
      rawManifest: acnManifest(),
      ticker: "ORCL",
      cik: "0001467373",
      factsTree: acnFacts(),
    });
    assert.equal(result.ok, false);
  });

  it("rejects a wrong CIK", () => {
    const result = verifyProductionManifest({
      rawManifest: acnManifest(),
      ticker: "ACN",
      cik: "0001341439",
      factsTree: acnFacts(),
    });
    assert.equal(result.ok, false);
  });

  it("rejects a wrong manifest hash", () => {
    const result = verifyProductionManifest({
      rawManifest: acnManifest(),
      ticker: "ACN",
      cik: "0001467373",
      factsTree: acnFacts(),
      expectedHash: "0".repeat(64),
    });
    assert.equal(result.ok, false);
    assert.ok(result.errors.includes("manifest hash mismatch"));
  });

  it("rejects a mixed-ticker manifest", () => {
    const manifest = acnManifest();
    const mixed = {
      ...manifest,
      candidates: manifest.candidates.map((candidate, index) =>
        index === 0 ? { ...candidate, ticker: "ORCL" } : candidate,
      ),
    };
    assert.throws(() => assertManifestShape(mixed), /mixed-ticker/);
  });

  it("rejects duplicate keys", () => {
    const manifest = acnManifest();
    const duplicated = { ...manifest, candidates: [...manifest.candidates, manifest.candidates[0]] };
    assert.throws(() => assertManifestShape(duplicated), /duplicate/);
  });

  it("rejects unauthorized ticker execution", async () => {
    const manifest = acnManifest();
    const authorization = { ...authorizationFor(manifest), ticker: "ORCL", enabled: true };
    const client = createIsolatedProductionClient(acnStored(), { authorization });
    const report = await executeProductionTickerIngest({
      ticker: "ACN",
      cik: "0001467373",
      factsTree: acnFacts(),
      rawManifest: manifest,
      expectedHash: manifest.manifestHash,
      client,
      executeFlag: true,
      authorizeProduction: true,
      authorization,
    });
    assert.equal(report.status, "rejected");
    assert.equal(client.writes, 0);
  });

  it("rejects an unauthorized accession", () => {
    const manifest = acnManifest();
    const facts = structuredClone(acnFacts()) as {
      facts: { "us-gaap": Record<string, { units: Record<string, Array<{ accn?: string; filed?: string }>> }> };
    };
    for (const concept of Object.values(facts.facts["us-gaap"])) {
      for (const units of Object.values(concept.units)) {
        for (const fact of units) {
          if (fact.accn === "0001467373-26-000057") fact.accn = "";
        }
      }
    }
    const result = verifyProductionManifest({
      rawManifest: manifest,
      ticker: "ACN",
      cik: "0001467373",
      factsTree: facts,
    });
    assert.equal(result.ok, false);
  });

  it("rejects an unauthorized candidate key", async () => {
    const manifest = acnManifest();
    const authorization = authorizationFor(manifest);
    authorization.keys = authorization.keys.slice(1);
    const client = createIsolatedProductionClient(acnStored(), { authorization });
    const report = await executeProductionTickerIngest({
      ticker: "ACN",
      cik: "0001467373",
      factsTree: acnFacts(),
      rawManifest: manifest,
      expectedHash: manifest.manifestHash,
      client,
      executeFlag: true,
      authorizeProduction: true,
      authorization,
    });
    assert.equal(report.status, "rejected");
    assert.match(report.error ?? "", /unauthorized candidate key/);
    assert.equal(client.writes, 0);
  });

  it("rejects a missing filing cutoff", () => {
    const manifest = { ...acnManifest(), filingCutoff: "" };
    assert.throws(() => assertManifestShape(manifest), /missing filing cutoff/);
  });

  it("rejects invalid fields", () => {
    const manifest = acnManifest() as SecTickerManifest & { unexpected?: boolean };
    const invalid = { ...manifest, unexpected: true };
    assert.throws(() => assertManifestShape(invalid), /unexpected manifest field/);
    const candidateInvalid = {
      ...acnManifest(),
      candidates: acnManifest().candidates.map((candidate, index) =>
        index === 0 ? { ...candidate, extra: true } : candidate,
      ),
    };
    assert.throws(() => assertManifestShape(candidateInvalid), /unexpected candidate field/);
  });
});

describe("production gate", () => {
  const prodUrl = `postgresql://sec_ticker_ingest.${PRODUCTION_PROJECT_REF}:placeholder@aws-1-us-east-2.pooler.supabase.com:5432/postgres`;
  const caPath = path.join(ROOT, "src/lib/fixtures/x521/missing-ca.pem");

  it("rejects a production project mismatch", () => {
    assert.throws(
      () =>
        assertProductionExecutionGate({
          execute: true,
          authorizeProduction: true,
          manifestHash: "abc",
          verifiedHash: "abc",
          databaseUrl: "postgresql://sec_ticker_ingest.ynuflqniiwkpcxjtbnto:placeholder@localhost:5432/postgres",
          caPath: "ca.pem",
        }),
      /production project ref/,
    );
  });

  it("rejects missing production permission", () => {
    assert.throws(
      () =>
        assertProductionExecutionGate({
          execute: true,
          authorizeProduction: false,
          manifestHash: "abc",
          verifiedHash: "abc",
          databaseUrl: prodUrl,
          caPath: "ca.pem",
        }),
      /--authorize-production/,
    );
    assert.throws(() => parseProductionCliArgs(["--ticker", "ACN", "--manifest", "m.json", "--allowProduction"]), /allowProduction/);
  });

  it("rejects an incorrect database identity", () => {
    assert.throws(
      () => assertRestrictedIngestUrl("postgresql://service_role:placeholder@127.0.0.1:5432/postgres", { allowProduction: true }),
      /sec_ticker_ingest/,
    );
  });

  it("rejects TLS verification failure when the CA is missing", async () => {
    assert.throws(
      () =>
        assertProductionExecutionGate({
          execute: true,
          authorizeProduction: true,
          manifestHash: "abc",
          verifiedHash: "abc",
          databaseUrl: prodUrl,
          caPath,
        }),
      /TLS CA certificate/,
    );
    assert.throws(() => loadRestrictedIngestCa(caPath), /TLS CA certificate/);
  });

  it("does not expose an unrestricted allowProduction caller option", async () => {
    await assert.rejects(
      () =>
        createAuthorizedProductionClient({
          databaseUrl: prodUrl,
          manifestHash: "abc",
          gatePassed: false,
        }),
      /production permission was not granted/,
    );
    const cli = readFileSync(path.join(ROOT, "scripts/ingest-sec-ticker-production.ts"), "utf8");
    assert.match(cli, /allowProduction is never accepted from the caller/);
    assert.doesNotMatch(cli, /allowProduction:\s*true/);
    const lib = readFileSync(path.join(ROOT, "src/lib/sec-ticker-production.ts"), "utf8");
    assert.match(lib, /allowProduction: true/);
    assert.match(lib, /gatePassed/);
  });
});

describe("production accounting and failure handling", () => {
  const factsTree = {
    facts: {
      "us-gaap": {
        NetIncomeLoss: {
          units: {
            USD: [
              {
                start: "2025-01-01",
                end: "2025-12-31",
                val: 120,
                accn: "0002058873-26-000010",
                fy: 2025,
                fp: "FY",
                form: "10-K",
                filed: "2026-03-01",
              },
            ],
          },
        },
      },
    },
  };

  function qRow(overrides: Partial<SecIngestRow> = {}): SecIngestRow {
    return {
      ticker: "Q",
      concept: "NetIncomeLoss",
      period_end: "2025-12-31",
      method: "annual_fact",
      value: 120,
      unit: "USD",
      form: "10-K",
      accession: "0002058873-26-000010",
      filed: "2026-03-01",
      retrieved_at: "2026-12-19T00:00:00.000Z",
      validation_status: "valid",
      limitation: null,
      ...overrides,
    };
  }

  it("classifies an equal-filed conflict", async () => {
    const facts = {
      facts: {
        "us-gaap": {
          NetIncomeLoss: {
            units: {
              USD: [{ start: "2025-01-01", end: "2025-12-31", val: 999, accn: "0002058873-26-000099", fy: 2025, fp: "FY", form: "10-K", filed: "2026-02-26" }],
            },
          },
        },
      },
    };
    const existing = qRow({ value: 100, filed: "2026-02-26", accession: "0002058873-26-000010" });
    const draft = withManifestHash({
      schemaVersion: "x5.13-sec-ticker-manifest-1",
      ticker: "Q",
      cik: "0002058873",
      concepts: ["NetIncomeLoss"],
      periodRange: { min: "2025-12-31", max: "2025-12-31" },
      filingCutoff: "2026-11-04",
      candidateCount: 1,
      candidates: [
        {
          ticker: "Q",
          concept: "NetIncomeLoss",
          period_end: "2025-12-31",
          method: "annual_fact",
          filed: "2026-02-26",
          fingerprint: "pending",
          expectedOutcome: "records_retained_conflict",
          unresolved: false,
        },
      ],
    });
    const preview = verifyProductionManifest({
      rawManifest: { ...draft, candidates: [{ ...draft.candidates[0], fingerprint: "pending" }], manifestHash: "pending" },
      ticker: "Q",
      cik: "0002058873",
      factsTree: facts,
    });
    assert.equal(preview.sendable.length, 1);
    const manifest = withManifestHash({
      ...draft,
      candidates: [{ ...draft.candidates[0], fingerprint: preview.sendable[0] ? fingerprintSecFact(preview.sendable[0]) : "" }],
    });
    const authorization = authorizationFor(manifest);
    const client = createIsolatedProductionClient([existing], { authorization });
    const report = await executeProductionTickerIngest({
      ticker: "Q",
      cik: "0002058873",
      factsTree: facts,
      rawManifest: manifest,
      expectedHash: manifest.manifestHash,
      client,
      executeFlag: true,
      authorizeProduction: true,
      authorization,
    });
    assert.equal(report.status, "ok");
    assert.equal(report.accounting.records_retained_conflict, 1);
    assert.equal(report.accounting.records_updated, 0);
    assert.equal(Number(client.store.get(secFactKey(existing))?.value), 100);
  });

  it("classifies an older filing conflict", async () => {
    const facts = {
      facts: {
        "us-gaap": {
          NetIncomeLoss: {
            units: {
              USD: [{ start: "2025-01-01", end: "2025-12-31", val: 80, accn: "0002058873-25-000001", fy: 2025, fp: "FY", form: "10-K", filed: "2025-02-26" }],
            },
          },
        },
      },
    };
    const existing = qRow({ value: 100, filed: "2026-02-26", accession: "0002058873-26-000010" });
    const previewFacts = facts;
    const skeleton = withManifestHash({
      schemaVersion: "x5.13-sec-ticker-manifest-1",
      ticker: "Q",
      cik: "0002058873",
      concepts: ["NetIncomeLoss"],
      periodRange: { min: "2025-12-31", max: "2025-12-31" },
      filingCutoff: "2026-11-04",
      candidateCount: 1,
      candidates: [
        {
          ticker: "Q",
          concept: "NetIncomeLoss",
          period_end: "2025-12-31",
          method: "annual_fact",
          filed: "2025-02-26",
          fingerprint: "pending",
          expectedOutcome: "records_retained_older_or_invalid",
          unresolved: false,
        },
      ],
    });
    const preview = verifyProductionManifest({
      rawManifest: { ...skeleton, manifestHash: hashManifest({ ...skeleton, candidates: [{ ...skeleton.candidates[0], fingerprint: "pending" }] }) },
      ticker: "Q",
      cik: "0002058873",
      factsTree: previewFacts,
    });
    const manifest = withManifestHash({
      ...skeleton,
      candidates: [{ ...skeleton.candidates[0], fingerprint: fingerprintSecFact(preview.sendable[0]) }],
    });
    const authorization = authorizationFor(manifest);
    const client = createIsolatedProductionClient([existing], { authorization });
    const report = await executeProductionTickerIngest({
      ticker: "Q",
      cik: "0002058873",
      factsTree: facts,
      rawManifest: manifest,
      expectedHash: manifest.manifestHash,
      client,
      executeFlag: true,
      authorizeProduction: true,
      authorization,
    });
    assert.equal(report.accounting.records_retained_older_or_invalid, 1);
    assert.equal(Number(client.store.get(secFactKey(existing))?.value), 100);
  });

  it("classifies a newer filing replacement", async () => {
    const existing = qRow({ value: 100, filed: "2026-02-26", accession: "0002058873-26-000001" });
    const skeleton = withManifestHash({
      schemaVersion: "x5.13-sec-ticker-manifest-1",
      ticker: "Q",
      cik: "0002058873",
      concepts: ["NetIncomeLoss"],
      periodRange: { min: "2025-12-31", max: "2025-12-31" },
      filingCutoff: "2026-11-04",
      candidateCount: 1,
      candidates: [
        {
          ticker: "Q",
          concept: "NetIncomeLoss",
          period_end: "2025-12-31",
          method: "annual_fact",
          filed: "2026-03-01",
          fingerprint: "pending",
          expectedOutcome: "records_updated",
          unresolved: false,
        },
      ],
    });
    const preview = verifyProductionManifest({
      rawManifest: skeleton,
      ticker: "Q",
      cik: "0002058873",
      factsTree,
    });
    const manifest = withManifestHash({
      ...skeleton,
      candidates: [{ ...skeleton.candidates[0], fingerprint: fingerprintSecFact(preview.sendable[0]) }],
    });
    const authorization = authorizationFor(manifest);
    const client = createIsolatedProductionClient([existing], { authorization });
    const report = await executeProductionTickerIngest({
      ticker: "Q",
      cik: "0002058873",
      factsTree,
      rawManifest: manifest,
      expectedHash: manifest.manifestHash,
      client,
      executeFlag: true,
      authorizeProduction: true,
      authorization,
    });
    assert.equal(report.accounting.records_updated, 1);
    assert.equal(Number(client.store.get(secFactKey(existing))?.value), 120);
  });

  it("classifies an identical retry as unchanged", async () => {
    const skeleton = withManifestHash({
      schemaVersion: "x5.13-sec-ticker-manifest-1",
      ticker: "Q",
      cik: "0002058873",
      concepts: ["NetIncomeLoss"],
      periodRange: { min: "2025-12-31", max: "2025-12-31" },
      filingCutoff: "2026-11-04",
      candidateCount: 1,
      candidates: [
        {
          ticker: "Q",
          concept: "NetIncomeLoss",
          period_end: "2025-12-31",
          method: "annual_fact",
          filed: "2026-03-01",
          fingerprint: "pending",
          expectedOutcome: "records_unchanged",
          unresolved: false,
        },
      ],
    });
    const preview = verifyProductionManifest({
      rawManifest: skeleton,
      ticker: "Q",
      cik: "0002058873",
      factsTree,
    });
    const manifest = withManifestHash({
      ...skeleton,
      candidates: [{ ...skeleton.candidates[0], fingerprint: fingerprintSecFact(preview.sendable[0]) }],
    });
    const authorization = authorizationFor(manifest);
    const existing = { ...preview.sendable[0] };
    const client = createIsolatedProductionClient([existing], { authorization });
    const report = await executeProductionTickerIngest({
      ticker: "Q",
      cik: "0002058873",
      factsTree,
      rawManifest: manifest,
      expectedHash: manifest.manifestHash,
      client,
      executeFlag: true,
      authorizeProduction: true,
      authorization,
    });
    assert.equal(report.accounting.records_unchanged, 1);
    assert.equal(report.accounting.records_inserted, 0);
    assert.equal(report.accounting.records_updated, 0);
  });

  it("returns an ambiguous status and does not retry", async () => {
    const manifest = acnManifest();
    const authorization = authorizationFor(manifest);
    const client = createIsolatedProductionClient(acnStored(), { authorization, throwOnUpsert: true });
    const report = await executeProductionTickerIngest({
      ticker: "ACN",
      cik: "0001467373",
      factsTree: acnFacts(),
      rawManifest: manifest,
      expectedHash: manifest.manifestHash,
      client,
      executeFlag: true,
      authorizeProduction: true,
      authorization,
    });
    assert.equal(report.status, "ambiguous");
    assert.equal(report.retried, false);
    assert.equal(client.writes, 1);
    const source = readFileSync(path.join(ROOT, "src/lib/sec-ticker-production.ts"), "utf8");
    assert.doesNotMatch(source, /retry/i);
    assert.match(source, /retried: false/);
  });

  it("does not treat an incomplete return as proof of writes", async () => {
    const manifest = acnManifest();
    const authorization = authorizationFor(manifest);
    const client = createIsolatedProductionClient(acnStored(), { authorization, incompleteReturn: true });
    const report = await executeProductionTickerIngest({
      ticker: "ACN",
      cik: "0001467373",
      factsTree: acnFacts(),
      rawManifest: manifest,
      expectedHash: manifest.manifestHash,
      client,
      executeFlag: true,
      authorizeProduction: true,
      authorization,
    });
    assert.equal(report.status, "ambiguous");
    assert.equal(report.accounting.records_inserted, 0);
    assert.equal(report.accounting.records_updated, 0);
  });
});
