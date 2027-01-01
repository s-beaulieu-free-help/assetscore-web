import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  FULL_UNIVERSE_OPT_IN_ENV,
  FULL_UNIVERSE_OPT_IN_VALUE,
  THREE_CIK_CANARY_OPT_IN_ENV,
  THREE_CIK_CANARY_OPT_IN_VALUE,
  assertFullUniverseEvidenceIngestUrl,
  assertSecureEvidenceIngestUrl,
} from "./canonical-evidence-ingest-writer";
import {
  STAGE1_RECOVERY_OPT_IN_ENV,
  STAGE1_RECOVERY_OPT_IN_VALUE,
} from "./canonical-universe-recovery-writer";
import {
  STAGE2_CIK_COUNT,
  STAGE2_FROZEN_RETRIEVED_AT,
  STAGE2_TICKER_COUNT,
  approvedStage2CikEvidence,
  assertApprovedStage2Cache,
  assertApprovedStage2ObservationCount,
  assertApprovedStage2Payloads,
  assertFrozenStage2RetrievedAt,
  loadStage2CachePayloads,
  stage2TickerAllowlist,
} from "./canonical-universe-stage2-approved";
import { loadStage2FrozenInventory } from "./canonical-universe-stage2-inventory";
import {
  deriveStage2Ticker,
  dryRunStage2,
  executeStage2,
  readStage2Manifest,
  stage2HasUnresolved,
} from "./canonical-universe-stage2";
import {
  STAGE2_OPT_IN_ENV,
  STAGE2_OPT_IN_VALUE,
  STAGE2_QUERY_TIMEOUT_MS,
  STAGE2_STATEMENT_TIMEOUT_MS,
  assertStage2EvidenceIngestUrl,
  createStage2DerivedWriterFromClient,
  stage2EvidenceIngestClientConfig,
} from "./canonical-universe-stage2-writer";
import type { CanaryQueryClient } from "./canonical-evidence-ingest-writer";

const CACHE_DIR = path.join(process.cwd(), ".cache", "m5-universe-companyfacts");
const PROD_URL = "postgresql://sec_ticker_ingest:secret@db.egmjrygfanjnsfldzmsy.supabase.co:5432/postgres";
const POOLER_URL = "postgresql://sec_ticker_ingest.egmjrygfanjnsfldzmsy:secret@aws-1-us-east-2.pooler.supabase.com:5432/postgres";
const STAGE2_OPT_IN = {
  [STAGE2_OPT_IN_ENV]: STAGE2_OPT_IN_VALUE,
  ASSETSCORE_EVIDENCE_INGEST_DATABASE_SSL_CA: "C:\\Users\\Admin\\supabase-cert\\prod-ca-2021.crt",
} as unknown as NodeJS.ProcessEnv;
const SCRIPT = readFileSync(path.join(process.cwd(), "scripts", "run-universe-canonical-stage2.ts"), "utf8");
const LAUNCHER = readFileSync(path.join(process.cwd(), "scripts", "run-phase12-stage2-derivation.ps1"), "utf8");
const WRITER_SOURCE = readFileSync(path.join(process.cwd(), "src", "lib", "canonical-evidence-ingest-writer.ts"));
const RUNTIME_SOURCE = readFileSync(path.join(process.cwd(), "src", "lib", "canonical-universe-ingest-runtime.ts"));
const STAGE2_WRITER_SOURCE = readFileSync(path.join(process.cwd(), "src", "lib", "canonical-universe-stage2-writer.ts"), "utf8");
const LEGACY_RUNNER = readFileSync(path.join(process.cwd(), "scripts", "run-universe-canonical-ingest.ts"));

function sha256(buffer: Buffer) {
  return createHash("sha256").update(buffer).digest("hex").toUpperCase();
}

function tempManifest() {
  return path.join(mkdtempSync(path.join(os.tmpdir(), "stage2-")), "manifest.json");
}

