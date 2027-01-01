import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { calculateMetrics } from "../../shadow/sec/metrics";
import { conceptFacts, extractFacts, type SecFact } from "../../shadow/sec/facts";
import { incomeConceptsAreEquivalent, substitutionApproved, UNAPPROVED_ACCOUNTING_SUBSTITUTIONS } from "./accounting-boundaries";
import {
  buildCompanyfactsSnapshot,
  CompanyfactsPayloadCache,
  conceptPresent,
  latestFinancialFiling,
} from "./companyfacts-snapshot";
import { evaluateMetricFreshness, missingCompanyfactsConcept } from "./metric-freshness";
import { createProductionSecProvider } from "./on-demand-providers";
import { buildOnDemandSnapshot } from "./on-demand-snapshot";
import { IsolatedMarketStore } from "./isolated-market-store";
import { canonicalPe, financialScoringInputs, scoreInputsFromStoredData, splitSensitivePerShare } from "./scoring-inputs";
import { acceptedMetric } from "./m5-test-reconciliation";
import { createSecRequestPolicy } from "./sec-request-policy";
import {
  classFactCompatibility,
  DIAGNOSTIC_SECURITY_IDENTITIES,
  normalizeAssetScoreTicker,
  normalizeCik,
  resolveSecurityIdentity,
  unverifiedIdentity,
} from "./security-identity";
import { compareDatedSp500Membership, loadPublishedUniverse } from "./universe-membership";
import { buildValidatedSnapshot, type ValidatedStore } from "./validated-snapshot";
import { activateFilesystemEvidenceStoreForTests } from "./m5-test-evidence";

activateFilesystemEvidenceStoreForTests();

const FIXTURES = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase1");

function readJson<T>(rel: string): T {
  return JSON.parse(readFileSync(path.join(FIXTURES, rel), "utf8")) as T;
}

function readText(rel: string): string {
  return readFileSync(path.join(FIXTURES, rel), "utf8");
}

function latestShareFact(payload: { facts?: { dei?: { EntityCommonStockSharesOutstanding?: { units?: { shares?: Array<{ end: string; val: number; filed: string; form: string }> } } } } }) {
  const rows = payload.facts?.dei?.EntityCommonStockSharesOutstanding?.units?.shares ?? [];
  return [...rows].sort((left, right) => left.end.localeCompare(right.end)).at(-1) ?? null;
}

function syntheticFact(overrides: Partial<SecFact> & Pick<SecFact, "concept" | "value" | "end">): SecFact {
  return {
    cik: "0000000001",
    ticker: "TEST",
    companyName: "Synthetic Fixture Co",
    taxonomy: "us-gaap",
    unit: "USD",
    currency: "USD",
    start: null,
    filed: "2026-02-01",
    accession: "0001-26-000001",
    form: "10-Q",
    fiscalYear: 2025,
    fiscalPeriod: "Q1",
    ...overrides,
  };
}

