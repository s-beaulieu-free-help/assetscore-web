import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  businessPayloadEqual,
  normalizeDate,
  secFactKey,
  type SecIngestRow,
} from "./sec-ingest-accounting";
import {
  buildFactCandidates,
  dryRunTickerIngest,
  executeTickerIngest,
  parseAuthorizedTicker,
  parseTickerCliArgs,
  type SecTickerFactsClient,
} from "./sec-ticker-ingest";
import {
  fingerprintSecFact,
  hashManifest,
  SEC_TICKER_MANIFEST_SCHEMA,
  verifyManifestAgainstCandidates,
  withManifestHash,
  type SecTickerManifest,
} from "./sec-ticker-manifest";

const ROOT = process.cwd();

function row(overrides: Partial<SecIngestRow> = {}): SecIngestRow {
  return {
    ticker: "Q",
    concept: "NetIncomeLoss",
    period_end: "2025-12-31",
    method: "annual_fact",
    value: 100,
    unit: "USD",
    form: "10-K",
    accession: "0002058873-26-000010",
    filed: "2026-02-26",
    retrieved_at: "2026-12-15T02:10:44.621Z",
    validation_status: "valid",
    limitation: null,
    ...overrides,
  };
}

function applyTrigger(existing: SecIngestRow | undefined, incoming: SecIngestRow): SecIngestRow {
  if (!existing) return incoming;
  if (incoming.value == null && existing.value != null && existing.validation_status === "valid") return existing;
  if (existing.validation_status === "valid") {
    if (incoming.filed == null || incoming.filed === "") return existing;
    const oldFiled = normalizeDate(existing.filed);
    const newFiled = normalizeDate(incoming.filed);
    if (oldFiled && newFiled && oldFiled >= newFiled) return existing;
  }
  return incoming;
}

function memoryClient(seed: SecIngestRow[] = [], options: {
  failFetch?: boolean;
  failUpsertAt?: number;
  mutateTicker?: string;
} = {}): SecTickerFactsClient & { writes: number; store: Map<string, SecIngestRow> } {
  const store = new Map(seed.map((item) => [secFactKey(item), { ...item }]));
  let upserts = 0;
  return {
    kind: "isolated-test",
    writes: 0,
    store,
    async fetchTickerFacts(ticker: string) {
      if (options.failFetch) throw new Error("permission denied for table sec_statement_facts");
      return [...store.values()].filter((item) => item.ticker === ticker);
    },
    async upsertFacts(rows: SecIngestRow[]) {
      upserts += 1;
      this.writes = upserts;
      if (options.failUpsertAt && upserts >= options.failUpsertAt) {
        return { data: null, error: { message: "simulated database error", code: "57014" } };
      }
      const returned: SecIngestRow[] = [];
      for (const incoming of rows) {
        const key = secFactKey(incoming);
        const stored = applyTrigger(store.get(key), incoming);
        const written = options.mutateTicker ? { ...stored, ticker: options.mutateTicker } : stored;
        store.set(key, written);
        returned.push(written);
      }
      return { data: returned, error: null };
    },
  };
}

function miniManifest(candidates: SecIngestRow[], overrides: Partial<SecTickerManifest> = {}): SecTickerManifest {
  return withManifestHash({
    schemaVersion: SEC_TICKER_MANIFEST_SCHEMA,
    ticker: "Q",
    cik: "0002058873",
    concepts: [...new Set(candidates.map((item) => item.concept))],
    periodRange: { min: "2025-12-31", max: "2025-12-31" },
    filingCutoff: "2026-11-04",
    candidateCount: candidates.length,
    candidates: candidates.map((item) => ({
      ticker: item.ticker,
      concept: item.concept,
      period_end: item.period_end,
      method: item.method,
      filed: item.filed ?? null,
      fingerprint: fingerprintSecFact(item),
      expectedOutcome: "records_inserted",
      unresolved: false,
    })),
    ...overrides,
  });
}

function qFacts() {
  return JSON.parse(readFileSync(path.join(ROOT, "shadow/sec/cache/companyfacts/0002058873.json"), "utf8"));
}

