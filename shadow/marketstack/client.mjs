import { readFileSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
const ROOT = new URL(".", import.meta.url);
const CACHE = new URL("./cache/", ROOT);
const USAGE = new URL("./cache/usage.json", ROOT);

export function loadLocalEnv() {
  const path = new URL("../../.env.local", ROOT);
  const text = readFileSync(path, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z0-9_]+)=(.*)$/);
    if (!match || process.env[match[1]]) continue;
    process.env[match[1]] = match[2].trim().replace(/^"|"$/g, "");
  }
}

function key() {
  const value = process.env.MARKETSTACK_API_KEY;
  if (!value) throw new Error("MARKETSTACK_API_KEY is not set.");
  return value;
}

export function redact(text) {
  const secret = process.env.MARKETSTACK_API_KEY;
  return secret ? String(text).split(secret).join("[redacted]") : String(text);
}

function usage() {
  if (!existsSync(USAGE)) return { requests: 0, retries: 0, http: {}, quota: null };
  return JSON.parse(readFileSync(USAGE, "utf8"));
}

function saveUsage(record) {
  mkdirSync(CACHE, { recursive: true });
  writeFileSync(USAGE, JSON.stringify(record, null, 2));
}

function cachePath(path, params) {
  const hash = createHash("sha256").update(JSON.stringify({ path, params })).digest("hex").slice(0, 20);
  return new URL(`./cache/${hash}.json`, ROOT);
}

export function cached(path, params) {
  const file = cachePath(path, params);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8"));
}

const HOSTS = [
  process.env.MARKETSTACK_BASE,
  "https://api.apilayer.net/marketstack",
  "https://api.marketstack.com",
].filter(Boolean);

let chosenHost = null;

export async function marketstack(path, params, { fresh = false } = {}) {
  const stored = fresh ? null : cached(path, params);
  if (stored) return { ...stored, fromCache: true };

  const hosts = chosenHost ? [chosenHost] : [
    ["https://api.marketstack.com", "query"],
  ];
  let lastError = null;
  for (const [host, mode] of hosts) {
    try {
      const result = await request(host, path, params, mode);
      chosenHost = [host, mode];
      const file = cachePath(path, params);
      mkdirSync(CACHE, { recursive: true });
      writeFileSync(file, JSON.stringify({ ...result, host }));
      return { ...result, fromCache: false, host };
    } catch (error) {
      lastError = error;
      if (error.status === 422) throw error;
    }
  }
  throw lastError ?? new Error("Marketstack request failed.");
}

async function request(host, path, params, mode) {
  const url = new URL(`${host}${path}`);
  if (mode === "query") url.searchParams.set("access_key", key());
  for (const [name, value] of Object.entries(params)) {
    if (value != null && value !== "") url.searchParams.set(name, String(value));
  }
  const record = usage();
  let attempt = 0;
  while (attempt < 3) {
    attempt += 1;
    record.requests += 1;
    if (attempt > 1) record.retries += 1;
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    let response;
    try {
      response = await fetch(url, {
        headers: mode === "header" ? { apikey: key(), Accept: "application/json" } : { Accept: "application/json" },
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      console.log(`marketstack ${path} attempt ${attempt} network ${Date.now() - started}ms`);
      if (attempt === 3) {
        saveUsage(record);
        throw new Error(redact(error instanceof Error ? error.message : "network failure"));
      }
      await delay(400 * attempt * attempt);
      continue;
    }
    clearTimeout(timer);
    const quota = quotaHeaders(response.headers);
    if (quota) record.quota = quota;
    record.http[response.status] = (record.http[response.status] ?? 0) + 1;
    const text = await response.text();
    console.log(`marketstack ${host} ${mode} ${path} ${response.status} ${Date.now() - started}ms symbols=${params.symbols ? String(params.symbols).split(",").length : 0} quota=${quota ? JSON.stringify(quota) : "none"}`);
    if (response.status === 429 || response.status >= 500) {
      if (attempt === 3) {
        saveUsage(record);
        const error = new Error(`Marketstack returned ${response.status}.`);
        error.status = response.status;
        throw error;
      }
      await delay(400 * attempt * attempt);
      continue;
    }
    saveUsage(record);
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      const error = new Error(`Marketstack returned ${response.status} with a non-JSON body.`);
      error.status = response.status;
      throw error;
    }
    if (!response.ok || body.error) {
      const error = new Error(redact(body.error?.message || body.message || `Marketstack returned ${response.status}.`));
      error.status = response.status;
      throw error;
    }
    if (!body.pagination || !Array.isArray(body.data)) {
      throw new Error("Marketstack response did not include pagination and a data array.");
    }
    return { status: response.status, pagination: body.pagination, data: body.data, quota };
  }
  throw new Error("Marketstack request failed.");
}

function quotaHeaders(headers) {
  const found = {};
  for (const [name, value] of headers.entries()) {
    if (/quota|ratelimit|usage|remaining|apilayer/i.test(name) && !/key|auth/i.test(name)) found[name] = value;
  }
  return Object.keys(found).length ? found : null;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function tradingDate(value) {
  return typeof value === "string" ? value.slice(0, 10) : "";
}

export function asNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function validateBar(row) {
  return Boolean(row && typeof row.symbol === "string" && tradingDate(row.date) && asNumber(row.close) != null && asNumber(row.close) > 0);
}
