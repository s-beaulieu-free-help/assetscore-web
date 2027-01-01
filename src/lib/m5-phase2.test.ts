import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { reconcileFilingObservations } from "./companyfacts-reconciliation";
import { FilingDocumentCache } from "./filing-document-cache";
import {
  detectAmendmentConflict,
  numericOrZero,
  reviewDilutedEpsCandidate,
  reviewListedClassObservation,
  reviewPeriodEndShares,
  synthesizeMissingDilutedEps,
} from "./filing-evidence-review";
import { filingDocumentUrl, isFilingIndexDocument, selectDiagnosticFilings } from "./filing-selection";
import { parseFilingOnce, parseInlineXbrlFiling } from "./inline-xbrl-parser";
import { createSecRequestPolicy } from "./sec-request-policy";
import { diagnosticIdentity, registrantIdentity, resolveSecurityIdentity, unverifiedIdentity } from "./security-identity";
import type { FilingObservation } from "./xbrl-observation";

const PHASE1 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase1");
const PHASE2 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase2");
const EXTRACTED_AT = "2026-12-26T00:00:00.000Z";

function readText(file: string) {
  return readFileSync(file, "utf8");
}

function readJson<T>(file: string): T {
  return JSON.parse(readText(file)) as T;
}

function parseFixture(rel: string, ticker: string, extra: Partial<Parameters<typeof parseInlineXbrlFiling>[0]> = {}) {
  const identity = diagnosticIdentity(ticker);
  return parseInlineXbrlFiling({
    html: readText(path.join(PHASE1, rel)),
    ticker,
    cik: identity?.cik ?? null,
    identity,
    extractedAt: EXTRACTED_AT,
    ...extra,
  });
}

function findFact(observations: FilingObservation[], concept: string, value: number, member?: string) {
  return observations.find((row) =>
    row.localName === concept
    && row.numericValue === value
    && (member == null || row.memberValues.includes(member)),
  ) ?? null;
}

function syntheticFiling(body: string) {
  return `<html><body><ix:header><ix:resources>
    <xbrli:context id="annual"><xbrli:entity><xbrli:identifier scheme="http://www.sec.gov/CIK">0000000001</xbrli:identifier></xbrli:entity><xbrli:period><xbrli:startDate>2025-01-01</xbrli:startDate><xbrli:endDate>2025-12-31</xbrli:endDate></xbrli:period></xbrli:context>
    <xbrli:context id="quarter"><xbrli:entity><xbrli:identifier scheme="http://www.sec.gov/CIK">0000000001</xbrli:identifier></xbrli:entity><xbrli:period><xbrli:startDate>2025-10-01</xbrli:startDate><xbrli:endDate>2025-12-31</xbrli:endDate></xbrli:period></xbrli:context>
    <xbrli:context id="ytd"><xbrli:entity><xbrli:identifier scheme="http://www.sec.gov/CIK">0000000001</xbrli:identifier></xbrli:entity><xbrli:period><xbrli:startDate>2025-01-01</xbrli:startDate><xbrli:endDate>2025-09-30</xbrli:endDate></xbrli:period></xbrli:context>
    <xbrli:context id="instant"><xbrli:entity><xbrli:identifier scheme="http://www.sec.gov/CIK">0000000001</xbrli:identifier></xbrli:entity><xbrli:period><xbrli:instant>2025-12-31</xbrli:instant></xbrli:period></xbrli:context>
    <xbrli:context id="classA"><xbrli:entity><xbrli:identifier scheme="http://www.sec.gov/CIK">0000000001</xbrli:identifier><xbrli:segment><xbrldi:explicitMember dimension="us-gaap:StatementClassOfStockAxis">us-gaap:CommonClassAMember</xbrldi:explicitMember></xbrli:segment></xbrli:entity><xbrli:period><xbrli:startDate>2025-01-01</xbrli:startDate><xbrli:endDate>2025-12-31</xbrli:endDate></xbrli:period></xbrli:context>
    <xbrli:context id="typed"><xbrli:entity><xbrli:identifier scheme="http://www.sec.gov/CIK">0000000001</xbrli:identifier><xbrli:segment><xbrldi:typedMember dimension="acme:AwardAxis"><acme:AwardId>A-1</acme:AwardId></xbrldi:typedMember></xbrli:segment></xbrli:entity><xbrli:period><xbrli:instant>2025-12-31</xbrli:instant></xbrli:period></xbrli:context>
    <xbrli:unit id="usd"><xbrli:measure>iso4217:USD</xbrli:measure></xbrli:unit>
    <xbrli:unit id="eur"><xbrli:measure>iso4217:EUR</xbrli:measure></xbrli:unit>
    <xbrli:unit id="shares"><xbrli:measure>xbrli:shares</xbrli:measure></xbrli:unit>
    <xbrli:unit id="usdShare"><xbrli:divide><xbrli:unitNumerator><xbrli:measure>iso4217:USD</xbrli:measure></xbrli:unitNumerator><xbrli:unitDenominator><xbrli:measure>xbrli:shares</xbrli:measure></xbrli:unitDenominator></xbrli:divide></xbrli:unit>
  </ix:resources><ix:hidden>${body.includes("HIDDEN") ? `<ix:nonFraction id="hid" name="us-gaap:Assets" contextRef="instant" unitRef="usd" decimals="0">5</ix:nonFraction>` : ""}</ix:hidden></ix:header>${body.replace("HIDDEN", "")}</body></html>`;
}

