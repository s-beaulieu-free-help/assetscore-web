import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  buildIssuerCikIndex,
  currentIssuerCikIndex,
  lookupMappedIssuerCik,
  resolveAuthoritativeIssuerCik,
  type IssuerCikIndex,
} from "./issuer-cik-map";
import { loadPublishedUniverse } from "./universe-membership";
import { diagnosticIdentity, normalizeAssetScoreTicker, normalizeCik } from "./security-identity";
import { reconcileCanonicalStoredEvidence } from "./canonical-stored-data";
import {
  clearCanonicalStoredDataCache,
  evaluateDatabaseScoringEligibility,
  scoreCanonicalStoredData,
} from "./canonical-stored-data";
import { activateEvidenceStoreAdapter } from "./canonical-evidence-select";
import { isDatabaseEvidenceStore } from "./canonical-evidence-database";
import { buildDerivedCanaryIssuerPayload } from "./canonical-derived-canary";
import { loadReconciledCompanyfactsFixture } from "./canonical-derivation";
import { resetEvidenceStoreAdapter } from "./canonical-evidence-store";
import { activateFilesystemEvidenceStoreForTests } from "./m5-test-evidence";
import { CANONICAL_IDENTITY_MAP_VERSION, CANONICAL_UNIVERSE_VERSION } from "./canonical-versions";

const RETRIEVED = "2026-12-26T00:00:00.000Z";
const MAP_PATH = path.join(process.cwd(), "src", "data", "issuer-cik-map.json");
const STORED_DATA_PATH = path.join(process.cwd(), "src", "lib", "canonical-stored-data.ts");
const MAP_MODULE_PATH = path.join(process.cwd(), "src", "lib", "issuer-cik-map.ts");

function bars() {
  return [
    { trading_date: "2025-12-01", high: 160, low: 120, close: 140 },
    { trading_date: "2026-06-20", high: 155, low: 125, close: 145 },
    { trading_date: "2026-12-18", high: 158, low: 130, close: 150 },
  ];
}

function syntheticIndex(members: Array<{ ticker: string; cik: string }>, extras: Partial<IssuerCikIndex> = {}): IssuerCikIndex {
  return {
    accepted: extras.accepted ?? true,
    reason: extras.reason ?? null,
    byTicker: extras.byTicker ?? new Map(members.map((row) => [normalizeAssetScoreTicker(row.ticker), normalizeCik(row.cik)!])),
    conflicts: extras.conflicts ?? [],
  };
}

