import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { datasetFromPublished } from "./screener";
import { GICS_SECTORS, gicsSector, preservePublishedSectors, rankSectors } from "./sectors";

describe("sector rankings", () => {
  it("maps the provider sector labels onto the eleven GICS sectors and leaves unknown labels out", () => {
    const labels = [
      "Technology",
      "Healthcare",
      "Financial Services",
      "Energy",
      "Industrials",
      "Consumer Cyclical",
      "Consumer Defensive",
      "Communication Services",
      "Basic Materials",
      "Real Estate",
      "Utilities",
    ];
    assert.deepEqual(labels.map((label) => gicsSector(label)?.name), GICS_SECTORS.map((sector) => sector.name));
    assert.equal(gicsSector("Information Technology")?.slug, "information-technology");
    assert.equal(gicsSector("  health care ")?.name, "Health Care");
    assert.equal(gicsSector(null), null);
    assert.equal(gicsSector("  "), null);
    assert.equal(gicsSector("Conglomerate"), null);
  });

  it("ranks the published universe by the existing AssetScore and keeps the top 20", () => {
    const rows = [
      { symbol: "LOW", name: "Low", score: 40, band: "Weak", sector: "Technology", indexes: [] },
      { symbol: "OUT", name: "Outside the indexes", score: 91, band: "Exceptional", sector: "Technology", indexes: [] },
      { symbol: "SP", name: "Index member", score: 80, band: "Strong", sector: "Information Technology", indexes: ["sp500"] },
      { symbol: "BANK", name: "Bank", score: 88, band: "Strong", sector: "Financial Services", indexes: ["dow"] },
      { symbol: "NONE", name: "Unclassified", score: 99, band: "Exceptional", sector: null, indexes: ["sp500"] },
      { symbol: "ODD", name: "Unknown sector", score: 99, band: "Exceptional", sector: "Conglomerate", indexes: ["nasdaq100"] },
    ];
    for (let index = 0; index < 20; index += 1) {
      rows.push({ symbol: `T${index.toString().padStart(2, "0")}`, name: `Tech ${index}`, score: 50 + index, band: "Mixed", sector: "Technology", indexes: ["nasdaq100"] });
    }
    const before = rows.map((row) => row.score);
    const ranked = rankSectors(rows);
    assert.deepEqual(rows.map((row) => row.score), before);
    const technology = ranked.find((sector) => sector.slug === "information-technology");
    assert.equal(technology?.eligible, 23);
    assert.equal(technology?.entries.length, 20);
    assert.equal(technology?.entries[0]?.symbol, "OUT");
    assert.equal(technology?.entries.some((entry) => entry.symbol === "LOW"), false);
    assert.equal(ranked.find((sector) => sector.slug === "financials")?.entries[0]?.symbol, "BANK");
    assert.equal(ranked.every((sector) => sector.entries.every((entry) => entry.symbol !== "NONE" && entry.symbol !== "ODD")), true);
  });

  it("reads the sector stored on a published company", () => {
    const dataset = datasetFromPublished({
      universe: [{
        symbol: "AVGO",
        name: "Broadcom",
        score: 70,
        band: "Solid",
        indexes: ["nasdaq100"],
        sector: "Technology",
        methodologyVersion: "5",
        value: 70,
        growth: 70,
        quality: 70,
        health: 70,
        momentum: 70,
      }],
    });
    assert.equal(dataset.rows[0]?.sector, "Technology");
    assert.equal(rankSectors(dataset.rows)[0]?.entries[0]?.symbol, "AVGO");
  });

  it("keeps the last sector rankings when a refresh produces none", () => {
    const previous = [{ entries: [{ symbol: "AVGO" }] }];
    assert.equal(preservePublishedSectors(previous, [{ entries: [] }]), previous);
    const next = [{ entries: [{ symbol: "MU" }] }];
    assert.equal(preservePublishedSectors(previous, next), next);
  });
});