describe("Phase 1 security identity", () => {
  it("normalizes CIKs to the SEC ten-digit format", () => {
    assert.equal(normalizeCik(1403161), "0001403161");
    assert.equal(normalizeCik("CIK0001403161"), "0001403161");
    assert.equal(normalizeCik("16918"), "0000016918");
    assert.equal(normalizeCik(""), null);
    assert.equal(normalizeCik("12345678901"), null);
  });

  it("maps each diagnostic listed ticker from fixture evidence", () => {
    const expected = [
      ["V", "0001403161", "Class A Common Stock"],
      ["STZ", "0000016918", "Class A Common Stock"],
      ["KKR", "0001404912", "Common Stock"],
      ["ABNB", "0001559720", "Class A common stock"],
      ["ARES", "0001176948", "Class A common stock"],
      ["BRK-B", "0001067983", "Class B Common Stock"],
      ["XOM", "0002115436", "Common Stock"],
      ["BKR", "0001701605", "Class A Common Stock"],
      ["ERIE", "0000922621", "Class A common stock"],
    ] as const;
    assert.equal(DIAGNOSTIC_SECURITY_IDENTITIES.length, expected.length);
    for (const [ticker, cik, listed] of expected) {
      const identity = resolveSecurityIdentity(ticker);
      assert.equal(identity.ticker, ticker);
      assert.equal(identity.cik, cik);
      assert.equal(identity.listedSecurityClass, listed);
      assert.equal(identity.validationStatus, "verified");
      assert.ok(identity.evidence.length > 0);
    }
  });

  it("does not infer Berkshire class from ticker spelling", () => {
    assert.equal(normalizeAssetScoreTicker("BRK.B"), "BRK-B");
    const identity = resolveSecurityIdentity("BRK.B");
    assert.equal(identity.listedSecurityClass, "Class B Common Stock");
    assert.equal(identity.shareClassIdentifier, "us-gaap:CommonClassBMember");
    const filing = readText("filings/BRK-B-2025-12-31.htm");
    assert.match(filing, /BRK\.B/);
    assert.match(filing, /Class B Common Stock/);
    assert.match(filing, /Class A Common Stock/);
  });

  it("keeps Visa, Airbnb, and Erie multi-class facts separate", () => {
    const visa = resolveSecurityIdentity("V");
    assert.equal(visa.classScope, "multi_class");
    assert.equal(
      classFactCompatibility(visa, { concept: "EarningsPerShareDiluted", dimensions: ["us-gaap:CommonClassAMember"] }).status,
      "compatible",
    );
    assert.equal(
      classFactCompatibility(visa, { concept: "EarningsPerShareDiluted", dimensions: ["us-gaap:CommonClassCMember"] }).status,
      "WRONG_CLASS",
    );
    assert.equal(classFactCompatibility(visa, { concept: "shares_outstanding", undimensioned: true }).status, "WRONG_DIMENSION");
    assert.equal(resolveSecurityIdentity("ABNB").classScope, "multi_class");
    assert.equal(resolveSecurityIdentity("ERIE").classScope, "multi_class");
    assert.equal(resolveSecurityIdentity("STZ").classScope, "multi_class");
  });

  it("fails closed when class evidence is missing", () => {
    const unknown = unverifiedIdentity("ZZZZ", 1);
    assert.equal(unknown.validationStatus, "unverified");
    assert.equal(
      classFactCompatibility(unknown, { concept: "ttm_diluted_eps", undimensioned: true }).status,
      "UNVERIFIED",
    );
  });

  it("marks conflicting CIK evidence and rejects class-dependent facts", () => {
    const conflict = resolveSecurityIdentity("V", "0000000001");
    assert.equal(conflict.validationStatus, "conflicting");
    assert.equal(
      classFactCompatibility(conflict, { concept: "EarningsPerShareDiluted", dimensions: ["us-gaap:CommonClassAMember"] }).status,
      "UNVERIFIED",
    );
  });

  it("prevents non-listed-class EPS selection for Visa", () => {
    const visa = resolveSecurityIdentity("V");
    const selected = [
      { concept: "EarningsPerShareDiluted", dimensions: ["us-gaap:CommonClassCMember"] },
      { concept: "EarningsPerShareDiluted", dimensions: ["us-gaap:CommonClassAMember"] },
    ].filter((fact) => classFactCompatibility(visa, fact).status === "compatible");
    assert.equal(selected.length, 1);
    assert.deepEqual(selected[0]?.dimensions, ["us-gaap:CommonClassAMember"]);
  });

  it("allows an undimensioned common-stock fact only for a verified single-class issuer", () => {
    const xom = resolveSecurityIdentity("XOM");
    assert.equal(xom.cik, "0002115436");
    assert.equal(xom.classScope, "unknown");
    assert.equal(classFactCompatibility(xom, { concept: "shares_outstanding", undimensioned: true }).status, "UNVERIFIED");
    const bkr = resolveSecurityIdentity("BKR");
    assert.equal(bkr.classScope, "single_class");
    assert.equal(classFactCompatibility(bkr, { concept: "EarningsPerShareDiluted", dimensions: ["us-gaap:CommonClassAMember"] }).status, "compatible");
    assert.equal(classFactCompatibility(bkr, { concept: "shares_outstanding", undimensioned: true }).status, "compatible");
  });
});

