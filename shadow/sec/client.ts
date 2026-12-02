import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const ROOT = path.join(process.cwd(), "shadow", "sec", "cache");
const USER_AGENT = "AssetScore shadow research (https://assetscore.net)";
const MIN_INTERVAL_MS = 200;

let lastRequest = 0;

async function pause() {
  const wait = MIN_INTERVAL_MS - (Date.now() - lastRequest);
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastRequest = Date.now();
}

export async function secJson<T>(url: string, cacheName: string): Promise<{ data: T; fromCache: boolean }> {
  const file = path.join(ROOT, cacheName);
  await mkdir(path.dirname(file), { recursive: true });
  if (process.env.SEC_REFRESH !== "1") {
    try {
      const cached = await readFile(file, "utf8");
      return { data: JSON.parse(cached) as T, fromCache: true };
    } catch {
      // A missing cache is fetched below. A failed fetch must not delete this file.
    }
  }
  let lastError = "request failed";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await pause();
    try {
      const response = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
        signal: AbortSignal.timeout(90_000),
      });
      if (response.status === 429 || response.status >= 500) {
        lastError = `${response.status} ${url}`;
        await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
        continue;
      }
      if (!response.ok) throw new Error(`${response.status} ${url}`);
      const text = await response.text();
      await writeFile(file, text);
      return { data: JSON.parse(text) as T, fromCache: false };
    } catch (error) {
      lastError = error instanceof Error ? error.message : "request failed";
      await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
    }
  }
  try {
    const cached = await readFile(file, "utf8");
    return { data: JSON.parse(cached) as T, fromCache: true };
  } catch {
    throw new Error(lastError);
  }
}