describe("Phase 2 inline XBRL parser features", () => {
  it("applies scale, sign, decimals, units, periods, dimensions, and custom concepts", () => {
    const parsed = parseInlineXbrlFiling({
      html: syntheticFiling(`
        HIDDEN
        <ix:nonFraction name="us-gaap:Revenues" contextRef="annual" unitRef="usd" scale="6" decimals="-6">332,238</ix:nonFraction>
        <ix:nonFraction name="us-gaap:NetIncomeLoss" contextRef="annual" unitRef="usd" scale="6" sign="-" decimals="-6">103</ix:nonFraction>
        <ix:nonFraction name="us-gaap:EarningsPerShareDiluted" contextRef="classA" unitRef="usdShare" decimals="2">(1.25)</ix:nonFraction>
        <ix:nonFraction name="us-gaap:ProfitLoss" contextRef="annual" unitRef="eur" decimals="0">10</ix:nonFraction>
        <ix:nonFraction name="dei:EntityCommonStockSharesOutstanding" contextRef="instant" unitRef="shares" decimals="0">100</ix:nonFraction>
        <ix:nonFraction name="us-gaap:EarningsPerShareBasic" contextRef="quarter" unitRef="usdShare" decimals="2">1.10</ix:nonFraction>
        <ix:nonFraction name="us-gaap:EarningsPerShareBasic" contextRef="ytd" unitRef="usdShare" decimals="2">3.10</ix:nonFraction>
        <ix:nonFraction name="acme:CustomIncome" contextRef="typed" unitRef="usd" decimals="0">7</ix:nonFraction>
        <ix:fraction name="us-gaap:ShareBasedCompensationArrangementByShareBasedPaymentAwardFairValueAssumptionsExpectedDividendRate" contextRef="annual" unitRef="usd" decimals="2"><ix:numerator>1</ix:numerator><ix:denominator>4</ix:denominator></ix:fraction>
        <ix:nonFraction name="us-gaap:Assets" contextRef="instant" unitRef="usd" scale="not-a-scale">9</ix:nonFraction>
        <ix:nonFraction name="us-gaap:Liabilities" contextRef="instant" unitRef="usd">—</ix:nonFraction>
      `),
      cik: "0000000001",
      accession: "0000000001-26-000001",
      form: "10-K",
      filingDate: "2026-02-01",
      reportDate: "2025-12-31",
      sourceDocument: "synthetic.htm",
      extractedAt: EXTRACTED_AT,
    });
    const revenue = parsed.observations.find((row) => row.localName === "Revenues");
    assert.equal(revenue?.numericValue, 332238000000);
    assert.equal(revenue?.rawValue, "332,238");
    assert.equal(revenue?.scale, 6);
    assert.equal(revenue?.decimals, "-6");
    assert.equal(revenue?.normalizedUnit, "USD");
    assert.equal(revenue?.periodKind, "annual");
    const loss = parsed.observations.find((row) => row.localName === "NetIncomeLoss");
    assert.equal(loss?.numericValue, -103000000);
    assert.equal(loss?.sign, "-");
    const eps = parsed.observations.find((row) => row.localName === "EarningsPerShareDiluted");
    assert.equal(eps?.numericValue, -1.25);
    assert.equal(eps?.normalizedUnit, "USD/shares");
    assert.deepEqual(eps?.memberValues, ["us-gaap:CommonClassAMember"]);
    assert.equal(parsed.observations.find((row) => row.localName === "ProfitLoss")?.normalizedUnit, "EUR");
    assert.equal(parsed.observations.find((row) => row.localName === "EntityCommonStockSharesOutstanding")?.normalizedUnit, "shares");
    assert.equal(parsed.observations.find((row) => row.contextId === "quarter")?.periodKind, "quarter");
    assert.equal(parsed.observations.find((row) => row.contextId === "ytd")?.periodKind, "year_to_date");
    assert.equal(parsed.observations.find((row) => row.localName === "Assets" && row.hidden)?.hidden, true);
    const custom = parsed.observations.find((row) => row.localName === "CustomIncome");
    assert.equal(custom?.issuerExtension, true);
    assert.equal(custom?.typedDimensions[0]?.raw.includes("A-1"), true);
    assert.equal(parsed.observations.find((row) => row.rawValue === "1/4")?.numericValue, 0.25);
    const invalidScale = parsed.observations.find((row) => row.localName === "Assets" && !row.hidden);
    assert.equal(invalidScale?.numericValue, null);
    assert.equal(invalidScale?.rawValue, "9");
    assert.match(invalidScale?.normalizationError ?? "", /scale/);
    const missing = parsed.observations.find((row) => row.localName === "Liabilities");
    assert.equal(missing?.numericValue, null);
    assert.notEqual(missing?.numericValue, 0);
    assert.equal(missing?.rawValue, "—");
    assert.equal(parsed.observations.every((row) => row.scoringEligible === false), true);
  });

  it("marks duplicate and conflicting facts without combining contexts", () => {
    const parsed = parseInlineXbrlFiling({
      html: syntheticFiling(`
        <ix:nonFraction name="us-gaap:Revenues" contextRef="annual" unitRef="usd">10</ix:nonFraction>
        <ix:nonFraction name="us-gaap:Revenues" contextRef="annual" unitRef="usd">10</ix:nonFraction>
        <ix:nonFraction name="us-gaap:NetIncomeLoss" contextRef="annual" unitRef="usd">4</ix:nonFraction>
        <ix:nonFraction name="us-gaap:NetIncomeLoss" contextRef="annual" unitRef="usd">5</ix:nonFraction>
        <ix:nonFraction name="us-gaap:Revenues" contextRef="quarter" unitRef="usd">3</ix:nonFraction>
      `),
      extractedAt: EXTRACTED_AT,
    });
    const revenues = parsed.observations.filter((row) => row.localName === "Revenues" && row.contextId === "annual");
    assert.equal(revenues.every((row) => row.duplicate), true);
    const income = parsed.observations.filter((row) => row.localName === "NetIncomeLoss");
    assert.equal(income.every((row) => row.conflict), true);
    assert.equal(parsed.observations.filter((row) => row.localName === "Revenues").length, 3);
  });

  it("parses a filing once and returns deterministic observation order", () => {
    const html = syntheticFiling(`<ix:nonFraction name="us-gaap:Revenues" contextRef="annual" unitRef="usd">1</ix:nonFraction>`);
    const cache = new Map();
    const first = parseFilingOnce(cache, { html, extractedAt: EXTRACTED_AT });
    const second = parseFilingOnce(cache, { html, extractedAt: "2026-12-27T00:00:00.000Z" });
    assert.equal(first, second);
    const again = parseInlineXbrlFiling({ html, extractedAt: EXTRACTED_AT });
    assert.deepEqual(again.observations.map((row) => row.qualifiedConcept), first.observations.map((row) => row.qualifiedConcept));
  });
});