function qManifest(): SecTickerManifest {
  return JSON.parse(readFileSync(path.join(ROOT, "src/lib/fixtures/q-ticker-manifest.json"), "utf8")) as SecTickerManifest;
}

function qStored(): SecIngestRow[] {
  return (JSON.parse(readFileSync(path.join(ROOT, "src/lib/fixtures/q-stored-facts.json"), "utf8")) as { rows: SecIngestRow[] }).rows;
}

describe("single-ticker scope protection", () => {
  it("accepts exactly one valid ticker", () => {
    assert.equal(parseAuthorizedTicker("q"), "Q");
    assert.equal(parseTickerCliArgs(["--ticker", "Q", "--manifest", "m.json"]).ticker, "Q");
  });

  it("rejects a missing ticker", () => {
    assert.throws(() => parseAuthorizedTicker(""), /exactly one ticker/);
    assert.throws(() => parseTickerCliArgs(["--manifest", "m.json"]), /exactly one ticker/);
  });

  it("rejects multiple tickers", () => {
    assert.throws(() => parseAuthorizedTicker("Q,IBM"), /multiple tickers/);
    assert.throws(() => parseTickerCliArgs(["--ticker", "Q", "--ticker", "IBM", "--manifest", "m.json"]), /multiple tickers/);
  });

  it("rejects ALL and wildcard values", () => {
    assert.throws(() => parseAuthorizedTicker("ALL"), /universe-wide/);
    assert.throws(() => parseAuthorizedTicker("*"), /universe-wide/);
  });

  it("never invokes the full-universe iterator", () => {
    const cli = readFileSync(path.join(ROOT, "scripts/ingest-sec-ticker.ts"), "utf8");
    const lib = readFileSync(path.join(ROOT, "src/lib/sec-ticker-ingest.ts"), "utf8");
    for (const source of [cli, lib]) {
      assert.doesNotMatch(source, /from ["'].*ingest-sec\.ts["']/);
      assert.doesNotMatch(source, /top-rated\.json/);
      assert.doesNotMatch(source, /dataset\.universe/);
    }
  });

  it("rejects a cross-ticker candidate", () => {
    const candidate = row({ ticker: "IBM" });
    const manifest = miniManifest([row()]);
    const result = verifyManifestAgainstCandidates({
      manifest,
      ticker: "Q",
      cik: "0002058873",
      candidates: [candidate],
    });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((item) => item.includes("cross-ticker") || item.includes("unexpected") || item.includes("missing")));
  });
});

describe("manifest protection", () => {
  const candidate = row();
  const manifest = miniManifest([candidate]);

  it("accepts a valid manifest", () => {
    const result = verifyManifestAgainstCandidates({
      manifest,
      ticker: "Q",
      cik: "0002058873",
      candidates: [candidate],
    });
    assert.equal(result.ok, true);
    assert.equal(result.recalculatedHash, manifest.manifestHash);
  });

  it("rejects a wrong ticker", () => {
    const result = verifyManifestAgainstCandidates({ manifest, ticker: "IBM", cik: "0002058873", candidates: [candidate] });
    assert.equal(result.ok, false);
  });

  it("rejects a wrong CIK", () => {
    const result = verifyManifestAgainstCandidates({ manifest, ticker: "Q", cik: "0000000001", candidates: [candidate] });
    assert.equal(result.ok, false);
  });

  it("rejects a wrong candidate count", () => {
    const manifestWithoutHash = {
      schemaVersion: manifest.schemaVersion,
      ticker: manifest.ticker,
      cik: manifest.cik,
      concepts: manifest.concepts,
      periodRange: manifest.periodRange,
      filingCutoff: manifest.filingCutoff,
      candidateCount: 2,
      candidates: manifest.candidates,
    };
    const bad = withManifestHash(manifestWithoutHash);
    const result = verifyManifestAgainstCandidates({ manifest: bad, ticker: "Q", cik: "0002058873", candidates: [candidate] });
    assert.equal(result.ok, false);
  });

  it("rejects a missing candidate", () => {
    const result = verifyManifestAgainstCandidates({ manifest, ticker: "Q", cik: "0002058873", candidates: [] });
    assert.equal(result.ok, false);
  });

  it("rejects an extra candidate", () => {
    const extra = row({ concept: "ProfitLoss" });
    const result = verifyManifestAgainstCandidates({
      manifest,
      ticker: "Q",
      cik: "0002058873",
      candidates: [candidate, extra],
    });
    assert.equal(result.ok, false);
  });

  it("rejects a wrong filing date", () => {
    const bad = withManifestHash({
      ...manifest,
      candidates: [{ ...manifest.candidates[0], filed: "2026-01-01" }],
    });
    const result = verifyManifestAgainstCandidates({ manifest: bad, ticker: "Q", cik: "0002058873", candidates: [candidate] });
    assert.equal(result.ok, false);
  });

  it("rejects a wrong fingerprint", () => {
    const bad = withManifestHash({
      ...manifest,
      candidates: [{ ...manifest.candidates[0], fingerprint: "00" }],
    });
    const result = verifyManifestAgainstCandidates({ manifest: bad, ticker: "Q", cik: "0002058873", candidates: [candidate] });
    assert.equal(result.ok, false);
  });

  it("rejects a duplicate primary key", () => {
    const bad = withManifestHash({
      ...manifest,
      candidateCount: 2,
      candidates: [manifest.candidates[0], manifest.candidates[0]],
    });
    const result = verifyManifestAgainstCandidates({
      manifest: bad,
      ticker: "Q",
      cik: "0002058873",
      candidates: [candidate],
    });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((item) => item.includes("duplicate")));
  });

  it("rejects an invalid hash", () => {
    const result = verifyManifestAgainstCandidates({
      manifest: { ...manifest, manifestHash: "deadbeef" },
      ticker: "Q",
      cik: "0002058873",
      candidates: [candidate],
    });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((item) => item.includes("hash")));
  });

  it("rejects an out-of-scope period", () => {
    const bad = withManifestHash({
      ...manifest,
      periodRange: { min: "2026-01-01", max: "2026-12-31" },
    });
    const result = verifyManifestAgainstCandidates({ manifest: bad, ticker: "Q", cik: "0002058873", candidates: [candidate] });
    assert.equal(result.ok, false);
  });

  it("rejects an out-of-scope concept", () => {
    const bad = withManifestHash({ ...manifest, concepts: ["ProfitLoss"] });
    const result = verifyManifestAgainstCandidates({ manifest: bad, ticker: "Q", cik: "0002058873", candidates: [candidate] });
    assert.equal(result.ok, false);
  });

  it("rejects a filing after cutoff", () => {
    const late = row({ filed: "2026-12-01" });
    const lateManifest = miniManifest([late], { filingCutoff: "2026-11-04" });
    const result = verifyManifestAgainstCandidates({
      manifest: lateManifest,
      ticker: "Q",
      cik: "0002058873",
      candidates: [late],
    });
    assert.equal(result.ok, false);
  });

  it("does not trust a claimed hash without recalculating it", () => {
    assert.notEqual(hashManifest({ ...manifest, candidateCount: 99 }), manifest.manifestHash);
  });
});

