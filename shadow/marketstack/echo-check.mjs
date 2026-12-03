import { readFileSync } from "node:fs";
import { loadLocalEnv } from "./client.mjs";

loadLocalEnv();
function parse(text) {
  const rows = [];
  for (const line of text.trim().split(/\n/)) {
    const cells = [];
    let current = "";
    let quoted = false;
    for (const char of line) {
      if (char === '"') quoted = !quoted;
      else if (char === "," && !quoted) {
        cells.push(current);
        current = "";
      } else current += char;
    }
    cells.push(current);
    rows.push(cells);
  }
  return rows;
}
const rows = parse(readFileSync(new URL("./reports/universe-coverage.csv", import.meta.url), "utf8")).slice(1);
const odd = rows.filter((row) => row[3] !== "2026-12-02" || row[5] !== "USD" || !["XNYS", "XNAS"].includes(row[6]));
console.log(odd.map((row) => row.slice(0, 8).join(" | ")).join("\n"));

const url = new URL("https://api.marketstack.com/v2/tickers/ECHO");
url.searchParams.set("access_key", process.env.MARKETSTACK_API_KEY);
const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
const text = await response.text();
const body = JSON.parse(text);
console.log(JSON.stringify({ status: response.status, usage: response.headers.get("x-increment-usage"), remaining: response.headers.get("x-quota-remaining"), keys: Object.keys(body), message: body.error?.message ?? body.message ?? null }));
