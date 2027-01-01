import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { reconciliationAllowsScoring } from "./canonical-reconciliation";
import { FilingDocumentCache } from "./filing-document-cache";
import { decideFilingFallback, FilingParseCache, refreshCanonicalFundamentals } from "./filing-acquisition";
import { selectDiagnosticFilings } from "./filing-selection";
import { canonicalMetricBundle } from "./on-demand-sec";
import { financialScoringInputs, scoreInputsFromStoredData } from "./scoring-inputs";
import { CompanyfactsPayloadCache } from "./companyfacts-snapshot";
import { createSecRequestPolicy } from "./sec-request-policy";
import { resolveSecurityIdentity } from "./security-identity";
import { loadPublishedUniverse } from "./universe-membership";

const PHASE1 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase1");
const PHASE2 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase2");
const PHASE3 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase3");
const AUDIT_CACHE = "C:\\Users\\Admin\\assetscore-x533-prod-integrate\\.audit-sec\\companyfacts";
const AUDIT_CSV = "C:\\Users\\Admin\\assetscore-m5-live-data-coverage-41\\docs\\m5-live-data-coverage-41\\sp500-missing-data-audit.csv";
const RETRIEVED = "2026-12-26T00:00:00.000Z";

function companyfacts(cik: string) {
  const local = [
    path.join(PHASE3, "companyfacts", `${cik}.json`),
    path.join(PHASE2, "companyfacts", `${cik}.json`),
    path.join(PHASE1, "companyfacts", `${cik}.json`),
    path.join(AUDIT_CACHE, `${cik}.json`),
  ].find((file) => existsSync(file));
  return local ? JSON.parse(readFileSync(local, "utf8")) : null;
}

function identity(ticker: string, cik: string) {
  return { ticker, cik, name: ticker, sector: null, industry: null, eligibleUs: true };
}

function submissions(cik: string, accession: string, document: string, form = "10-K", reportDate = "2025-12-31") {
  return {
    cik,
    filings: {
      recent: {
        accessionNumber: [accession],
        form: [form],
        filingDate: ["2026-02-18"],
        reportDate: [reportDate],
        primaryDocument: [document],
        isInlineXBRL: [1],
      },
    },
  };
}