describe("Phase 2 filing selection and retrieval", () => {
  it("selects the latest annual and quarterly filings without promoting DEF 14A", () => {
    const selected = selectDiagnosticFilings(readJson(path.join(PHASE1, "visa-submissions.json")));
    assert.equal(selected.annual?.form, "10-K");
    assert.equal(selected.annual?.accession, "0001403161-26-000134");
    assert.equal(selected.annual?.primaryDocument, "v-20260930.htm");
    assert.equal(selected.quarterly?.form, "10-Q");
    assert.equal(selected.proxy?.form, "DEF 14A");
    assert.notEqual(selected.annual?.form, "DEF 14A");
    assert.equal(filingDocumentUrl("1403161", "0001403161-26-000134", "v-20260930.htm").includes("/1403161/000140316126000134/v-20260930.htm"), true);
  });

  it("caches filings, deduplicates downloads, and records index or failed retrievals", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "m5-phase2-"));
    let calls = 0;
    const policy = createSecRequestPolicy({
      userAgent: "AssetScore test",
      minIntervalMs: 0,
      sleep: async () => undefined,
      transport: async (url) => {
        calls += 1;
        if (url.includes("index.htm")) return { status: 200, body: "<SEC-HEADER>index</SEC-HEADER>" };
        if (url.includes("missing.htm")) return { status: 404, body: "missing" };
        return { status: 200, body: "<html><ix:nonFraction name=\"us-gaap:Assets\" contextRef=\"c1\">1</ix:nonFraction></html>" };
      },
    });
    const cache = new FilingDocumentCache(root, policy);
    const first = await cache.get("1403161", "0001403161-26-000134", "v-20260930.htm");
    const second = await cache.get("0001403161", "0001403161-26-000134", "v-20260930.htm");
    assert.equal(first, second);
    assert.equal(calls, 1);
    assert.equal(cache.downloadCount, 1);
    await assert.rejects(() => cache.get("1403161", "0001403161-26-000134", "index.htm"), /index/);
    await assert.rejects(() => cache.get("1403161", "0001403161-26-000200", "missing.htm"), /404/);
    assert.equal(cache.errors.length, 2);
    assert.equal(isFilingIndexDocument("<ix:nonFraction name=\"us-gaap:Assets\">1</ix:nonFraction>", "v-20260930.htm"), false);
    rmSync(root, { recursive: true, force: true });
  });

  it("retries filing HTML 429 responses with a hard attempt limit", async () => {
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
    await assert.rejects(() => policy.text("https://www.sec.gov/Archives/example.htm"), /429/);
    assert.equal(calls, 3);
  });
});