describe("Production-safe issuer CIK mapping", { concurrency: false }, () => {
  afterEach(() => {
    resetEvidenceStoreAdapter();
    activateFilesystemEvidenceStoreForTests();
    clearCanonicalStoredDataCache();
  });

  it("loads a version-controlled 518-member map that covers the published universe", () => {
    const dataset = JSON.parse(readFileSync(MAP_PATH, "utf8")) as {
      version: string;
      universeVersion: string;
      members: Array<{ ticker: string; cik: string }>;
    };
    const index = currentIssuerCikIndex();
    const universe = loadPublishedUniverse();
    assert.equal(dataset.version, CANONICAL_IDENTITY_MAP_VERSION);
    assert.equal(dataset.universeVersion, CANONICAL_UNIVERSE_VERSION);
    assert.equal(index.accepted, true);
    assert.equal(index.byTicker.size, 518);
    assert.equal(universe.length, 518);
    assert.equal(dataset.members.length, 518);

    const expected = new Map(dataset.members.map((row) => [normalizeAssetScoreTicker(row.ticker), normalizeCik(row.cik)]));
    const seenTickers = new Set<string>();
    for (const member of universe) {
      const ticker = normalizeAssetScoreTicker(member.symbol);
      const cik = resolveAuthoritativeIssuerCik(ticker);
      assert.equal(Boolean(cik), true, `${ticker} is missing an authoritative CIK`);
      assert.equal(cik, normalizeCik(cik));
      assert.equal(cik, expected.get(ticker));
      assert.equal(lookupMappedIssuerCik(ticker), cik);
      assert.equal(seenTickers.has(ticker), false);
      seenTickers.add(ticker);
    }
    assert.equal(seenTickers.size, 518);
    assert.equal(expected.size, 518);
    assert.equal(new Set(dataset.members.map((row) => row.ticker)).size, 518);
    assert.equal(resolveAuthoritativeIssuerCik("XOM"), "0002115436");
    assert.equal(resolveAuthoritativeIssuerCik("CAT"), "0000018230");
    assert.equal(resolveAuthoritativeIssuerCik("ORCL"), "0001341439");
    assert.equal(resolveAuthoritativeIssuerCik("ACN"), "0001467373");
    assert.equal(resolveAuthoritativeIssuerCik("BRK.B"), "0001067983");
    assert.equal(resolveAuthoritativeIssuerCik("GOOGL"), resolveAuthoritativeIssuerCik("GOOG"));
  });

  it("does not depend on workstation paths or the diagnostic CSV", () => {
    const stored = readFileSync(STORED_DATA_PATH, "utf8");
    const mapper = readFileSync(MAP_MODULE_PATH, "utf8");
    assert.equal(stored.includes("coverage-diagnostic-518-internal.csv"), false);
    assert.equal(stored.includes("assetscore-m5-coverage-architecture-40"), false);
    assert.equal(mapper.includes("coverage-diagnostic-518-internal.csv"), false);
    assert.equal(mapper.includes("assetscore-m5-coverage-architecture-40"), false);
    assert.equal(mapper.includes("C:\\\\Users\\\\Admin"), false);
    assert.equal(stored.includes("issuer-cik-map"), true);
    assert.equal(mapper.includes("issuer-cik-map.json"), true);
  });

  it("fails closed for missing, malformed, ambiguous, conflicting, and mismatched identities", () => {
    assert.equal(resolveAuthoritativeIssuerCik(""), null);
    assert.equal(resolveAuthoritativeIssuerCik("NOT-A-UNIVERSE-TICKER"), null);
    assert.equal(resolveAuthoritativeIssuerCik("XOM", syntheticIndex([{ ticker: "XOM", cik: "0000034088" }])), null);

    const missing = buildIssuerCikIndex(null);
    assert.equal(missing.accepted, false);
    assert.equal(resolveAuthoritativeIssuerCik("CAT", missing), null);

    const malformed = buildIssuerCikIndex({
      version: CANONICAL_IDENTITY_MAP_VERSION,
      universeVersion: CANONICAL_UNIVERSE_VERSION,
      members: [{ ticker: "CAT", cik: "not-a-cik" }],
    });
    assert.equal(malformed.accepted, false);
    assert.match(malformed.reason ?? "", /malformed/);

    const stale = buildIssuerCikIndex({
      version: "stale",
      universeVersion: CANONICAL_UNIVERSE_VERSION,
      members: [{ ticker: "CAT", cik: "0000018230" }],
    });
    assert.equal(stale.accepted, false);

    const conflicting = buildIssuerCikIndex({
      version: CANONICAL_IDENTITY_MAP_VERSION,
      universeVersion: CANONICAL_UNIVERSE_VERSION,
      members: [
        { ticker: "CAT", cik: "0000018230" },
        { ticker: "CAT", cik: "0000320193" },
      ],
    });
    assert.equal(conflicting.accepted, false);
    assert.deepEqual(conflicting.conflicts, ["CAT"]);
    assert.equal(resolveAuthoritativeIssuerCik("CAT", conflicting), null);

    const diagnostic = diagnosticIdentity("XOM");
    assert.equal(diagnostic?.cik, "0002115436");
    const mismatched = reconcileCanonicalStoredEvidence({
      ticker: "XOM",
      issuerCik: "0000034088",
      companyfacts: { cik: "0000034088" },
      retrievedAt: RETRIEVED,
    });
    assert.equal(mismatched.identityValid, false);
    assert.match(mismatched.rejectionReason ?? "", /does not match the authoritative identity mapping/);
  });

  it("keeps ORCL eligible and CAT/ACN ineligible on the database scoring path", async () => {
    const payloads = (["ORCL", "CAT", "ACN"] as const).map((ticker) => {
      const payload = buildDerivedCanaryIssuerPayload(ticker, RETRIEVED);
      const loaded = loadReconciledCompanyfactsFixture(payload.issuerCik);
      assert.ok(loaded);
      return { payload, loaded };
    });
    const client = {
      async query<T>(sql: string, params: unknown[] = []) {
        const cik = String(params[0] ?? "");
        const ticker = String(params[1] ?? "");
        if (sql.includes("sec_companyfacts_raw")) {
          return payloads
            .filter((row) => row.payload.issuerCik === cik)
            .map((row) => ({
              issuer_cik: row.payload.issuerCik,
              source_url: `local://companyfacts/${row.payload.ticker}`,
              retrieved_at: RETRIEVED,
              source_identity: row.payload.issuerCik,
              content_hash: row.loaded.contentHash,
              raw_payload: row.loaded.rawPayload,
            })) as T[];
        }
        if (sql.includes("sec_canonical_snapshot_integrity")) {
          return payloads
            .filter((row) => row.payload.issuerCik === cik && row.payload.ticker === ticker)
            .map((row) => row.payload.snapshot) as T[];
        }
        if (sql.includes("sec_canonical_derived_metrics")) {
          return payloads
            .filter((row) => row.payload.issuerCik === cik && row.payload.ticker === ticker)
            .flatMap((row) => row.payload.acceptedMetrics) as T[];
        }
        return [] as T[];
      },
    };
    const store = activateEvidenceStoreAdapter({ kind: "database", databaseClient: client });
    assert.equal(isDatabaseEvidenceStore(store), true);
    if (isDatabaseEvidenceStore(store)) {
      for (const row of payloads) await store.preloadScoringEvidence(row.payload.issuerCik, row.payload.ticker);
    }

    const orclCik = resolveAuthoritativeIssuerCik("ORCL");
    const orcl = scoreCanonicalStoredData({ ticker: "ORCL", issuerCik: orclCik, price: 150, bars: bars(), coverageGates: false, retrievedAt: RETRIEVED });
    const orclEligibility = evaluateDatabaseScoringEligibility({
      ticker: "ORCL",
      issuerCik: orclCik,
      evidenceHash: orcl.bundle.evidenceHash,
      companyfacts: JSON.parse(loadReconciledCompanyfactsFixture("0001341439")!.rawPayload),
    });
    assert.equal(orcl.bundle.identityValid, true);
    assert.equal(orclEligibility.eligible, true);
    assert.equal(orcl.revenue != null, true);

    for (const ticker of ["CAT", "ACN"] as const) {
      const issuerCik = resolveAuthoritativeIssuerCik(ticker);
      const scored = scoreCanonicalStoredData({ ticker, issuerCik, price: 150, bars: bars(), coverageGates: false, retrievedAt: RETRIEVED });
      const eligibility = evaluateDatabaseScoringEligibility({
        ticker,
        issuerCik,
        evidenceHash: scored.bundle.evidenceHash,
        companyfacts: JSON.parse(loadReconciledCompanyfactsFixture(issuerCik!)!.rawPayload),
      });
      assert.equal(eligibility.eligible, false);
      assert.match(eligibility.reason ?? "", /required metrics were not reconciled|not scoring-eligible/);
      assert.equal(scored.revenue, null);
      assert.equal(scored.eps, null);
    }
  });
});