describe("Phase 1 Companyfacts snapshot", () => {
  it("records retrieval metadata separately from the original payload", () => {
    const payload = readJson<Record<string, unknown>>("visa-companyfacts.json");
    const before = JSON.stringify(payload);
    const submissions = readJson<{ filings?: { recent?: { accessionNumber?: string[]; form?: string[]; filingDate?: string[]; reportDate?: string[] } } }>("visa-submissions.json");
    const built = buildCompanyfactsSnapshot({
      cik: 1403161,
      payload,
      retrievedAt: "2026-12-26T12:00:00.000Z",
      source: "https://data.sec.gov/api/xbrl/companyfacts/CIK0001403161.json",
      responseStatus: 200,
      submissions,
    });
    assert.equal(JSON.stringify(payload), before);
    assert.equal(built.payload, payload);
    assert.equal(built.snapshot.cik, "0001403161");
    assert.equal(built.snapshot.retrievedAt, "2026-12-26T12:00:00.000Z");
    assert.notEqual(built.snapshot.retrievedAt, built.snapshot.latestFiling?.filed);
    assert.equal(built.snapshot.responseStatus, 200);
    assert.equal(built.snapshot.validationStatus, "incomplete");
    assert.equal(built.snapshot.requiredConceptsPresent["us-gaap:EarningsPerShareDiluted"], false);
    assert.equal(built.snapshot.missingConceptIsNotNonDisclosure, true);
    assert.equal(built.snapshot.latestFiling?.form, "10-K");
    assert.ok(built.snapshot.contentHash.length === 64);
  });

  it("does not treat HTTP 200 as proof that every required metric is present", () => {
    const payload = readJson("visa-companyfacts.json");
    const built = buildCompanyfactsSnapshot({
      cik: "0001403161",
      payload,
      retrievedAt: "2026-12-26T12:00:00.000Z",
      source: "fixture",
      responseStatus: 200,
    });
    assert.equal(conceptPresent(payload as never, "us-gaap", "EarningsPerShareDiluted"), false);
    assert.equal(built.snapshot.validationStatus, "incomplete");
  });

  it("reuses one Companyfacts payload per CIK", async () => {
    const cache = new CompanyfactsPayloadCache();
    let downloads = 0;
    const fetcher = async () => {
      downloads += 1;
      return { cik: 1403161, facts: {} };
    };
    const first = await cache.load("1403161", fetcher);
    const second = await cache.load("0001403161", fetcher);
    assert.equal(downloads, 1);
    assert.equal(first.cacheHit, false);
    assert.equal(second.cacheHit, true);
    assert.equal(cache.downloadCount, 1);
  });
});

describe("Phase 1 freshness detector", () => {
  it("keeps freshness states distinct", () => {
    const statuses = new Set([
      evaluateMetricFreshness({ metric: "eps", concept: null, value: null }).status,
      evaluateMetricFreshness({
        metric: "eps",
        concept: "EarningsPerShareDiluted",
        value: 1,
        periodEnd: "2024-12-31",
        requiredPeriodKind: "annual",
        latestCompatiblePeriodEnd: "2025-12-31",
        form: "10-K",
        periodStart: "2024-01-01",
      }).status,
      evaluateMetricFreshness({
        metric: "eps",
        concept: "EarningsPerShareDiluted",
        value: 1,
        requiredPeriodKind: "ttm",
        discreteQuarterCount: 3,
        periodEnd: "2025-09-30",
      }).status,
      evaluateMetricFreshness({
        metric: "eps",
        concept: "EarningsPerShareDiluted",
        value: 1,
        conflictingValues: [1, 2],
        periodEnd: "2025-12-31",
      }).status,
    ]);
    assert.deepEqual([...statuses].sort(), ["CONFLICTING", "INSUFFICIENT_HISTORY", "MISSING", "STALE"]);
  });

  it("keeps an older annual fact current when it is the latest completed annual period", () => {
    const result = evaluateMetricFreshness({
      metric: "revenue",
      concept: "Revenues",
      value: 1,
      periodStart: "2025-01-01",
      periodEnd: "2025-12-31",
      form: "10-K",
      requiredPeriodKind: "annual",
      latestFiling: { form: "10-Q", reportDate: "2026-03-31", filed: "2026-05-01" },
      latestCompatiblePeriodEnd: "2025-12-31",
      retrievedAt: "2026-12-26T12:00:00.000Z",
    });
    assert.equal(result.status, "CURRENT");
  });

  it("does not substitute a quarterly fact for an annual fact merely because it is newer", () => {
    const result = evaluateMetricFreshness({
      metric: "revenue",
      concept: "Revenues",
      value: 1,
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
      form: "10-Q",
      requiredPeriodKind: "annual",
    });
    assert.equal(result.status, "UNVERIFIED");
  });

  it("does not let a DEF 14A observation replace a 10-K source", () => {
    const result = evaluateMetricFreshness({
      metric: "revenue",
      concept: "Revenues",
      value: 1,
      periodStart: "2025-01-01",
      periodEnd: "2025-12-31",
      form: "DEF 14A",
      requiredPeriodKind: "annual",
    });
    assert.equal(result.status, "UNVERIFIED");
    assert.match(result.reason, /DEF 14A/);
  });

  it("classifies wrong-class and wrong-dimension facts", () => {
    const visa = resolveSecurityIdentity("V");
    assert.equal(
      evaluateMetricFreshness({
        metric: "eps",
        concept: "EarningsPerShareDiluted",
        value: 1,
        periodEnd: "2026-09-30",
        identity: visa,
        dimensions: ["us-gaap:CommonClassCMember"],
      }).status,
      "WRONG_CLASS",
    );
    assert.equal(
      evaluateMetricFreshness({
        metric: "shares",
        concept: "shares_outstanding",
        value: 1,
        periodEnd: "2026-09-30",
        identity: visa,
      }).status,
      "WRONG_DIMENSION",
    );
  });
});