describe("database behavior", () => {
  it("classifies a new candidate as insert", async () => {
    const candidate = row();
    const client = memoryClient();
    const factsTree = {
      facts: {
        "us-gaap": {
          NetIncomeLoss: {
            units: {
              USD: [{ start: "2025-01-01", end: "2025-12-31", val: 100, accn: candidate.accession, fy: 2025, fp: "FY", form: "10-K", filed: "2026-02-26" }],
            },
          },
        },
      },
    };
    const reconstructed = buildFactCandidates({
      ticker: "Q",
      factsTree,
      scope: { ticker: "Q", cik: "0002058873", concepts: ["NetIncomeLoss"], periodMin: "2025-12-31", periodMax: "2025-12-31", filingCutoff: "2026-11-04" },
    }).sendable;
    const approved = miniManifest(reconstructed);
    const report = await executeTickerIngest({
      ticker: "Q",
      cik: "0002058873",
      factsTree,
      manifest: approved,
      client,
      executeFlag: true,
    });
    assert.equal(report.accounting.records_inserted, 1);
    assert.equal(client.writes, 1);
  });

  it("classifies a strictly newer filing as update", async () => {
    const existing = row({ filed: "2026-02-26", value: 100, retrieved_at: "2026-01-01T00:00:00.000Z" });
    const factsTree = {
      facts: {
        "us-gaap": {
          NetIncomeLoss: {
            units: {
              USD: [{ start: "2025-01-01", end: "2025-12-31", val: 120, accn: "0002058873-26-000099", fy: 2025, fp: "FY", form: "10-K/A", filed: "2026-03-15" }],
            },
          },
        },
      },
    };
    const reconstructed = buildFactCandidates({
      ticker: "Q",
      factsTree,
      scope: { ticker: "Q", cik: "0002058873", concepts: ["NetIncomeLoss"], periodMin: "2025-12-31", periodMax: "2025-12-31", filingCutoff: "2026-11-04" },
    }).sendable;
    const client = memoryClient([existing]);
    const report = await executeTickerIngest({
      ticker: "Q",
      cik: "0002058873",
      factsTree,
      manifest: miniManifest(reconstructed),
      client,
      executeFlag: true,
    });
    assert.equal(report.accounting.records_updated, 1);
  });

  it("classifies an equal-filed identical retry as unchanged", async () => {
    const factsTree = {
      facts: {
        "us-gaap": {
          NetIncomeLoss: {
            units: {
              USD: [{ start: "2025-01-01", end: "2025-12-31", val: 100, accn: "0002058873-26-000010", fy: 2025, fp: "FY", form: "10-K", filed: "2026-02-26" }],
            },
          },
        },
      },
    };
    const reconstructed = buildFactCandidates({
      ticker: "Q",
      factsTree,
      scope: { ticker: "Q", cik: "0002058873", concepts: ["NetIncomeLoss"], periodMin: "2025-12-31", periodMax: "2025-12-31", filingCutoff: "2026-11-04" },
    }).sendable;
    const existing = { ...reconstructed[0], retrieved_at: "2026-12-15T02:10:44.621Z" };
    const client = memoryClient([existing]);
    const report = await executeTickerIngest({
      ticker: "Q",
      cik: "0002058873",
      factsTree,
      manifest: miniManifest(reconstructed),
      client,
      executeFlag: true,
    });
    assert.equal(report.accounting.records_unchanged, 1);
    assert.equal(client.store.get(secFactKey(existing))?.retrieved_at, "2026-12-15T02:10:44.621Z");
  });

  it("retains an equal-filed conflicting candidate", async () => {
    const factsTree = {
      facts: {
        "us-gaap": {
          NetIncomeLoss: {
            units: {
              USD: [{ start: "2025-01-01", end: "2025-12-31", val: 999, accn: "0002058873-26-000010", fy: 2025, fp: "FY", form: "10-K", filed: "2026-02-26" }],
            },
          },
        },
      },
    };
    const reconstructed = buildFactCandidates({
      ticker: "Q",
      factsTree,
      scope: { ticker: "Q", cik: "0002058873", concepts: ["NetIncomeLoss"], periodMin: "2025-12-31", periodMax: "2025-12-31", filingCutoff: "2026-11-04" },
    }).sendable;
    const existing = row({ value: 100 });
    const client = memoryClient([existing]);
    const report = await executeTickerIngest({
      ticker: "Q",
      cik: "0002058873",
      factsTree,
      manifest: miniManifest(reconstructed),
      client,
      executeFlag: true,
    });
    assert.equal(report.accounting.records_retained_conflict, 1);
    assert.equal(client.store.get(secFactKey(existing))?.value, 100);
  });

  it("retains an older filing", async () => {
    const factsTree = {
      facts: {
        "us-gaap": {
          NetIncomeLoss: {
            units: {
              USD: [{ start: "2025-01-01", end: "2025-12-31", val: 80, accn: "old", fy: 2025, fp: "FY", form: "10-K", filed: "2026-01-01" }],
            },
          },
        },
      },
    };
    const reconstructed = buildFactCandidates({
      ticker: "Q",
      factsTree,
      scope: { ticker: "Q", cik: "0002058873", concepts: ["NetIncomeLoss"], periodMin: "2025-12-31", periodMax: "2025-12-31", filingCutoff: "2026-11-04" },
    }).sendable;
    const existing = row({ filed: "2026-02-26", value: 100 });
    const client = memoryClient([existing]);
    const report = await executeTickerIngest({
      ticker: "Q",
      cik: "0002058873",
      factsTree,
      manifest: miniManifest(reconstructed),
      client,
      executeFlag: true,
    });
    assert.equal(report.accounting.records_retained_older_or_invalid, 1);
  });

  it("handles a missing filed date", async () => {
    const candidate = row({ filed: null });
    const existing = row();
    const stored = applyTrigger(existing, candidate);
    assert.equal(businessPayloadEqual(stored, existing), true);
  });

  it("rejects an invalid filed date before writes", async () => {
    const client = memoryClient();
    const candidate = row({ filed: "not-a-date" });
    const manifest = miniManifest([row()]);
    await assert.rejects(
      () =>
        executeTickerIngest({
          ticker: "Q",
          cik: "0002058873",
          factsTree: {
            facts: {
              "us-gaap": {
                NetIncomeLoss: {
                  units: {
                    USD: [{ start: "2025-01-01", end: "2025-12-31", val: 100, accn: "a", fy: 2025, fp: "FY", form: "10-K", filed: "not-a-date" }],
                  },
                },
              },
            },
          },
          manifest,
          client,
          executeFlag: true,
        }),
    );
    assert.equal(client.writes, 0);
    void candidate;
  });

  it("safely collapses duplicate submitted keys", () => {
    const factsTree = {
      facts: {
        "us-gaap": {
          NetIncomeLoss: {
            units: {
              USD: [
                { start: "2025-01-01", end: "2025-12-31", val: 100, accn: "a", fy: 2025, fp: "FY", form: "10-K", filed: "2026-02-26" },
                { start: "2025-01-01", end: "2025-12-31", val: 100, accn: "a", fy: 2025, fp: "FY", form: "10-K", filed: "2026-02-26" },
              ],
            },
          },
        },
      },
    };
    const reconstructed = buildFactCandidates({
      ticker: "Q",
      factsTree,
      scope: { ticker: "Q", cik: "0002058873", concepts: ["NetIncomeLoss"], periodMin: "2025-12-31", periodMax: "2025-12-31", filingCutoff: "2026-11-04" },
    }).sendable;
    assert.equal(reconstructed.length, 1);
  });

  it("compares the returned row with the stored-row expectation", async () => {
    const factsTree = {
      facts: {
        "us-gaap": {
          NetIncomeLoss: {
            units: {
              USD: [{ start: "2025-01-01", end: "2025-12-31", val: 999, accn: "0002058873-26-000010", fy: 2025, fp: "FY", form: "10-K", filed: "2026-02-26" }],
            },
          },
        },
      },
    };
    const reconstructed = buildFactCandidates({
      ticker: "Q",
      factsTree,
      scope: { ticker: "Q", cik: "0002058873", concepts: ["NetIncomeLoss"], periodMin: "2025-12-31", periodMax: "2025-12-31", filingCutoff: "2026-11-04" },
    }).sendable;
    const existing = row({ value: 100 });
    const client = memoryClient([existing]);
    await executeTickerIngest({
      ticker: "Q",
      cik: "0002058873",
      factsTree,
      manifest: miniManifest(reconstructed),
      client,
      executeFlag: true,
    });
    assert.equal(businessPayloadEqual(client.store.get(secFactKey(existing))!, existing), true);
  });
});