describe("Phase 2 diagnostic issuer extraction", () => {
  it("recovers Visa class EPS and cover shares without treating stale Companyfacts shares as current", () => {
    const parsed = parseFixture("visa-10k-2026-09-30.htm", "V", {
      accession: "0001403161-26-000134",
      form: "10-K",
      filingDate: "2026-11-05",
      reportDate: "2026-09-30",
      sourceDocument: "v-20260930.htm",
    });
    const classA = findFact(parsed.observations, "EarningsPerShareDiluted", 12.32, "us-gaap:CommonClassAMember");
    assert.ok(classA);
    assert.equal(classA?.periodEnd, "2026-09-30");
    assert.equal(classA?.normalizedUnit, "USD/shares");
    assert.equal(findFact(parsed.observations, "EarningsPerShareDiluted", 19.1, "v:CommonClassB1Member")?.numericValue, 19.1);
    assert.equal(findFact(parsed.observations, "EarningsPerShareDiluted", 18.66, "v:CommonClassB2Member")?.numericValue, 18.66);
    assert.equal(findFact(parsed.observations, "EarningsPerShareDiluted", 18.46, "v:CommonClassB3Member")?.numericValue, 18.46);
    assert.equal(findFact(parsed.observations, "EarningsPerShareDiluted", 49.3, "us-gaap:CommonClassCMember")?.numericValue, 49.3);
    const shares = findFact(parsed.observations, "EntityCommonStockSharesOutstanding", 1724473215, "us-gaap:CommonClassAMember");
    assert.equal(shares?.instant, "2026-10-29");
    const companyfacts = readJson<{ facts: { dei: { EntityCommonStockSharesOutstanding: { units: { shares: Array<{ end: string; val: number }> } } } } }>(path.join(PHASE2, "companyfacts", "0001403161.json"));
    const stale = [...companyfacts.facts.dei.EntityCommonStockSharesOutstanding.units.shares].sort((left, right) => left.end.localeCompare(right.end)).at(-1);
    assert.ok(stale);
    assert.notEqual(stale?.val, 1724473215);
    assert.ok((stale?.end ?? "") < "2026-10-29");
    const identity = diagnosticIdentity("V");
    assert.ok(identity && classA);
    assert.equal(reviewListedClassObservation(identity, classA).status, "PENDING_ACCOUNTING_APPROVAL");
    const classB = findFact(parsed.observations, "EarningsPerShareDiluted", 19.1, "v:CommonClassB1Member");
    assert.ok(classB);
    assert.equal(reviewListedClassObservation(identity, classB).status, "REJECTED");
  });

  it("recovers Exxon FY2025 revenue, net income, and diluted EPS with filing contexts", () => {
    const parsed = parseFixture("filings/XOM-2025-12-31.htm", "XOM", { form: "10-K", reportDate: "2025-12-31", sourceDocument: "XOM-2025-12-31.htm" });
    const revenue = parsed.observations.find((row) => row.localName === "Revenues" && row.numericValue === 332238000000 && row.memberValues.length === 0);
    const income = parsed.observations.find((row) => row.localName === "NetIncomeLoss" && row.numericValue === 28844000000 && row.memberValues.length === 0);
    const eps = parsed.observations.find((row) => row.localName === "EarningsPerShareDiluted" && row.numericValue === 6.7 && row.periodKind === "annual");
    assert.equal(revenue?.rawValue, "332,238");
    assert.equal(revenue?.scale, 6);
    assert.equal(revenue?.normalizedUnit, "USD");
    assert.equal(revenue?.periodStart, "2025-01-01");
    assert.equal(income?.rawValue, "28,844");
    assert.equal(eps?.periodEnd, "2025-12-31");
    assert.equal(eps?.normalizedUnit, "USD/shares");
    assert.equal(revenue?.scoringEligible, false);
  });

  it("extracts Baker Hughes, Constellation, KKR, and Erie class or current EPS", () => {
    const bkr = parseFixture("filings/BKR-2025-12-31.htm", "BKR", { form: "10-K", reportDate: "2025-12-31" });
    const bkrEps = findFact(bkr.observations, "EarningsPerShareDiluted", 2.6, "us-gaap:CommonClassAMember");
    assert.equal(bkrEps?.periodEnd, "2025-12-31");
    const bkrFacts = readJson<{ facts: { "us-gaap": { EarningsPerShareDiluted: { units: { "USD/shares": Array<{ end: string; val: number }> } } } } }>(path.join(PHASE2, "companyfacts", "0001701605.json"));
    const bkrLatest = [...bkrFacts.facts["us-gaap"].EarningsPerShareDiluted.units["USD/shares"]].sort((left, right) => left.end.localeCompare(right.end)).at(-1);
    assert.equal(bkrLatest?.val, 2.98);
    assert.equal(bkrLatest?.end, "2024-12-31");

    const stz = parseFixture("filings/STZ-2026-02-28.htm", "STZ", { form: "10-K", reportDate: "2026-02-28" });
    const annual = stz.observations.find((row) => row.localName === "EarningsPerShareDiluted" && row.numericValue === 9.61 && row.periodKind === "annual");
    const quarter = stz.observations.find((row) => row.localName === "EarningsPerShareDiluted" && row.numericValue === 1.16 && row.periodKind === "quarter");
    assert.equal(annual?.memberValues.includes("us-gaap:CommonClassAMember"), true);
    assert.equal(quarter?.periodEnd, "2026-02-28");
    assert.equal(reviewDilutedEpsCandidate(quarter!, "2026-02-28").status, "REJECTED");

    const kkr = parseFixture("filings/KKR-2025-12-31.htm", "KKR", { form: "10-K", reportDate: "2025-12-31" });
    const kkrEps = findFact(kkr.observations, "EarningsPerShareDiluted", 2.34, "us-gaap:CommonStockMember");
    assert.equal(kkrEps?.normalizedUnit, "USD/shares");
    assert.equal(kkrEps?.periodKind, "annual");

    const erie = parseFixture("filings/ERIE-2025-12-31.htm", "ERIE", { form: "10-K", reportDate: "2025-12-31" });
    assert.equal(findFact(erie.observations, "EarningsPerShareDiluted", 10.69, "us-gaap:CommonClassAMember")?.periodEnd, "2025-12-31");
    assert.equal(findFact(erie.observations, "EarningsPerShareDiluted", 1801, "us-gaap:CommonClassBMember")?.rawValue, "1,801");
    const erieFacts = readJson<{ facts: { "us-gaap"?: { EarningsPerShareDiluted?: { units?: { "USD/shares"?: Array<{ end: string; val: number }> } } } } }>(path.join(PHASE2, "companyfacts", "0000922621.json"));
    const erieLatest = [...(erieFacts.facts["us-gaap"]?.EarningsPerShareDiluted?.units?.["USD/shares"] ?? [])].sort((left, right) => left.end.localeCompare(right.end)).at(-1);
    assert.equal(erieLatest?.val, 491);
    assert.equal(erieLatest?.end, "2021-06-30");
  });

  it("preserves Airbnb, Ares, and Berkshire concept and class distinctions without synthesizing diluted EPS", () => {
    const abnb = parseFixture("filings/ABNB-2025-12-31.htm", "ABNB", { form: "10-K", reportDate: "2025-12-31" });
    assert.equal(abnb.observations.some((row) => row.localName === "EarningsPerShareDiluted"), false);
    const disclosed = findFact(abnb.observations, "IncomeLossFromContinuingOperationsPerDilutedShare", 4.03);
    assert.ok(disclosed);
    assert.equal(disclosed?.accountingStatus, "PENDING_ACCOUNTING_APPROVAL");
    assert.equal(reviewDilutedEpsCandidate(disclosed!, "2025-12-31").status, "REJECTED");

    const ares = parseFixture("filings/ARES-2025-12-31.htm", "ARES", { form: "10-K", reportDate: "2025-12-31" });
    const historical = ares.observations.find((row) => row.localName === "NetIncomeLossNetOfTaxPerOutstandingLimitedPartnershipUnitDiluted" && row.numericValue === 2.42);
    const current = ares.observations.find((row) => row.localName === "NetIncomeLossNetOfTaxPerOutstandingLimitedPartnershipUnitDiluted" && row.periodEnd === "2025-12-31");
    assert.equal(historical?.periodEnd, "2023-12-31");
    assert.equal(historical?.memberValues.includes("ares:ClassACommonStockAndNonVotingCommonStockMember"), true);
    assert.equal(current?.numericValue, 1.71);
    assert.equal(ares.observations.some((row) => row.memberValues.includes("us-gaap:CommonClassAMember")), true);
    assert.equal(reviewDilutedEpsCandidate(historical!, "2023-12-31").status, "REJECTED");

    const brk = parseFixture("filings/BRK-B-2025-12-31.htm", "BRK-B", { form: "10-K", reportDate: "2025-12-31" });
    assert.equal(brk.observations.some((row) => row.localName === "EarningsPerShareDiluted"), false);
    assert.equal(findFact(brk.observations, "EarningsPerShareBasic", 31.04, "brka:EquivalentClassBMember")?.numericValue, 31.04);
    assert.equal(findFact(brk.observations, "EarningsPerShareBasic", 46563, "brka:EquivalentClassAMember")?.rawValue, "46,563");
    assert.equal(synthesizeMissingDilutedEps(brk.observations).status, "REJECTED");
  });

  it("parses an issuer that is not on the diagnostic list", () => {
    const parsed = parseInlineXbrlFiling({
      html: readText(path.join(PHASE1, "filings", "HONA-2026-09-26.htm")),
      ticker: "HONA",
      extractedAt: EXTRACTED_AT,
      form: "10-Q",
      reportDate: "2026-09-26",
    });
    assert.equal(parsed.observations.some((row) => row.localName === "EarningsPerShareDiluted" && row.numericValue === 2.29 && row.periodKind === "quarter"), true);
    assert.equal(parsed.observations.some((row) => row.localName === "EarningsPerShareDiluted" && row.numericValue === 5.06 && row.periodKind === "year_to_date"), true);
  });
});