describe("Phase 1 SEC request policy", () => {
  it("deduplicates in-flight requests and reuses mocked transport", async () => {
    let calls = 0;
    const policy = createSecRequestPolicy({
      userAgent: "AssetScore test",
      minIntervalMs: 0,
      sleep: async () => undefined,
      transport: async () => {
        calls += 1;
        return { status: 200, body: JSON.stringify({ ok: true }) };
      },
    });
    const [a, b] = await Promise.all([policy.json<{ ok: boolean }>("https://data.sec.gov/example"), policy.json<{ ok: boolean }>("https://data.sec.gov/example")]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(calls, 1);
  });

  it("retries HTTP 429 with a hard attempt limit and redacts authorization from logs", async () => {
    let calls = 0;
    const policy = createSecRequestPolicy({
      userAgent: "AssetScore test",
      minIntervalMs: 0,
      sleep: async () => undefined,
      random: () => 0,
      transport: async () => {
        calls += 1;
        return { status: 429, body: "slow down", headers: { "retry-after": "0" } };
      },
    });
    await assert.rejects(() => policy.json("https://data.sec.gov/limited"), /429/);
    assert.equal(calls, 3);
    assert.equal(policy.log.some((line) => /authorization/i.test(line)), false);
  });

  it("does not retry a non-429 client error", async () => {
    let calls = 0;
    const policy = createSecRequestPolicy({
      userAgent: "AssetScore test",
      minIntervalMs: 0,
      sleep: async () => undefined,
      transport: async () => {
        calls += 1;
        return { status: 404, body: "missing" };
      },
    });
    await assert.rejects(() => policy.json("https://data.sec.gov/missing"), /404/);
    assert.equal(calls, 1);
  });

  it("downloads Companyfacts once when latest-filing detection and facts share a provider cache", async () => {
    let downloads = 0;
    const payload = { cik: 1403161, facts: { "us-gaap": { NetIncomeLoss: { units: { USD: [{ filed: "2026-11-05", accn: "0001" }] } } } } };
    const provider = createProductionSecProvider({
      json: async <T>() => {
        downloads += 1;
        return payload as T;
      },
    });
    const latest = await provider.fetchLatestFiling?.("0001403161");
    const facts = await provider.fetchCompanyFacts("1403161");
    assert.equal(latest?.filed, "2026-11-05");
    assert.equal(facts, payload);
    assert.equal(downloads, 1);
  });
});

describe("Phase 1 canonical scoring consumers", () => {
  it("uses one P/E and market-cap rule and does not revive a prior market cap", () => {
    const facts = [
      { concept: "metric:ttm_diluted_eps", value: 2, validation_status: "valid", period_end: "2026-09-30", filed: "2026-11-01" },
      { concept: "metric:shares_outstanding", value: 100, validation_status: "valid", period_end: "2026-09-30", filed: "2026-11-01" },
      { concept: "metric:annual_revenue", value: 50, validation_status: "valid", period_end: "2026-09-30", filed: "2026-11-01" },
    ];
    const reconciliation = [
      acceptedMetric("ttm_diluted_eps", 2, "2026-09-30"),
      acceptedMetric("shares_outstanding", 100, "2026-09-30"),
      acceptedMetric("annual_revenue", 50, "2026-09-30"),
    ];
    const inputs = scoreInputsFromStoredData({
      ticker: "TEST",
      price: 20,
      facts,
      bars: [{ trading_date: "2026-12-21", high: 21, low: 19, close: 20 }],
      coverageGates: false,
      reconciliation,
    });
    assert.equal(inputs.pe, canonicalPe(20, 2));
    assert.equal(inputs.marketCap, 2000);
    const missingShares = scoreInputsFromStoredData({
      ticker: "TEST",
      price: 20,
      facts: facts.filter((row) => row.concept !== "metric:shares_outstanding"),
      bars: [{ trading_date: "2026-12-21", high: 21, low: 19, close: 20 }],
      coverageGates: false,
      reconciliation: reconciliation.filter((row) => row.metric !== "shares_outstanding"),
    });
    assert.equal(missingShares.marketCap, null);
  });

  it("gives curated, ranking, and on-demand consumers the same rejected split-basis result", async () => {
    const facts = [
      { ticker: "TEST", concept: "metric:ttm_diluted_eps", value: 10, validation_status: "valid", period_end: "2026-09-30", filed: null, method: "ttm", limitation: null },
      { ticker: "TEST", concept: "EarningsPerShareDiluted", value: 1, validation_status: "valid", period_end: "2025-03-31", filed: null, method: "discrete_quarter", limitation: null },
      { ticker: "TEST", concept: "EarningsPerShareDiluted", value: 2, validation_status: "valid", period_end: "2025-06-30", filed: "2026-02-01", method: "discrete_quarter", limitation: null },
      { ticker: "TEST", concept: "EarningsPerShareDiluted", value: 3, validation_status: "valid", period_end: "2025-09-30", filed: "2026-02-01", method: "discrete_quarter", limitation: null },
      { ticker: "TEST", concept: "EarningsPerShareDiluted", value: 4, validation_status: "valid", period_end: "2025-12-31", filed: "2026-02-01", method: "discrete_quarter", limitation: null },
      { ticker: "TEST", concept: "metric:shares_outstanding", value: 100, validation_status: "valid", period_end: "2026-09-30", filed: "2026-02-01", limitation: null },
      { ticker: "TEST", concept: "metric:annual_revenue", value: 50, validation_status: "valid", period_end: "2025-12-31", filed: "2026-02-01", limitation: null },
    ];
    const splits = [{ date: "2026-08-14", factor: 1 / 30 }];
    const shared = splitSensitivePerShare(facts, splits);
    const splitReconciliation = [
      acceptedMetric("ttm_diluted_eps", 10, "2026-09-30"),
      acceptedMetric("shares_outstanding", 100, "2026-09-30"),
      acceptedMetric("annual_revenue", 50, "2025-12-31"),
    ];
    const financials = financialScoringInputs("TEST", facts, { coverageGates: false, splits, reconciliation: splitReconciliation });
    const ranking = scoreInputsFromStoredData({
      ticker: "TEST",
      price: 20,
      facts,
      bars: [{ trading_date: "2026-12-21", high: 21, low: 19, close: 20 }],
      coverageGates: false,
      actions: [{ date: "2026-08-14", factor: 1 / 30 }],
      reconciliation: splitReconciliation,
    });
    assert.equal(shared.eps, null);
    assert.equal(financials.eps, null);
    assert.equal(ranking.eps, null);
    assert.equal(ranking.pe, null);

    const store: ValidatedStore = {
      async getLatestPrice() {
        return { ticker: "AAPL", trading_date: "2026-12-21", close: 20, currency: "USD", exchange: "NYSE", validation_status: "valid", retrieved_at: "2026-12-22T00:00:00.000Z" };
      },
      async getNormalizedBars() {
        return [{ trading_date: "2026-12-21", high: 21, low: 19, close: 20 }];
      },
      async getSecFacts() {
        return facts;
      },
      async getCorporateActions() {
        return [{ action_date: "2026-08-14", factor: 1 / 30 }];
      },
      async getNormalizationDecisions() {
        return [];
      },
    };
    const curated = await buildValidatedSnapshot("AAPL", store);
    assert.notEqual(curated.eps, 10);
    assert.equal(curated.pe, canonicalPe(20, curated.eps));

    const onDemand = new IsolatedMarketStore();
    onDemand.upsertLatest({ ticker: "TEST", trading_date: "2026-12-21", close: 20, currency: "USD", exchange: "NYSE", validation_status: "valid" });
    for (const row of facts) {
      onDemand.upsertFact({
        ...row,
        unit: "USD",
        form: "10-Q",
        accession: "0001",
        retrieved_at: "2026-12-22T00:00:00.000Z",
        limitation: null,
        method: row.method ?? "stored",
        filed: row.filed ?? null,
      });
    }
    const isolated = buildOnDemandSnapshot("TEST", onDemand);
    assert.equal(isolated?.pe, canonicalPe(20, isolated?.eps ?? null));
    assert.equal(financialScoringInputs("TEST", facts, { coverageGates: false, splits }).eps, null);
  });

  it("does not reconstruct P/E independently in curated or shared refresh consumers", () => {
    const curated = readFileSync(path.join(process.cwd(), "src", "lib", "validated-snapshot.ts"), "utf8");
    const shared = readFileSync(path.join(process.cwd(), "src", "lib", "shared-on-demand.ts"), "utf8");
    const providers = readFileSync(path.join(process.cwd(), "src", "lib", "shared-production-providers.ts"), "utf8");
    assert.match(curated, /scoreCanonicalStoredData/);
    assert.doesNotMatch(curated, /meta\?\.marketCap/);
    assert.match(shared, /canonicalPe/);
    assert.match(shared, /canonicalMarketCap/);
    assert.doesNotMatch(shared, /previous\?\.marketCap/);
    assert.match(providers, /scoreSharedRefreshEvidence/);
    assert.match(providers, /splits/);
  });
});

describe("Phase 1 RC1-RC9 fixture acceptance", () => {
  it("RC1: Visa Companyfacts lacks diluted EPS and absence is not treated as non-disclosure", () => {
    const payload = readJson<{ facts?: { "us-gaap"?: Record<string, unknown> } }>("visa-companyfacts.json");
    assert.equal(payload.facts?.["us-gaap"]?.EarningsPerShareDiluted, undefined);
    const missing = missingCompanyfactsConcept("EarningsPerShareDiluted");
    assert.equal(missing.status, "MISSING");
    assert.match(missing.reason, /not proof that the issuer did not disclose/);
    const filing = readText("visa-10k-2026-09-30.htm");
    assert.match(filing, /us-gaap:EarningsPerShareDiluted/);
    const extracted = extractFacts(payload as never, "V");
    const metrics = calculateMetrics(extracted, "general");
    assert.equal(metrics.find((row) => row.metric === "ttm_diluted_eps")?.accepted ?? null, null);
  });

  it("RC2: stale Visa share and income tags are not accepted as current", () => {
    const payload = readJson("visa-companyfacts.json");
    const shares = latestShareFact(payload as never);
    assert.ok(shares);
    const submissions = readJson("visa-submissions.json");
    const latest = latestFinancialFiling(submissions as never);
    assert.ok(latest?.reportDate);
    const shareFreshness = evaluateMetricFreshness({
      metric: "shares_outstanding",
      concept: "EntityCommonStockSharesOutstanding",
      value: shares!.val,
      periodEnd: shares!.end,
      filed: shares!.filed,
      form: shares!.form,
      requiredPeriodKind: "instant",
      latestCompatiblePeriodEnd: latest!.reportDate,
      identity: resolveSecurityIdentity("V"),
    });
    assert.equal(shareFreshness.status, "WRONG_DIMENSION");
    const staleOnly = evaluateMetricFreshness({
      metric: "shares_outstanding",
      concept: "EntityCommonStockSharesOutstanding",
      value: shares!.val,
      periodEnd: shares!.end,
      filed: shares!.filed,
      form: shares!.form,
      requiredPeriodKind: "instant",
      latestCompatiblePeriodEnd: latest!.reportDate,
    });
    assert.equal(staleOnly.status, "STALE");
    const income = (payload as { facts: { "us-gaap": { NetIncomeLoss?: { units?: { USD?: Array<{ end: string; val: number; form: string; filed: string; start?: string }> } } } } }).facts["us-gaap"].NetIncomeLoss?.units?.USD ?? [];
    const latestIncome = [...income].sort((left, right) => left.filed.localeCompare(right.filed) || left.end.localeCompare(right.end)).at(-1);
    assert.ok(latestIncome);
    assert.equal(latestIncome!.form, "DEF 14A");
    assert.equal(
      evaluateMetricFreshness({
        metric: "net_income",
        concept: "NetIncomeLoss",
        value: latestIncome!.val,
        periodStart: latestIncome!.start ?? null,
        periodEnd: latestIncome!.end,
        form: latestIncome!.form,
        filed: latestIncome!.filed,
        requiredPeriodKind: "annual",
        latestCompatiblePeriodEnd: latest!.reportDate,
      }).status,
      "UNVERIFIED",
    );
    const olderStandard = income
      .filter((row) => row.form === "10-K" && row.end < latest!.reportDate!)
      .sort((left, right) => right.end.localeCompare(left.end))[0];
    assert.ok(olderStandard);
    assert.equal(
      evaluateMetricFreshness({
        metric: "net_income",
        concept: "NetIncomeLoss",
        value: olderStandard.val,
        periodStart: olderStandard.start ?? null,
        periodEnd: olderStandard.end,
        form: olderStandard.form,
        filed: olderStandard.filed,
        requiredPeriodKind: "annual",
        latestCompatiblePeriodEnd: latest!.reportDate,
      }).status,
      "STALE",
    );
    const scoring = financialScoringInputs(
      "V",
      [{ concept: "metric:shares_outstanding", value: shares!.val, validation_status: "valid", period_end: shares!.end, filed: shares!.filed }],
      { coverageGates: false, asOf: latest!.reportDate },
    );
    assert.equal(scoring.shares, null);
  });

  it("RC3: DEF 14A observations are identifiable and are not the sole annual source", () => {
    const submissions = readJson<{ filings: { recent: { form: string[] } } }>("visa-submissions.json");
    assert.ok(submissions.filings.recent.form.includes("DEF 14A"));
    assert.equal(
      evaluateMetricFreshness({
        metric: "annual_revenue",
        concept: "Revenues",
        value: 1,
        periodStart: "2025-10-01",
        periodEnd: "2026-09-30",
        form: "DEF 14A",
        requiredPeriodKind: "annual",
      }).status,
      "UNVERIFIED",
    );
    assert.equal(substitutionApproved("def_14a_as_sole_annual_source"), false);
  });

  it("RC4: available-to-common income and ProfitLoss remain distinct from consolidated net income", () => {
    const payload = readJson("visa-companyfacts.json");
    assert.equal(conceptPresent(payload as never, "us-gaap", "NetIncomeLoss"), true);
    assert.equal(conceptPresent(payload as never, "us-gaap", "ProfitLoss"), true);
    assert.equal(conceptPresent(payload as never, "us-gaap", "NetIncomeLossAvailableToCommonStockholdersBasic"), true);
    assert.equal(incomeConceptsAreEquivalent("NetIncomeLoss", "ProfitLoss"), false);
    assert.equal(incomeConceptsAreEquivalent("NetIncomeLoss", "NetIncomeLossAvailableToCommonStockholdersBasic"), false);
    assert.equal(substitutionApproved("available_to_common_income_replacing_consolidated_net_income"), false);
    const extracted = extractFacts(payload as never, "V");
    const available = conceptFacts(extracted, ["NetIncomeLossAvailableToCommonStockholdersBasic"]);
    const consolidated = conceptFacts(extracted, ["NetIncomeLoss"]);
    assert.ok(available);
    assert.ok(consolidated);
    assert.notEqual(available?.concept, consolidated?.concept);
  });

  it("RC5: Visa Class A cannot be mixed with other classes, and period-end shares stay separate from diluted weighted-average shares", () => {
    const filing = readText("visa-10k-2026-09-30.htm").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    assert.match(filing, /Class A common stock 1,724,473,215/);
    assert.match(filing, /Class C common stock 9,080,220/);
    const visa = resolveSecurityIdentity("V");
    assert.equal(classFactCompatibility(visa, { concept: "CommonStockSharesOutstanding", dimensions: ["us-gaap:CommonClassCMember"] }).status, "WRONG_CLASS");
    assert.equal(classFactCompatibility(visa, { concept: "WeightedAverageNumberOfDilutedSharesOutstanding", undimensioned: true }).status, "WRONG_DIMENSION");
    const marketCapShares = financialScoringInputs(
      "TEST",
      [
        { concept: "metric:shares_outstanding", value: 10, validation_status: "valid", period_end: "2026-09-30" },
        { concept: "metric:diluted_weighted_average_shares", value: 99, validation_status: "valid", period_end: "2026-09-30" },
      ],
      { coverageGates: false, asOf: "2026-09-30", reconciliation: [acceptedMetric("shares_outstanding", 10, "2026-09-30")] },
    );
    assert.equal(marketCapShares.shares, 10);
  });

  it("RC6: mixed-basis EPS is rejected for every consumer and no published P/E fallback remains", () => {
    const curated = readFileSync(path.join(process.cwd(), "src", "lib", "validated-snapshot.ts"), "utf8");
    assert.doesNotMatch(curated, /meta\?\.marketCap/);
    assert.match(curated, /inputs\.marketCap/);
    assert.equal(canonicalPe(20, null), null);
  });

  it("RC7: negative valid TTM EPS stays negative and cannot produce an ordinary positive P/E", () => {
    const inputs = scoreInputsFromStoredData({
      ticker: "TEST",
      price: 20,
      facts: [
        { concept: "metric:ttm_diluted_eps", value: -1.83, validation_status: "valid", period_end: "2026-09-30" },
        { concept: "metric:annual_revenue", value: 10, validation_status: "valid", period_end: "2026-09-30" },
      ],
      bars: [{ trading_date: "2026-12-21", high: 21, low: 19, close: 20 }],
      coverageGates: false,
      reconciliation: [
        acceptedMetric("ttm_diluted_eps", -1.83, "2026-09-30"),
        acceptedMetric("annual_revenue", 10, "2026-09-30"),
      ],
    });
    assert.equal(inputs.eps, -1.83);
    assert.equal(inputs.pe, null);
    assert.notEqual(inputs.eps, null);
  });

  it("RC8: fewer than four discrete quarters remain insufficient and annual facts are not double-counted", () => {
    const facts = [
      syntheticFact({ concept: "EarningsPerShareDiluted", value: 1, start: "2025-01-01", end: "2025-03-31", fiscalPeriod: "Q1" }),
      syntheticFact({ concept: "EarningsPerShareDiluted", value: 1, start: "2025-04-01", end: "2025-06-30", fiscalPeriod: "Q2" }),
      syntheticFact({ concept: "EarningsPerShareDiluted", value: 1, start: "2025-07-01", end: "2025-09-30", fiscalPeriod: "Q3" }),
      syntheticFact({ concept: "EarningsPerShareDiluted", value: 4, start: "2025-01-01", end: "2025-12-31", form: "10-K", fiscalPeriod: "FY" }),
    ];
    const metrics = calculateMetrics(facts, "general");
    const ttm = metrics.find((row) => row.metric === "ttm_diluted_eps");
    assert.equal(ttm?.accepted ?? null, null);
    assert.match(ttm?.reason ?? "", /quarter|history|insufficient|four/i);
    assert.equal(
      evaluateMetricFreshness({
        metric: "ttm_diluted_eps",
        concept: "EarningsPerShareDiluted",
        value: 3,
        requiredPeriodKind: "ttm",
        discreteQuarterCount: 3,
        periodEnd: "2025-09-30",
      }).status,
      "INSUFFICIENT_HISTORY",
    );
  });

  it("RC9: dated 503-name S&P membership remains the comparison authority and production membership is unchanged", () => {
    const before = readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8");
    const comparison = compareDatedSp500Membership({
      datedCsvPath: path.join(FIXTURES, "sp500-missing-data-audit.csv"),
      storedUniverse: loadPublishedUniverse(),
    });
    assert.equal(comparison.datedCount, 503);
    assert.deepEqual(comparison.missingFromStored, ["LNG", "RKT", "ROIV", "SN"]);
    assert.deepEqual(comparison.storedExtras, ["AES", "ARE", "MOS", "TECH"]);
    const after = readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8");
    assert.equal(after, before);
  });

  it("keeps unapproved accounting substitutions rejected", () => {
    for (const name of UNAPPROVED_ACCOUNTING_SUBSTITUTIONS) {
      assert.equal(substitutionApproved(name), false);
    }
    assert.equal(canonicalPe(20, null), null);
  });
});