describe("M5 stage 2 derivation guard, evidence binding, and failure handling", () => {
  it("validates all 512 approved cache payloads and the 515-ticker write scope", () => {
    const members = stage2TickerAllowlist();
    const approved = assertApprovedStage2Cache(CACHE_DIR);
    assert.equal(members.length, STAGE2_TICKER_COUNT);
    assert.equal(approved.payloads.size, STAGE2_CIK_COUNT);
    assert.equal(approvedStage2CikEvidence().length, 512);
    assert.equal(members.some((row) => row.ticker === "CAT" || row.ticker === "ORCL" || row.ticker === "ACN"), false);
    assert.equal(members.some((row) => row.issuerCik === "0000018230" || row.issuerCik === "0001341439" || row.issuerCik === "0001467373"), false);
  });

  it("fails closed on missing, unexpected, hash, observation-count, and protected-scope evidence", () => {
    const payloads = loadStage2CachePayloads(CACHE_DIR);
    const first = approvedStage2CikEvidence()[0]!;
    const missing = new Map(payloads);
    missing.delete(first.issuerCik);
    assert.throws(() => assertApprovedStage2Payloads(missing), /missing|not 512/);

    const unexpected = new Map(payloads);
    unexpected.set("0000000001", payloads.get(first.issuerCik)!);
    assert.throws(() => assertApprovedStage2Payloads(unexpected), /unexpected Stage 2 cache CIK|not 512/);

    const hashMismatch = new Map(payloads);
    hashMismatch.set(first.issuerCik, `${payloads.get(first.issuerCik)!} `);
    assert.throws(() => assertApprovedStage2Payloads(hashMismatch), /hash does not match/);

    const parsed = JSON.parse(payloads.get(first.issuerCik)!);
    assert.throws(
      () => assertApprovedStage2ObservationCount(first.issuerCik, parsed, first.contentHash, first.observationCount + 1),
      /observation count does not match/,
    );

    const protectedScope = new Map(payloads);
    protectedScope.delete(first.issuerCik);
    protectedScope.set("0000018230", payloads.get(first.issuerCik)!);
    assert.throws(() => assertApprovedStage2Payloads(protectedScope), /missing|unexpected|preserved CAT/);
  });

  it("freezes retrievedAt and produces identical derivation payloads", () => {
    const inventory = loadStage2FrozenInventory();
    const member = inventory.tickers[0]!;
    const rawPayload = readFileSync(path.join(CACHE_DIR, `${member.issuerCik}.json`), "utf8");
    const first = deriveStage2Ticker({
      ticker: member.ticker,
      issuerCik: member.issuerCik,
      rawPayload,
      retrievedAt: STAGE2_FROZEN_RETRIEVED_AT,
    });
    const second = deriveStage2Ticker({
      ticker: member.ticker,
      issuerCik: member.issuerCik,
      rawPayload,
      retrievedAt: STAGE2_FROZEN_RETRIEVED_AT,
    });
    assert.equal(JSON.stringify(first.acceptedMetrics), JSON.stringify(second.acceptedMetrics));
    assert.equal(JSON.stringify(first.snapshot), JSON.stringify(second.snapshot));
    assert.equal(first.acceptedMetrics.every((row) => row.validated_at === STAGE2_FROZEN_RETRIEVED_AT), true);
    assert.equal(first.snapshot?.generated_at, STAGE2_FROZEN_RETRIEVED_AT);
    assert.throws(() => assertFrozenStage2RetrievedAt("2026-12-31T12:00:01.000Z"), /frozen value/);
    assert.throws(() => deriveStage2Ticker({
      ticker: member.ticker,
      issuerCik: member.issuerCik,
      rawPayload,
      retrievedAt: "2026-12-31T12:00:01.000Z",
    }), /frozen value/);
  });

  it("keeps original production guards unchanged and rejects Stage 1 flags", () => {
    assert.equal(sha256(WRITER_SOURCE), "27C00CEF2F7BFEB6DAC145DE6E48E359AA51835C317C4B2F5D263E453183DAB5");
    assert.equal(sha256(RUNTIME_SOURCE), "951CC74F7F26E69D48192BCFB7A48F907F78CB38B70972B14939AE629D0A6EEB");
    assert.equal(sha256(LEGACY_RUNNER), "1066E80AC10D3D9556BC44D7CAE60034CE25EBD012582CDCAEEA91BDF60D5D01");
    assert.throws(() => assertSecureEvidenceIngestUrl(PROD_URL), /production evidence ingestion is blocked/);
    assert.throws(() => assertFullUniverseEvidenceIngestUrl(PROD_URL, STAGE2_OPT_IN), /opt-in is required/);
    assert.throws(() => assertStage2EvidenceIngestUrl(PROD_URL, {} as unknown as NodeJS.ProcessEnv), /opt-in is required/);
    assert.throws(
      () => assertStage2EvidenceIngestUrl(PROD_URL, {
        ...STAGE2_OPT_IN,
        [THREE_CIK_CANARY_OPT_IN_ENV]: THREE_CIK_CANARY_OPT_IN_VALUE,
      }),
      /three-CIK canary opt-in cannot authorize stage 2/,
    );
    assert.throws(
      () => assertStage2EvidenceIngestUrl(PROD_URL, {
        ...STAGE2_OPT_IN,
        [FULL_UNIVERSE_OPT_IN_ENV]: FULL_UNIVERSE_OPT_IN_VALUE,
      }),
      /full-universe opt-in cannot authorize stage 2/,
    );
    assert.throws(
      () => assertStage2EvidenceIngestUrl(PROD_URL, {
        ...STAGE2_OPT_IN,
        [STAGE1_RECOVERY_OPT_IN_ENV]: STAGE1_RECOVERY_OPT_IN_VALUE,
      }),
      /stage 1 recovery opt-in cannot authorize stage 2/,
    );
    assert.doesNotThrow(() => assertStage2EvidenceIngestUrl(PROD_URL, STAGE2_OPT_IN));
    assert.doesNotThrow(() => assertStage2EvidenceIngestUrl(POOLER_URL, STAGE2_OPT_IN));
    assert.match(SCRIPT, /--execute-stage2-derivation/);
    assert.match(SCRIPT, /cannot relaunch Stage 1 ingestion, recovery, or the legacy derive flag/);
    assert.doesNotMatch(SCRIPT, /insert_sec_companyfacts_evidence|fetchCompanyfacts|publishRankings/);
    assert.match(LAUNCHER, /NOT YET AUTHORIZED/);
    assert.match(LAUNCHER, /ASSETSCORE_EVIDENCE_INGEST_STAGE2_DERIVATION/);
    assert.doesNotMatch(LAUNCHER, /postgresql:\/\/sec_ticker_ingest[^:]+:[^$\s]+@/);
  });

  it("uses a justified timeout with client wait longer than the server timeout", () => {
    const config = stage2EvidenceIngestClientConfig(PROD_URL, STAGE2_OPT_IN);
    assert.equal(STAGE2_STATEMENT_TIMEOUT_MS, 30_000);
    assert.equal(STAGE2_QUERY_TIMEOUT_MS, 45_000);
    assert.equal(config.statement_timeout, 30_000);
    assert.equal(config.query_timeout, 45_000);
    assert.ok(STAGE2_QUERY_TIMEOUT_MS > STAGE2_STATEMENT_TIMEOUT_MS);
  });

  it("recognizes identical retries as unchanged and rejects conflicting retries", async () => {
    const inventory = loadStage2FrozenInventory();
    const manifestPath = tempManifest();
    const unchangedWriter = {
      async insertDerivedMetrics() { return "unchanged_identical"; },
      async insertSnapshot() { return "unchanged_identical"; },
    };
    const unchanged = await executeStage2({
      cacheDir: CACHE_DIR,
      writer: unchangedWriter,
      inventory,
      manifestPath,
      retrievedAt: STAGE2_FROZEN_RETRIEVED_AT,
    });
    assert.equal(unchanged.records.length, 515);
    assert.equal(unchanged.records.every((row) => row.outcome === "UNCHANGED"), true);
    assert.equal(unchanged.complete, true);
    assert.equal(stage2HasUnresolved(unchanged.records), false);

    const conflictWriter = {
      async insertDerivedMetrics() { throw new Error("conflicting derived metric version rejected"); },
      async insertSnapshot() { return "inserted"; },
    };
    const conflict = await executeStage2({
      cacheDir: CACHE_DIR,
      writer: conflictWriter,
      inventory,
      manifestPath: tempManifest(),
      retrievedAt: STAGE2_FROZEN_RETRIEVED_AT,
    });
    assert.equal(conflict.records.length, 1);
    assert.equal(conflict.records[0]?.outcome, "REJECTED");
    assert.equal(conflict.stopped, true);
  });

  it("preserves prior outcomes on partial failure and stops without retrying ambiguous timeouts", async () => {
    const inventory = loadStage2FrozenInventory();
    let writes = 0;
    const writer = {
      async insertDerivedMetrics() {
        writes += 1;
        if (writes === 1) return "inserted";
        throw new Error("ambiguous evidence write; hash reconciliation is required: Query read timeout");
      },
      async insertSnapshot() { return "inserted"; },
    };
    const manifestPath = tempManifest();
    const result = await executeStage2({
      cacheDir: CACHE_DIR,
      writer,
      inventory,
      manifestPath,
      retrievedAt: STAGE2_FROZEN_RETRIEVED_AT,
    });
    assert.equal(writes, 2);
    assert.equal(result.records.length, 2);
    assert.equal(result.records[0]?.outcome, "ACCEPTED");
    assert.equal(result.records[1]?.outcome, "AMBIGUOUS");
    assert.equal(result.stopped, true);
    assert.equal(result.complete, false);
    const persisted = readStage2Manifest(manifestPath);
    assert.equal(persisted.records.length, 2);
    assert.equal(persisted.records[0]?.ticker, inventory.tickers[0]?.ticker);
    assert.equal(stage2HasUnresolved(result.records), true);
    writeFileSync(manifestPath, "{");
    assert.throws(() => readStage2Manifest(manifestPath), /JSON|incomplete or corrupted/);
  });

  it("dry-runs from local cache only and keeps incomplete snapshots invalid", async () => {
    const inventory = loadStage2FrozenInventory();
    const dryRun = await dryRunStage2(CACHE_DIR, STAGE2_FROZEN_RETRIEVED_AT);
    assert.equal(dryRun.mode, "dry-run");
    assert.equal(dryRun.tickerCount, 515);
    assert.equal(dryRun.acceptedMetricWrites, inventory.acceptedMetricWrites);
    assert.equal(dryRun.eligibleSnapshots, inventory.eligibleSnapshots);
    assert.equal(dryRun.incompleteSnapshots, inventory.incompleteSnapshots);
    assert.equal(dryRun.records.length, 515);
    const incomplete = inventory.tickers.filter((row) => !row.snapshotValid);
    assert.equal(incomplete.length, inventory.incompleteSnapshots);
    assert.equal(incomplete.every((row) => row.requiredMetricsReconciled === false && row.missingRequiredMetrics.length > 0), true);
    assert.equal(incomplete.every((row) => row.snapshot.required_metrics_reconciled === false), true);
    assert.match(SCRIPT, /Default is a local cache-only dry-run/);
    const dryRunBranch = SCRIPT.split("if (!execute)")[1]?.split("if (process.env[STAGE2_OPT_IN_ENV]")[0] ?? "";
    assert.doesNotMatch(dryRunBranch, /createStage2DerivedWriterFromEnvironment/);
    assert.doesNotMatch(STAGE2_WRITER_SOURCE, /insert_sec_companyfacts_evidence/);
  });

  it("uses one restricted connection for Stage 2 writes", async () => {
    const events: string[] = [];
    const client: CanaryQueryClient = {
      async connect() { events.push("connect"); },
      async query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string) {
        events.push(sql.includes("current_user") ? "identity" : "write");
        if (sql.includes("current_user")) {
          return { rows: [{ current_user: "sec_ticker_ingest", session_user: "sec_ticker_ingest" } as unknown as T] };
        }
        return { rows: [{ status: "inserted" } as unknown as T] };
      },
      async end() { events.push("end"); },
    };
    const writer = createStage2DerivedWriterFromClient(client);
    const inventory = loadStage2FrozenInventory();
    const first = inventory.tickers[0]!;
    await writer.insertDerivedMetrics(first.acceptedMetrics);
    await writer.insertSnapshot(first.snapshot);
    await writer.close();
    assert.deepEqual(events, ["connect", "identity", "write", "identity", "write", "end"]);
  });
});
