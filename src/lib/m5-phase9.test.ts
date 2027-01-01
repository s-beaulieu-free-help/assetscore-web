import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { FilingDocumentCache } from "./filing-document-cache";
import { FilingParseCache, refreshCanonicalFundamentals } from "./filing-acquisition";
import { canonicalMetricBundle } from "./on-demand-sec";
import { createSecRequestPolicy } from "./sec-request-policy";
import { companyfactsCikMatchesIssuer } from "./security-identity";
import { financialScoringInputs } from "./scoring-inputs";

const PHASE3 = path.join(process.cwd(), "src", "lib", "fixtures", "m5-phase3");
const AUDIT_CACHE = "C:\\Users\\Admin\\assetscore-x533-prod-integrate\\.audit-sec\\companyfacts";
const RETRIEVED = "2026-12-26T00:00:00.000Z";

function companyfacts(cik: string) {
  const local = [
    path.join(PHASE3, "companyfacts", `${cik}.json`),
    path.join(AUDIT_CACHE, `${cik}.json`),
  ].find((file) => existsSync(file));
  return local ? JSON.parse(readFileSync(local, "utf8")) : null;
}

describe("Phase 9 offline identity fail-closed checks", () => {
  it("rejects a Companyfacts payload whose CIK is missing or belongs to another issuer", () => {
    assert.equal(companyfactsCikMatchesIssuer({ cik: "0000066740" }, "0000066740"), true);
    assert.equal(companyfactsCikMatchesIssuer({ cik: "0000018230" }, "0000066740"), false);
    assert.equal(companyfactsCikMatchesIssuer({ facts: {} }, "0000066740"), false);
    assert.equal(companyfactsCikMatchesIssuer(null, "0000066740"), false);

    const facts = companyfacts("0000066740") as { cik?: string | number };
    assert.ok(facts);
    const missingCik = { ...facts, cik: undefined };
    const bundle = canonicalMetricBundle(
      "MMM",
      missingCik,
      { ticker: "MMM", cik: "0000066740", name: "3M CO", sector: null, industry: null, eligibleUs: true },
      RETRIEVED,
    );
    assert.equal(bundle.reconciliation.find((row) => row.metric === "annual_revenue")?.status, "CONFLICTING");
    assert.equal(financialScoringInputs("MMM", bundle.rows, { coverageGates: false, reconciliation: bundle.reconciliation }).revenue, null);
  });

  it("stops filing acquisition when Companyfacts CIK does not match the refresh issuer", async () => {
    const facts = companyfacts("0000018230");
    assert.ok(facts);
    const root = mkdtempSync(path.join(tmpdir(), "m5-phase9-"));
    let downloads = 0;
    const policy = createSecRequestPolicy({
      userAgent: "AssetScore test",
      minIntervalMs: 0,
      sleep: async () => undefined,
      transport: async () => {
        downloads += 1;
        return { status: 500, body: "should not be requested" };
      },
    });
    try {
      const result = await refreshCanonicalFundamentals({
        ticker: "MMM",
        identity: { ticker: "MMM", cik: "0000066740", name: "3M CO", sector: null, industry: null, eligibleUs: true },
        companyfacts: facts,
        retrievedAt: RETRIEVED,
        submissions: {
          cik: "0000066740",
          filings: { recent: { accessionNumber: ["mmm-annual"], form: ["10-K"], filingDate: ["2026-02-03"], reportDate: ["2025-12-31"], primaryDocument: ["mmm.htm"], isInlineXBRL: [1] } },
        },
        cache: new FilingDocumentCache(root, policy),
        parseCache: new FilingParseCache(),
      });
      assert.equal(result.outcome, "filing_observation_rejected");
      assert.match(result.reason, /Companyfacts CIK does not match/);
      assert.equal(result.downloads, 0);
      assert.equal(downloads, 0);
      assert.equal(result.reconciliation.find((row) => row.metric === "annual_revenue")?.status, "CONFLICTING");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
