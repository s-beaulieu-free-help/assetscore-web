import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { INDEX_LISTS, loadIndexMembers, requestConstituents, validateConstituents, type IndexList } from "./index-constituents";

const dow = INDEX_LISTS.find((list) => list.id === "dow") as IndexList;

function response(body: unknown, status: number, headers: Record<string, string> = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
}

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
  it("retries an HTTP 429 and then accepts the list", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const rows = await requestConstituents({
      endpoint: dow.endpoint,
      apiKey: "test-key",
      timeoutMs: 50,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl: async (url, init) => {
        calls += 1;
        assert.equal(url, "https://financialmodelingprep.com/stable/dowjones-constituent");
        assert.equal(new URL(url).searchParams.get("apikey"), null);
        assert.equal((init.headers as { apikey: string }).apikey, "test-key");
        if (calls === 1) return response("slow", 429, { "retry-after": "3" });
        return response(members(30), 200);
      },
    });
    assert.equal(calls, 2);
    assert.deepEqual(sleeps, [3000]);
    assert.equal(Array.isArray(rows) && rows.length, 30);
  });

  it("backs off exponentially after temporary server failures", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    await requestConstituents({
      endpoint: dow.endpoint,
      apiKey: "test-key",
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl: async () => {
        calls += 1;
        if (calls < 3) return response("busy", 503);
        return response(members(30), 200);
      },
    });
    assert.equal(calls, 3);
    assert.deepEqual(sleeps, [1000, 2000]);
  });

  it("retries a timed-out request", async () => {
    let calls = 0;
    const rows = await requestConstituents({
      endpoint: dow.endpoint,
      apiKey: "test-key",
      timeoutMs: 20,
      sleep: async () => {},
      fetchImpl: (_url, init) => {
        calls += 1;
        if (calls === 1) {
          return new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            });
          });
        }
        return Promise.resolve(response(members(30), 200));
      },
    });
    assert.equal(calls, 2);
    assert.equal(Array.isArray(rows) && rows.length, 30);
  });

  it("does not retry a plan restriction", async () => {
    let calls = 0;
    await assert.rejects(
      requestConstituents({
        endpoint: dow.endpoint,
        apiKey: "secret-key",
        sleep: async () => {
          throw new Error("should not sleep");
        },
        fetchImpl: async () => {
          calls += 1;
          return response("Restricted Endpoint", 402);
        },
      }),
      /dowjones-constituent returned 402/,
    );
    assert.equal(calls, 1);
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

  it("uses the last-known-good list when the response is incomplete", async () => {
    const loaded = await loadIndexMembers({
      list: dow,
      apiKey: "test-key",
      cachedRaw: cached(30),
      sleep: async () => {},
      fetchImpl: async () => response([{ symbol: "AAPL", name: "Apple" }], 200),
    });
    assert.equal(loaded.source, "last-known-good cache");
    assert.match(loaded.detail ?? "", /outside 25-35/);
    assert.equal(loaded.members.length, 30);
    assert.equal(loaded.members[0]?.symbol, "D00");
  });

  it("uses the stored list when every retry stays rate limited", async () => {
    let calls = 0;
    const loaded = await loadIndexMembers({
      list: dow,
      apiKey: "test-key",
      cachedRaw: cached(30),
      sleep: async () => {},
      fetchImpl: async () => {
        calls += 1;
        return response("slow", 429);
      },
    });
    assert.equal(calls, 4);
    assert.equal(loaded.source, "last-known-good cache");
    assert.match(loaded.detail ?? "", /returned 429/);
    assert.equal(loaded.members.length, 30);
  });

  it("stops when the request and the stored list both fail", async () => {
    await assert.rejects(
      loadIndexMembers({
        list: dow,
        apiKey: "test-key",
        cachedRaw: cached(2),
        sleep: async () => {},
        fetchImpl: async () => response("Restricted Endpoint", 402),
      }),
      /returned 402[\s\S]*outside 25-35[\s\S]*left in place/,
    );
    await assert.rejects(
      loadIndexMembers({
        list: dow,
        apiKey: "test-key",
        cachedRaw: null,
        sleep: async () => {},
        fetchImpl: async () => response([], 200),
      }),
      /No last-known-good dataset is stored[\s\S]*left in place/,
    );
  });

  it("keeps a complete primary list", async () => {
    const loaded = await loadIndexMembers({
      list: dow,
      apiKey: "test-key",
      cachedRaw: null,
      fetchImpl: async (url) => {
        assert.equal(url, "https://financialmodelingprep.com/stable/dowjones-constituent");
        return response(members(30), 200);
      },
    });
    assert.equal(loaded.source, dow.endpoint);
    assert.equal(loaded.detail, null);
    assert.equal(loaded.members.length, 30);
  });
});