describe("Phase 2 reconciliation and negative selection guards", () => {
  it("classifies filing observations against Companyfacts without approving scores", () => {
    const visa = parseFixture("visa-10k-2026-09-30.htm", "V", { form: "10-K", reportDate: "2026-09-30", filingDate: "2026-11-05" });
    const identity = diagnosticIdentity("V");
    const candidates = reconcileFilingObservations({
      observations: visa.observations.filter((row) => row.localName === "EarningsPerShareDiluted" && row.numericValue === 12.32),
      companyfacts: readJson(path.join(PHASE2, "companyfacts", "0001403161.json")),
      identity,
    });
    assert.equal(candidates.every((row) => row.scoringEligible === false), true);
    assert.equal(candidates[0]?.classification, "COMPANYFACTS_DIMENSION_MISSING");

    const xom = parseFixture("filings/XOM-2025-12-31.htm", "XOM", { form: "10-K", reportDate: "2025-12-31", filingDate: "2026-02-18" });
    const xomCandidates = reconcileFilingObservations({
      observations: xom.observations.filter((row) => row.localName === "Revenues" && row.numericValue === 332238000000 && row.memberValues.length === 0 && row.periodKind === "annual"),
      companyfacts: readJson(path.join(PHASE2, "companyfacts", "0000034088.json")),
      identity: registrantIdentity("0000034088"),
    });
    assert.ok(["COMPANYFACTS_MATCH", "COMPANYFACTS_MISSING", "COMPANYFACTS_STALE"].includes(xomCandidates[0]?.classification ?? ""));

    const unverified = reconcileFilingObservations({
      observations: visa.observations.slice(0, 1),
      companyfacts: null,
      identity: unverifiedIdentity("ZZZZ", "1"),
    });
    assert.equal(unverified[0]?.classification, "IDENTITY_UNVERIFIED");
  });

  it("rejects wrong class, undimensioned class facts, wrong unit, basic EPS, weighted shares, and zero coercion", () => {
    const visa = diagnosticIdentity("V");
    assert.ok(visa);
    const parsed = parseFixture("visa-10k-2026-09-30.htm", "V");
    const undimensioned = parseInlineXbrlFiling({
      html: syntheticFiling(`<ix:nonFraction name="us-gaap:EarningsPerShareDiluted" contextRef="annual" unitRef="usdShare">12.32</ix:nonFraction>`),
      identity: visa,
      extractedAt: EXTRACTED_AT,
    }).observations[0];
    assert.equal(reviewListedClassObservation(visa, undimensioned).status, "REJECTED");
    const classA = findFact(parsed.observations, "EarningsPerShareDiluted", 12.32, "us-gaap:CommonClassAMember");
    assert.ok(classA);
    const wrongUnit = { ...classA, normalizedUnit: "shares" };
    assert.equal(reviewDilutedEpsCandidate(wrongUnit, "2026-09-30").status, "REJECTED");
    const basic = findFact(parsed.observations, "EarningsPerShareBasic", 9.74, "us-gaap:CommonClassAMember")
      ?? parsed.observations.find((row) => row.localName === "EarningsPerShareBasic" && row.memberValues.includes("us-gaap:CommonClassAMember"));
    assert.ok(basic);
    assert.equal(reviewDilutedEpsCandidate(basic, basic.periodEnd ?? "").status, "REJECTED");
    const weighted = parseInlineXbrlFiling({
      html: syntheticFiling(`<ix:nonFraction name="us-gaap:WeightedAverageNumberOfDilutedSharesOutstanding" contextRef="annual" unitRef="shares">10</ix:nonFraction>`),
      extractedAt: EXTRACTED_AT,
    }).observations[0];
    assert.equal(reviewPeriodEndShares(weighted).status, "REJECTED");
    const missing = parsed.observations.find((row) => row.rawValue === "—" && row.numericValue == null);
    assert.equal(numericOrZero(missing ?? null).status, "REJECTED");
    assert.equal(resolveSecurityIdentity("V", "1403161").validationStatus, "verified");
  });

  it("detects amendment conflicts and does not select the newest value automatically", () => {
    const original = parseInlineXbrlFiling({
      html: syntheticFiling(`<ix:nonFraction name="us-gaap:EarningsPerShareDiluted" contextRef="annual" unitRef="usdShare">2.60</ix:nonFraction>`),
      form: "10-K",
      extractedAt: EXTRACTED_AT,
    }).observations;
    const amendment = parseInlineXbrlFiling({
      html: syntheticFiling(`<ix:nonFraction name="us-gaap:EarningsPerShareDiluted" contextRef="annual" unitRef="usdShare">2.40</ix:nonFraction>`),
      form: "10-K/A",
      extractedAt: EXTRACTED_AT,
    }).observations;
    const conflicts = detectAmendmentConflict(original, amendment);
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0]?.original.numericValue, 2.6);
    assert.equal(conflicts[0]?.amendment.numericValue, 2.4);
  });

  it("does not introduce a second scoring pipeline", () => {
    const scoring = readText(path.join(process.cwd(), "src", "lib", "scoring-inputs.ts"));
    const metrics = readText(path.join(process.cwd(), "shadow", "sec", "metrics.ts"));
    assert.equal(scoring.includes("inline-xbrl-parser"), false);
    assert.equal(scoring.includes("companyfacts-reconciliation"), false);
    assert.equal(metrics.includes("inline-xbrl-parser"), false);
  });
});
