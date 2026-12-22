import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { INDEX_LISTS, loadIndexMembers, membersFromDataset, requestConstituents, validateConstituents, type IndexList } from "./index-constituents";

const dow = INDEX_LISTS.find((list) => list.id === "dow") as IndexList;

function members(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    symbol: `D${String(index).padStart(2, "0")}`,
    name: `Company ${index}`,
  }));
}

function cached(count: number) {
  return JSON.stringify({
    universe: members(count).map((member) => ({ ...member, indexes: ["dow"] })),
  });
}

describe("index constituents", () => {
  it("does not retrieve live membership from FMP", async () => {
    await assert.rejects(
      () =>
        requestConstituents({
          endpoint: dow.endpoint,
          apiKey: "test-key",
          fetchImpl: async () => {
            throw new Error("FMP fetch must not run");
          },
        }),
      /retired/,
    );
  });

  it("rejects an empty, duplicate, or invalid constituent list", () => {
    assert.throws(() => validateConstituents([], dow), /outside 25-35/);
    assert.throws(() => validateConstituents({ error: "nope" }, dow), /was not a list/);
    assert.throws(
      () => validateConstituents([...members(29), { symbol: "D00", name: "Again" }], dow),
      /duplicate ticker/,
    );
    assert.throws(
      () => validateConstituents([...members(29), { symbol: "not a ticker", name: "Bad" }], dow),
      /invalid ticker/,
    );
  });

  it("keeps membership when the scored universe is missing a constituent", () => {
    const raw = JSON.stringify({
      universe: members(29).map((member) => ({ ...member, indexes: ["dow"] })),
      membership: members(30).map((member) => ({ ...member, indexes: ["dow"] })),
    });
    const loaded = membersFromDataset(raw, dow);
    assert.equal(loaded.length, 30);
    assert.equal(loaded.some((member) => member.symbol === "D29"), true);
  });

  it("loads membership from the last-known-good dataset", async () => {
    const loaded = await loadIndexMembers({
      list: dow,
      cachedRaw: cached(30),
    });
    assert.equal(loaded.source, "last-known-good cache");
    assert.equal(loaded.members.length, 30);
    assert.equal(loaded.members[0]?.symbol, "D00");
  });

  it("stops when the stored list is missing or invalid", async () => {
    await assert.rejects(
      loadIndexMembers({
        list: dow,
        cachedRaw: cached(2),
      }),
      /outside 25-35[\s\S]*left in place/,
    );
    await assert.rejects(
      loadIndexMembers({
        list: dow,
        cachedRaw: null,
      }),
      /No last-known-good dataset is stored[\s\S]*left in place/,
    );
  });
});