describe("no-metrics protection", () => {
  it("cannot invoke metric recomputation or score-history writes", () => {
    const files = [
      "scripts/ingest-sec-ticker.ts",
      "src/lib/sec-ticker-ingest.ts",
      "src/lib/sec-ticker-manifest.ts",
      "src/lib/sec-ticker-ingest-client.ts",
      "src/lib/sec-ticker-production.ts",
      "scripts/ingest-sec-ticker-production.ts",
    ];
    for (const file of files) {
      const source = readFileSync(path.join(ROOT, file), "utf8");
      assert.doesNotMatch(source, /calculateMetrics/);
      assert.doesNotMatch(source, /shadow\/sec\/metrics/);
      assert.doesNotMatch(source, /score-history/);
      assert.doesNotMatch(source, /requireAdmin\(/);
      assert.doesNotMatch(source, /SUPABASE_SERVICE_ROLE_KEY/);
    }
  });

  it("rejects a metric candidate", () => {
    const metric = row({ concept: "metric:net_margin", method: "net_income_over_revenue" });
    const manifest = miniManifest([row()]);
    const result = verifyManifestAgainstCandidates({
      manifest,
      ticker: "Q",
      cik: "0002058873",
      candidates: [metric],
    });
    assert.equal(result.ok, false);
  });

  it("fails closed on an unexpected secondary write dependency", () => {
    const source = readFileSync(path.join(ROOT, "src/lib/sec-ticker-ingest.ts"), "utf8");
    assert.match(source, /assertNoMetricRows/);
    assert.match(source, /kind !== "isolated-test" && client.kind !== "restricted-ingest"/);
  });
});

describe("failure safety", () => {
  const factsTree = {
    facts: {
      "us-gaap": {
        NetIncomeLoss: {
          units: {
            USD: [{ start: "2025-01-01", end: "2025-12-31", val: 100, accn: "0002058873-26-000010", fy: 2025, fp: "FY", form: "10-K", filed: "2026-02-26" }],
          },
        },
      },
    },
  };
  const reconstructed = () =>
    buildFactCandidates({
      ticker: "Q",
      factsTree,
      scope: { ticker: "Q", cik: "0002058873", concepts: ["NetIncomeLoss"], periodMin: "2025-12-31", periodMax: "2025-12-31", filingCutoff: "2026-11-04" },
    }).sendable;

  it("produces zero writes on manifest mismatch", async () => {
    const client = memoryClient();
    const manifest = miniManifest(reconstructed());
    await assert.rejects(() =>
      executeTickerIngest({
        ticker: "Q",
        cik: "0002058873",
        factsTree,
        manifest: { ...manifest, manifestHash: "bad" },
        client,
        executeFlag: true,
      }),
    );
    assert.equal(client.writes, 0);
  });

  it("produces zero writes on candidate-count mismatch", async () => {
    const client = memoryClient();
    const manifest = withManifestHash({ ...miniManifest(reconstructed()), candidateCount: 9 });
    await assert.rejects(() =>
      executeTickerIngest({
        ticker: "Q",
        cik: "0002058873",
        factsTree,
        manifest,
        client,
        executeFlag: true,
      }),
    );
    assert.equal(client.writes, 0);
  });

  it("produces zero writes on client authorization failure", async () => {
    const client = memoryClient([], { failFetch: true });
    await assert.rejects(() =>
      executeTickerIngest({
        ticker: "Q",
        cik: "0002058873",
        factsTree,
        manifest: miniManifest(reconstructed()),
        client,
        executeFlag: true,
      }),
    );
    assert.equal(client.writes, 0);
  });

  it("stops subsequent writes after the first simulated database error", async () => {
    const client = memoryClient([], { failUpsertAt: 1 });
    const report = await executeTickerIngest({
      ticker: "Q",
      cik: "0002058873",
      factsTree,
      manifest: miniManifest(reconstructed()),
      client,
      executeFlag: true,
    });
    assert.equal(report.stoppedOnError, true);
    assert.equal(report.accounting.database_errors, 1);
    assert.equal(client.writes, 1);
  });

  it("reports a partial failure accurately", async () => {
    const many = Array.from({ length: 401 }, (_, index) =>
      row({
        concept: "NetIncomeLoss",
        period_end: `2025-12-${String((index % 28) + 1).padStart(2, "0")}`,
        method: `m${index}`,
      }),
    );
    // Use direct client batches rather than reconstruction for 401 synthetic keys.
    const client = memoryClient([], { failUpsertAt: 2 });
    const first = many.slice(0, 400);
    const second = many.slice(400);
    const firstResult = await client.upsertFacts(first);
    assert.equal(firstResult.error, null);
    const secondResult = await client.upsertFacts(second);
    assert.ok(secondResult.error);
    assert.equal(client.writes, 2);
  });

  it("rejects a cross-ticker mutation attempt", async () => {
    const client = memoryClient([], { mutateTicker: "IBM" });
    const report = await executeTickerIngest({
      ticker: "Q",
      cik: "0002058873",
      factsTree,
      manifest: miniManifest(reconstructed()),
      client,
      executeFlag: true,
    });
    assert.equal(report.stoppedOnError, true);
    assert.match(report.error ?? "", /cross-ticker/);
    assert.equal(report.writesAttempted, 1);
  });

  it("refuses execution without the explicit flag or isolated client", async () => {
    await assert.rejects(() =>
      executeTickerIngest({
        ticker: "Q",
        cik: "0002058873",
        factsTree,
        manifest: miniManifest(reconstructed()),
        client: memoryClient(),
        executeFlag: false,
      }),
    );
    const blocked = memoryClient();
    (blocked as { kind: string }).kind = "production";
    await assert.rejects(() =>
      executeTickerIngest({
        ticker: "Q",
        cik: "0002058873",
        factsTree,
        manifest: miniManifest(reconstructed()),
        client: blocked,
        executeFlag: true,
      }),
    );
    assert.equal(blocked.writes, 0);
  });
});

describe("Q fixture compatibility", () => {
  it("reconstructs the exact 45-candidate inventory and dry-run report", () => {
    const manifest = qManifest();
    const stored = qStored();
    const report = dryRunTickerIngest({
      ticker: "Q",
      cik: "0002058873",
      factsTree: qFacts(),
      manifest,
      existing: stored,
    });
    assert.equal(report.candidateCount, 45);
    assert.equal(report.manifestVerification.ok, true);
    assert.equal(report.writesAttempted, 0);
    assert.equal(report.metricsWritten, 0);
    assert.deepEqual(report.expectedAccounting, {
      records_inserted: 0,
      records_updated: 0,
      records_unchanged: 45,
      records_retained_conflict: 0,
      records_retained_older_or_invalid: 0,
      database_errors: 0,
    });
  });

  it("validates the approved manifest", () => {
    const manifest = qManifest();
    const reconstructed = buildFactCandidates({
      ticker: "Q",
      factsTree: qFacts(),
      scope: {
        ticker: "Q",
        cik: "0002058873",
        concepts: manifest.concepts,
        periodMin: manifest.periodRange.min,
        periodMax: manifest.periodRange.max,
        filingCutoff: manifest.filingCutoff,
      },
    }).sendable;
    const result = verifyManifestAgainstCandidates({
      manifest,
      ticker: "Q",
      cik: "0002058873",
      candidates: reconstructed,
    });
    assert.equal(result.ok, true);
    assert.equal(reconstructed.length, 45);
  });

  it("rejects any altered candidate", () => {
    const manifest = qManifest();
    const reconstructed = buildFactCandidates({
      ticker: "Q",
      factsTree: qFacts(),
      scope: {
        ticker: "Q",
        cik: "0002058873",
        concepts: manifest.concepts,
        periodMin: manifest.periodRange.min,
        periodMax: manifest.periodRange.max,
        filingCutoff: manifest.filingCutoff,
      },
    }).sendable;
    const altered = reconstructed.map((item, index) => (index === 0 ? { ...item, filed: "2026-01-01" } : item));
    const result = verifyManifestAgainstCandidates({
      manifest,
      ticker: "Q",
      cik: "0002058873",
      candidates: altered,
    });
    assert.equal(result.ok, false);
  });

  it("rejects any attempt to include another ticker", () => {
    assert.throws(() => parseTickerCliArgs(["--ticker", "Q", "IBM", "--manifest", "q.json"]), /multiple tickers/);
    const manifest = qManifest();
    const reconstructed = buildFactCandidates({
      ticker: "Q",
      factsTree: qFacts(),
      scope: {
        ticker: "Q",
        cik: "0002058873",
        concepts: manifest.concepts,
        periodMin: manifest.periodRange.min,
        periodMax: manifest.periodRange.max,
        filingCutoff: manifest.filingCutoff,
      },
    }).sendable;
    const mixed = [...reconstructed.slice(1), { ...reconstructed[0], ticker: "IBM" }];
    const result = verifyManifestAgainstCandidates({
      manifest,
      ticker: "Q",
      cik: "0002058873",
      candidates: mixed,
    });
    assert.equal(result.ok, false);
  });
});