function harness(htmlByDocument: Record<string, string>, status = 200) {
  const root = mkdtempSync(path.join(tmpdir(), "m5-phase5-"));
  let downloads = 0;
  const policy = createSecRequestPolicy({
    userAgent: "AssetScore test",
    minIntervalMs: 0,
    sleep: async () => undefined,
    random: () => 0,
    transport: async (url) => {
      downloads += 1;
      if (status === 429) return { status: 429, body: "slow down", headers: { "retry-after": "0" } };
      const document = Object.keys(htmlByDocument).find((name) => url.endsWith(name));
      if (!document) return { status: 404, body: "missing" };
      return { status: 200, body: htmlByDocument[document] };
    },
  });
  return {
    root,
    policy,
    cache: new FilingDocumentCache(root, policy),
    parseCache: new FilingParseCache(),
    downloads: () => downloads,
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}

function consumers(ticker: string, rows: ReturnType<typeof canonicalMetricBundle>["rows"], reconciliation: ReturnType<typeof canonicalMetricBundle>["reconciliation"]) {
  return {
    stock: scoreInputsFromStoredData({ ticker, price: 10, facts: rows, bars: [], coverageGates: true, reconciliation }),
    ranking: scoreInputsFromStoredData({ ticker, price: 10, facts: rows, bars: [], coverageGates: true, reconciliation }),
    onDemand: scoreInputsFromStoredData({ ticker, price: 10, facts: rows, bars: [], coverageGates: false, reconciliation }),
    shared: financialScoringInputs(ticker, rows, { coverageGates: false, reconciliation }),
  };
}

describe("Phase 5 selective filing acquisition", () => {
  it("blocks current XOM filing recovery when the filing entity CIK is the predecessor", async () => {
    const cik = "0002115436";
    const facts = companyfacts(cik);
    assert.ok(facts);
    assert.equal(resolveSecurityIdentity("XOM", cik).validationStatus, "verified");
    assert.equal(resolveSecurityIdentity("XOM", "0000034088").validationStatus, "conflicting");
    const html = readFileSync(path.join(PHASE1, "filings", "XOM-2025-12-31.htm"), "utf8");
    const env = harness({ "xom-20251231.htm": html });
    const first = await refreshCanonicalFundamentals({
      ticker: "XOM",
      identity: identity("XOM", cik),
      companyfacts: facts,
      retrievedAt: RETRIEVED,
      submissions: submissions(cik, "0000034088-26-000045", "xom-20251231.htm"),
      cache: env.cache,
      parseCache: env.parseCache,
    });
    assert.equal(first.companyfactsReconciliation.find((row) => row.metric === "annual_revenue")?.status, "WRONG_PERIOD");
    assert.equal(first.companyfactsReconciliation.find((row) => row.metric === "net_income")?.status, "WRONG_PERIOD");
    assert.equal(first.decision.needed, true);
    assert.equal(first.outcome, "filing_observation_rejected");
    assert.match(first.reason, /filing entity CIK does not match the refresh issuer/);
    assert.equal(first.downloads, 1);
    assert.equal(env.downloads(), 1);
    const scored = consumers("XOM", first.rows, first.reconciliation);
    for (const surface of Object.values(scored)) {
      assert.equal(surface.revenue, null);
      assert.equal(surface.netMargin, null);
    }
    env.close();
  });

  it("does not retrieve a filing when Companyfacts already supplies the required metrics", async () => {
    const facts = companyfacts("0000018230");
    assert.ok(facts);
    const bundle = canonicalMetricBundle("CAT", facts, identity("CAT", "0000018230"), RETRIEVED);
    const decision = decideFilingFallback(bundle.reconciliation);
    const env = harness({});
    const result = await refreshCanonicalFundamentals({
      ticker: "CAT",
      identity: identity("CAT", "0000018230"),
      companyfacts: facts,
      retrievedAt: RETRIEVED,
      submissions: submissions("0000018230", "cat-annual", "cat.htm"),
      cache: env.cache,
      parseCache: env.parseCache,
    });
    assert.equal(bundle.reconciliation.find((row) => row.metric === "annual_revenue")?.selected?.value, 67589000000);
    assert.equal(bundle.reconciliation.find((row) => row.metric === "net_income")?.status, "UNAPPROVED_EQUIVALENCE");
    assert.equal(bundle.reconciliation.find((row) => row.metric === "shares_outstanding")?.status, "ACCEPTED");
    assert.equal(decision.needed, false);
    assert.equal(result.outcome, "not_needed");
    assert.equal(result.downloads, 0);
    assert.equal(env.downloads(), 0);
    assert.equal(financialScoringInputs("CAT", result.rows, { coverageGates: false, reconciliation: result.reconciliation }).revenue, 67589000000);
    assert.equal(financialScoringInputs("CAT", result.rows, { coverageGates: false, reconciliation: result.reconciliation }).netMargin, null);
    env.close();
  });

  it("keeps MA DEF 14A net income excluded and Visa class facts review-required", async () => {
    const ma = companyfacts("0001141391");
    const visa = companyfacts("0001403161");
    assert.ok(ma && visa);
    const maEnv = harness({});
    const maResult = await refreshCanonicalFundamentals({
      ticker: "MA",
      identity: identity("MA", "0001141391"),
      companyfacts: ma,
      retrievedAt: RETRIEVED,
      submissions: { cik: "0001141391", filings: { recent: { accessionNumber: ["ma-proxy"], form: ["DEF 14A"], filingDate: ["2026-04-01"], reportDate: ["2025-12-31"], primaryDocument: ["ma-def.htm"], isInlineXBRL: [1] } } },
      cache: maEnv.cache,
      parseCache: maEnv.parseCache,
    });
    assert.equal(maResult.companyfactsReconciliation.find((row) => row.metric === "net_income")?.status, "UNAPPROVED_EQUIVALENCE");
    assert.equal(financialScoringInputs("MA", maResult.rows, { coverageGates: false, reconciliation: maResult.reconciliation }).netMargin, null);
    if (maResult.decision.needed) assert.notEqual(maResult.form, "DEF 14A");
    maEnv.close();

    const html = readFileSync(path.join(PHASE1, "visa-10k-2026-09-30.htm"), "utf8");
    const visaEnv = harness({ "v-20260930.htm": html });
    const visaResult = await refreshCanonicalFundamentals({
      ticker: "V",
      identity: identity("V", "0001403161"),
      companyfacts: visa,
      retrievedAt: RETRIEVED,
      submissions: submissions("0001403161", "0001403161-26-000134", "v-20260930.htm", "10-K", "2026-09-30"),
      cache: visaEnv.cache,
      parseCache: visaEnv.parseCache,
    });
    assert.equal(visaResult.companyfactsReconciliation.find((row) => row.metric === "shares_outstanding")?.status, "STALE");
    assert.equal(visaResult.outcome, "review_required");
    assert.equal(visaResult.accession, "0001403161-26-000134");
    assert.equal(visaResult.reconciliation.find((row) => row.metric === "shares_outstanding")?.status, "REVIEW_REQUIRED");
    assert.equal(visaResult.reconciliation.find((row) => row.metric === "shares_outstanding")?.selected?.value, 1724473215);
    assert.equal(visaResult.reconciliation.find((row) => row.metric === "annual_diluted_eps")?.selected?.value, 12.32);
    assert.equal(reconciliationAllowsScoring(visaResult.reconciliation.find((row) => row.metric === "shares_outstanding")!), false);
    const visaScored = consumers("V", visaResult.rows, visaResult.reconciliation);
    assert.equal(visaScored.stock.shares, null);
    assert.notEqual(visaScored.onDemand.eps, 12.32);
    visaEnv.close();
  });

  it("reuses one filing for multiple missing metrics and coalesces concurrent downloads", async () => {
    const cik = "0001403161";
    const facts = companyfacts(cik);
    assert.ok(facts);
    const html = readFileSync(path.join(PHASE1, "visa-10k-2026-09-30.htm"), "utf8");
    const env = harness({ "v-20260930.htm": html });
    const request = () => refreshCanonicalFundamentals({
      ticker: "V",
      identity: identity("V", cik),
      companyfacts: facts,
      retrievedAt: RETRIEVED,
      submissions: submissions(cik, "0001403161-26-000134", "v-20260930.htm", "10-K", "2026-09-30"),
      cache: env.cache,
      parseCache: env.parseCache,
    });
    const first = await request();
    const second = await request();
    assert.equal(first.downloads, 1);
    assert.equal(second.downloads, 0);
    assert.equal(second.parses, 0);
    const [left, right] = await Promise.all([request(), request()]);
    assert.equal(env.downloads(), 1);
    assert.equal(env.cache.downloadCount, 1);
    assert.equal(env.parseCache.parses, 1);
    assert.equal(left.reconciliation.find((row) => row.metric === "shares_outstanding")?.status, "REVIEW_REQUIRED");
    assert.equal(right.reconciliation.find((row) => row.metric === "annual_diluted_eps")?.selected?.value, 12.32);
    env.close();
  });

  it("reports bounded 429 failure without restoring a rejected Companyfacts value", async () => {
    const cik = "0001403161";
    const facts = companyfacts(cik);
    assert.ok(facts);
    const env = harness({}, 429);
    const result = await refreshCanonicalFundamentals({
      ticker: "V",
      identity: identity("V", cik),
      companyfacts: facts,
      retrievedAt: RETRIEVED,
      submissions: submissions(cik, "0001403161-26-000134", "v-20260930.htm", "10-K", "2026-09-30"),
      cache: env.cache,
      parseCache: env.parseCache,
    });
    assert.equal(result.outcome, "filing_retrieval_failed");
    assert.match(result.reason, /429/);
    assert.equal(env.downloads(), 3);
    assert.equal(consumers("V", result.rows, result.reconciliation).stock.shares, null);
    assert.equal(result.companyfactsReconciliation.find((row) => row.metric === "shares_outstanding")?.status, "STALE");
    env.close();
  });

  it("does not accept an annual metric from DEF 14A alone or from a mismatched submissions CIK", async () => {
    const facts = companyfacts("0001403161");
    assert.ok(facts);
    const env = harness({});
    const proxy = await refreshCanonicalFundamentals({
      ticker: "V",
      identity: identity("V", "0001403161"),
      companyfacts: facts,
      retrievedAt: RETRIEVED,
      submissions: { cik: "0001403161", filings: { recent: { accessionNumber: ["proxy"], form: ["DEF 14A"], filingDate: ["2026-04-08"], reportDate: ["2026-09-30"], primaryDocument: ["proxy.htm"], isInlineXBRL: [1] } } },
      cache: env.cache,
      parseCache: env.parseCache,
    });
    assert.equal(proxy.outcome, "filing_candidate_unavailable");
    assert.equal(proxy.downloads, 0);
    const mismatch = await refreshCanonicalFundamentals({
      ticker: "V",
      identity: identity("V", "0001403161"),
      companyfacts: facts,
      retrievedAt: RETRIEVED,
      submissions: submissions("0000034088", "0000034088-26-000045", "xom-20251231.htm"),
      cache: env.cache,
      parseCache: env.parseCache,
    });
    assert.equal(mismatch.outcome, "filing_candidate_unavailable");
    assert.match(mismatch.reason, /CIK/);
    env.close();
  });

  it("selects the latest annual filing and does not promote DEF 14A", () => {
    const selected = selectDiagnosticFilings(JSON.parse(readFileSync(path.join(PHASE1, "visa-submissions.json"), "utf8")));
    assert.equal(selected.annual?.form, "10-K");
    assert.equal(selected.annual?.accession, "0001403161-26-000134");
    assert.notEqual(selected.annual?.form, "DEF 14A");
    const providers = readFileSync(path.join(process.cwd(), "src", "lib", "shared-production-providers.ts"), "utf8");
    assert.match(providers, /refreshCanonicalFundamentals/);
    assert.equal(providers.includes("parseInlineXbrlFiling"), false);
  });

  it("lets an accepted filing replace stale Companyfacts and does not revive stale data after a rejected filing", async () => {
    const facts = {
      cik: 34088,
      entityName: "Exxon Mobil Corporation",
      facts: {
        "us-gaap": {
          Revenues: { units: { USD: [{ start: "2025-01-01", end: "2025-12-31", val: 332238000000, filed: "2026-02-18", form: "10-K", fp: "FY", accn: "cf-rev" }] } },
          NetIncomeLoss: { units: { USD: [{ start: "2024-01-01", end: "2024-12-31", val: 1, filed: "2025-02-18", form: "10-K", fp: "FY", accn: "cf-old" }] } },
        },
        dei: {},
      },
    };
    const before = canonicalMetricBundle("PRED", facts, identity("PRED", "0000034088"), RETRIEVED);
    assert.equal(before.reconciliation.find((row) => row.metric === "net_income")?.status, "STALE");
    const html = readFileSync(path.join(PHASE1, "filings", "XOM-2025-12-31.htm"), "utf8");
    const env = harness({ "xom-20251231.htm": html });
    const replaced = await refreshCanonicalFundamentals({
      ticker: "PRED",
      identity: identity("PRED", "0000034088"),
      companyfacts: facts,
      retrievedAt: RETRIEVED,
      submissions: submissions("0000034088", "0000034088-26-000045", "xom-20251231.htm"),
      cache: env.cache,
      parseCache: env.parseCache,
    });
    assert.equal(replaced.decision.needed, true);
    assert.equal(replaced.reconciliation.find((row) => row.metric === "net_income")?.status, "ACCEPTED");
    assert.equal(replaced.reconciliation.find((row) => row.metric === "net_income")?.selected?.value, 28844000000);
    assert.equal(financialScoringInputs("PRED", replaced.rows, { coverageGates: false, reconciliation: replaced.reconciliation }).netMargin, 28844000000 / 332238000000);
    env.close();

    const failed = harness({}, 429);
    const rejected = await refreshCanonicalFundamentals({
      ticker: "PRED",
      identity: identity("PRED", "0000034088"),
      companyfacts: facts,
      retrievedAt: RETRIEVED,
      submissions: submissions("0000034088", "0000034088-26-000045", "xom-20251231.htm"),
      cache: failed.cache,
      parseCache: failed.parseCache,
    });
    assert.equal(rejected.outcome, "filing_retrieval_failed");
    assert.equal(rejected.companyfactsReconciliation.find((row) => row.metric === "net_income")?.status, "STALE");
    assert.equal(financialScoringInputs("PRED", rejected.rows, { coverageGates: false, reconciliation: rejected.reconciliation }).netMargin, null);
    assert.notEqual(financialScoringInputs("PRED", [{ concept: "metric:net_margin", value: 0.5, validation_status: "valid", period_end: "2024-12-31" }], { coverageGates: false, reconciliation: rejected.reconciliation }).netMargin, 0.5);
    failed.close();
  });

  it("does not treat a quarterly filing as an annual candidate and invalidates a changed parse cache entry", async () => {
    const facts = companyfacts("0001403161");
    assert.ok(facts);
    const env = harness({});
    const quarterly = await refreshCanonicalFundamentals({
      ticker: "V",
      identity: identity("V", "0001403161"),
      companyfacts: facts,
      retrievedAt: RETRIEVED,
      submissions: submissions("0001403161", "q1", "v-q.htm", "10-Q", "2026-03-31"),
      cache: env.cache,
      parseCache: env.parseCache,
    });
    assert.equal(quarterly.outcome, "filing_candidate_unavailable");
    assert.equal(quarterly.downloads, 0);
    const html = readFileSync(path.join(PHASE1, "filings", "XOM-2025-12-31.htm"), "utf8");
    const parseCache = new FilingParseCache();
    const first = parseCache.parse("0002115436", "accn", html, { html, cik: "0002115436", accession: "accn", form: "10-K", extractedAt: RETRIEVED });
    const again = parseCache.parse("0002115436", "accn", html, { html, cik: "0002115436", accession: "accn", form: "10-K", extractedAt: RETRIEVED });
    const changed = `${html}\n`;
    parseCache.parse("0002115436", "accn", changed, { html: changed, cik: "0002115436", accession: "accn", form: "10-K", extractedAt: RETRIEVED });
    assert.equal(first, again);
    assert.equal(parseCache.parses, 2);
    assert.match(parseCache.key("0002115436", "accn", html), /0002115436\|accn\|m5-phase2-inline-xbrl-1\|/);
    env.close();
  });

  it("spaces SEC requests and keeps retries bounded", async () => {
    const sleeps: number[] = [];
    let now = 0;
    const policy = createSecRequestPolicy({
      userAgent: "AssetScore test",
      minIntervalMs: 200,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      transport: async () => ({ status: 200, body: "ok" }),
    });
    await policy.text("https://www.sec.gov/Archives/edgar/data/1/a.htm");
    await policy.text("https://www.sec.gov/Archives/edgar/data/1/b.htm");
    assert.ok(sleeps.some((ms) => ms >= 200));
    assert.equal(policy.log.length, 2);
  });

  it("fetches Companyfacts once per issuer refresh cache", async () => {
    const cache = new CompanyfactsPayloadCache();
    let loads = 0;
    const fetcher = async () => {
      loads += 1;
      return { cik: "0000018230" };
    };
    await cache.load("0000018230", fetcher);
    await cache.load("18230", fetcher);
    assert.equal(loads, 1);
    assert.equal(cache.downloadCount, 1);
  });
});

describe("Phase 5 no-network acquisition decision simulation", () => {
  it("classifies the 503 audit population without external requests", () => {
    const lines = readFileSync(AUDIT_CSV, "utf8").trim().split(/\r?\n/).slice(1);
    assert.equal(lines.length, 503);
    const counts = { noFiling: 0, filingFallback: 0, review: 0, missingFixture: 0, candidateUnknown: 0 };
    const metrics: Record<string, Record<string, number>> = {};
    for (const line of lines) {
      const [ticker, , cik] = line.split(",");
      const facts = companyfacts(cik);
      if (!facts) {
        counts.missingFixture += 1;
        continue;
      }
      const bundle = canonicalMetricBundle(ticker, facts, identity(ticker, cik), RETRIEVED);
      for (const row of bundle.reconciliation) {
        metrics[row.metric] ??= {};
        metrics[row.metric][row.status] = (metrics[row.metric][row.status] ?? 0) + 1;
      }
      const decision = decideFilingFallback(bundle.reconciliation);
      if (decision.needed) {
        counts.filingFallback += 1;
        counts.candidateUnknown += 1;
      } else if (/review required/.test(decision.reason)) counts.review += 1;
      else counts.noFiling += 1;
    }
    const universe = loadPublishedUniverse();
    assert.equal(universe.length, 518);
    assert.equal(counts.missingFixture, 0);
    assert.equal(counts.noFiling + counts.filingFallback + counts.review, 503);
    console.log(JSON.stringify({ auditPopulation: 503, universePopulation: 518, outsideAudit: 19, counts, metrics }));
  });
});
