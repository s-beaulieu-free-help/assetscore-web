import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { NORMALIZATION_VERSION, normalizeBars, planAdjustments, type RawBar, type SplitEvent } from "../src/lib/corporate-actions.ts";
import { nextAuditVersion } from "../src/lib/data-eligibility.ts";
import { accountedMarketstackPage } from "../src/lib/marketstack-accounted.ts";

async function marketstackPage<T>(path: string, params: Record<string, string | number>) {
  return accountedMarketstackPage<T>("curated", path, params);
}
import { assertScheduledTicker } from "../src/lib/universe-population.ts";
import { finishRun, insertChunks, requireAdmin, startRun, writeChunks } from "./ingest-db.ts";

type Held = RawBar & { retrievedAt: string; currency: string | null; exchange: string | null };
type CachedSplit = SplitEvent & { retrievedAt: string };

const CACHE = path.join(process.cwd(), "shadow", "marketstack", "cache");
const CHECKPOINT = path.join(CACHE, "ingest-market.json");
const FROM = "2016-12-01";

function today() {
  return new Date().toISOString().slice(0, 10);
}

function checkpoint() {
  if (!existsSync(CHECKPOINT)) return new Set<string>();
  const parsed = JSON.parse(readFileSync(CHECKPOINT, "utf8")) as { done?: string[] };
  return new Set(parsed.done ?? []);
}

function saveCheckpoint(done: Set<string>) {
  writeFileSync(CHECKPOINT, JSON.stringify({ done: [...done] }));
}

function universe() {
  const dataset = JSON.parse(readFileSync(path.join(process.cwd(), "src", "data", "top-rated.json"), "utf8")) as { universe: { symbol: string }[] };
  return dataset.universe.map((row) => assertScheduledTicker(row.symbol.toUpperCase()));
}

function takeNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readCache() {
  const bars = new Map<string, Map<string, Held>>();
  const splits = new Map<string, Map<string, CachedSplit>>();
  const files = readdirSync(CACHE).filter((name) => name.endsWith(".json") && !name.startsWith("fmp-") && name !== "usage.json" && name !== "ingest-market.json");
  for (const name of files) {
    const full = path.join(CACHE, name);
    const retrievedAt = statSync(full).mtime.toISOString();
    let body: { data?: unknown[] };
    try {
      body = JSON.parse(readFileSync(full, "utf8")) as { data?: unknown[] };
    } catch {
      continue;
    }
    if (!Array.isArray(body.data) || !body.data.length) continue;
    for (const item of body.data) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const symbol = typeof row.symbol === "string" ? row.symbol.toUpperCase() : "";
      const date = typeof row.date === "string" ? row.date.slice(0, 10) : "";
      if (!symbol || !date) continue;
      const close = takeNumber(row.close);
      if (close != null && close > 0) {
        const existing = bars.get(symbol) ?? new Map<string, Held>();
        const prior = existing.get(date);
        if (!prior || prior.retrievedAt <= retrievedAt) {
          existing.set(date, {
            date,
            open: takeNumber(row.open),
            high: takeNumber(row.high),
            low: takeNumber(row.low),
            close,
            volume: takeNumber(row.volume),
            retrievedAt,
            currency: typeof row.price_currency === "string" ? row.price_currency : null,
            exchange: typeof row.exchange_code === "string" ? row.exchange_code : null,
          });
        }
        bars.set(symbol, existing);
      } else if (takeNumber(row.split_factor) != null && row.close == null) {
        const factor = takeNumber(row.split_factor) as number;
        const existing = splits.get(symbol) ?? new Map<string, CachedSplit>();
        const key = `${date}:${factor}`;
        const prior = existing.get(key);
        if (!prior || prior.retrievedAt <= retrievedAt) existing.set(key, { symbol, date, factor, retrievedAt });
        splits.set(symbol, existing);
      }
    }
  }
  return { bars, splits };
}

async function fetchMissing(symbol: string, requests: { count: number }) {
  const bars = new Map<string, Held>();
  const events: SplitEvent[] = [];
  const retrievedAt = new Date().toISOString();
  let offset = 0;
  let total = 0;
  do {
    const page = await marketstackPage<Record<string, unknown>>("/v2/eod", { symbols: symbol, date_from: FROM, date_to: today(), sort: "ASC", limit: 1000, offset });
    requests.count += 1;
    total = page.pagination.total;
    if (!page.data.length) break;
    for (const row of page.data) {
      const close = takeNumber(row.close);
      const date = typeof row.date === "string" ? row.date.slice(0, 10) : "";
      if (!date || close == null || close <= 0) continue;
      bars.set(date, {
        date,
        open: takeNumber(row.open),
        high: takeNumber(row.high),
        low: takeNumber(row.low),
        close,
        volume: takeNumber(row.volume),
        retrievedAt,
        currency: typeof row.price_currency === "string" ? row.price_currency : null,
        exchange: typeof row.exchange_code === "string" ? row.exchange_code : null,
      });
    }
    offset += page.pagination.count;
    if (!page.pagination.count) break;
  } while (offset < total && offset < 20000);
  const splits = await marketstackPage<Record<string, unknown>>("/v2/splits", { symbols: symbol, date_from: FROM, sort: "ASC", limit: 1000, offset: 0 });
  requests.count += 1;
  for (const row of splits.data) {
    const factor = takeNumber(row.split_factor);
    const date = typeof row.date === "string" ? row.date.slice(0, 10) : "";
    if (factor == null || !date) continue;
    events.push({ symbol, date, factor });
  }
  return { bars, events };
}

function limitArg() {
  const flag = process.argv.find((item) => item.startsWith("--limit="));
  if (!flag) return null;
  const value = Number(flag.slice("--limit=".length));
  return Number.isInteger(value) && value > 0 ? value : null;
}

async function main() {
  const mode = process.argv.includes("--incremental") ? "incremental" : "backfill";
  const refresh = process.argv.includes("--refresh");
  const limit = limitArg();
  const db = requireAdmin();
  const { error: ready } = await db.from("raw_price_bars").select("ticker").limit(1);
  if (ready) throw new Error(`raw_price_bars: ${ready.message}. Apply the validated-data migration before ingesting.`);
  const runId = await startRun(db, "marketstack", mode);
  const symbols = limit ? universe().slice(0, limit) : universe();
  const done = refresh ? new Set<string>() : checkpoint();
  const requests = { count: 0 };
  let written = 0;
  const failures: string[] = [];
  try {
    if (mode === "incremental") {
      written = await incremental(db, symbols, requests, failures);
    } else {
      const cached = readCache();
      for (const symbol of symbols) {
        if (done.has(symbol)) continue;
        try {
          let held = cached.bars.get(symbol) ?? new Map<string, Held>();
          let events = [...(cached.splits.get(symbol)?.values() ?? [])];
          if (!held.size) {
            const fetched = await fetchMissing(symbol, requests);
            held = fetched.bars;
            events = fetched.events;
          }
          if (!held.size) {
            failures.push(`${symbol}: no positive close`);
            done.add(symbol);
            saveCheckpoint(done);
            continue;
          }
          await storeSymbol(db, symbol, [...held.values()], events);
          written += 1;
          done.add(symbol);
          saveCheckpoint(done);
          if (written % 25 === 0) console.log(`stored ${written} price histories`);
        } catch (error) {
          failures.push(`${symbol}: ${error instanceof Error ? error.message : "failed"}`);
        }
      }
    }
    const status = failures.length ? "completed-with-gaps" : "completed";
    await finishRun(db, runId, status, symbols.length, written, requests.count, failures.slice(0, 40).join(" | "));
    console.log(`marketstack ${mode}: wrote ${written} of ${symbols.length}, api requests ${requests.count}, gaps ${failures.length}`);
    // Partial refreshes must not look like full success when too few symbols were written.
    if (symbols.length > 0 && written / symbols.length < 0.85) process.exitCode = 1;
    if (failures.length > Math.max(5, Math.floor(symbols.length * 0.15))) process.exitCode = 1;
  } catch (error) {
    await finishRun(db, runId, "failed", symbols.length, written, requests.count, error instanceof Error ? error.message : "failed");
    throw error;
  }
}

async function storeSymbol(db: ReturnType<typeof requireAdmin>, symbol: string, held: Held[], events: SplitEvent[]) {
  const bars = held.sort((left, right) => left.date.localeCompare(right.date));
  const uniqueEvents = [...new Map(events.map((event) => [`${event.date}:${event.factor}`, event])).values()];
  const decisions = planAdjustments(bars, uniqueEvents);
  const normalized = normalizeBars(bars, decisions);
  const retrievedAt = held.reduce((latest, bar) => bar.retrievedAt > latest ? bar.retrievedAt : latest, held[0].retrievedAt);
  await writeChunks(db, "raw_price_bars", bars.map((bar) => ({
    ticker: symbol,
    trading_date: bar.date,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
    currency: bar.currency,
    exchange: bar.exchange,
    source: "marketstack",
    retrieved_at: bar.retrievedAt,
    validation_status: "valid",
  })), "ticker,trading_date,source");
  await writeChunks(db, "normalized_price_bars", normalized.filter((bar) => bar.close > 0).map((bar) => ({
    ticker: symbol,
    trading_date: bar.date,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    split_factor: bar.factor,
    normalization_version: NORMALIZATION_VERSION,
    source: "marketstack",
    retrieved_at: retrievedAt,
    validation_status: "valid",
  })), "ticker,trading_date,normalization_version");
  const actionRows = uniqueEvents.filter((event) => event.factor != null).map((event) => ({
    ticker: symbol,
    action_date: event.date,
    factor: event.factor,
    source: "marketstack",
    retrieved_at: retrievedAt,
  }));
  await writeChunks(db, "corporate_actions", actionRows, "ticker,action_date,source");
  const { data: priorVersions, error: versionError } = await db.from("normalization_decisions").select("normalization_version").eq("ticker", symbol);
  if (versionError) throw new Error(`normalization_decisions: ${versionError.message}`);
  const usedVersions = new Set((priorVersions ?? []).map((row) => String(row.normalization_version)));
  const version = nextAuditVersion([...usedVersions]);
  await insertChunks(db, "normalization_decisions", decisions.map((decision) => ({
    ticker: symbol,
    published_date: decision.publishedDate,
    effective_date: decision.effectiveDate || null,
    raw_bar_date: decision.effectiveDate || null,
    factor: decision.factor,
    action: decision.action,
    reason: decision.reason,
    observed_jump: decision.observedJump,
    validation_result: decision.action === "apply" || decision.action === "already-reflected" ? "accepted" : "rejected",
    normalization_version: version,
    decided_at: retrievedAt,
  })));
  const latest = normalized.at(-1);
  const rawLatest = bars.at(-1);
  if (!latest || !rawLatest || latest.close <= 0) return;
  const { data: existing, error: readError } = await db.from("latest_prices").select("retrieved_at,validation_status").eq("ticker", symbol).maybeSingle();
  if (readError) throw new Error(`latest_prices: ${readError.message}`);
  if (existing?.validation_status === "valid" && existing.retrieved_at > rawLatest.retrievedAt) return;
  const { error } = await db.from("latest_prices").upsert({
    ticker: symbol,
    trading_date: latest.date,
    close: latest.close,
    currency: rawLatest.currency,
    exchange: rawLatest.exchange,
    retrieved_at: rawLatest.retrievedAt,
    validation_status: "valid",
  }, { onConflict: "ticker" });
  if (error) throw new Error(`latest_prices: ${error.message}`);
}

async function incremental(db: ReturnType<typeof requireAdmin>, symbols: string[], requests: { count: number }, failures: string[]) {
  let written = 0;
  for (let index = 0; index < symbols.length; index += 100) {
    const batch = symbols.slice(index, index + 100);
    let page: { data: Record<string, unknown>[] };
    try {
      page = await marketstackPage<Record<string, unknown>>("/v2/eod/latest", { symbols: batch.join(",") });
      requests.count += 1;
    } catch (error) {
      failures.push(`${batch[0]} batch: ${error instanceof Error ? error.message : "failed"}`);
      continue;
    }
    if (!page.data.length) {
      failures.push(`${batch.join(",")}: empty latest response`);
      continue;
    }
    for (const row of page.data) {
      const symbol = typeof row.symbol === "string" ? row.symbol.toUpperCase() : "";
      const close = takeNumber(row.close);
      const date = typeof row.date === "string" ? row.date.slice(0, 10) : "";
      if (!symbol || !date || close == null || close <= 0) {
        if (symbol) failures.push(`${symbol}: latest close was empty`);
        continue;
      }
      const retrievedAt = new Date().toISOString();
      const { error } = await db.from("latest_prices").upsert({
        ticker: symbol,
        trading_date: date,
        close,
        currency: typeof row.price_currency === "string" ? row.price_currency : null,
        exchange: typeof row.exchange_code === "string" ? row.exchange_code : null,
        retrieved_at: retrievedAt,
        validation_status: "valid",
      }, { onConflict: "ticker" });
      if (error) {
        failures.push(`${symbol}: ${error.message}`);
        continue;
      }
      const { data: prior } = await db.from("normalization_decisions").select("action,factor,effective_date").eq("ticker", symbol).eq("normalization_version", "1");
      const factor = (prior ?? []).filter((decision) => decision.action === "apply" && decision.factor != null && decision.effective_date && date < decision.effective_date).reduce((product, decision) => product * Number(decision.factor), 1);
      const bar = {
        ticker: symbol,
        trading_date: date,
        open: takeNumber(row.open) == null ? null : (takeNumber(row.open) as number) / factor,
        high: takeNumber(row.high) == null ? null : (takeNumber(row.high) as number) / factor,
        low: takeNumber(row.low) == null ? null : (takeNumber(row.low) as number) / factor,
        close: close / factor,
        source: "marketstack",
        retrieved_at: retrievedAt,
        validation_status: "valid",
      };
      await writeChunks(db, "raw_price_bars", [{ ...bar, open: takeNumber(row.open), high: takeNumber(row.high), low: takeNumber(row.low), close, volume: takeNumber(row.volume), currency: typeof row.price_currency === "string" ? row.price_currency : null, exchange: typeof row.exchange_code === "string" ? row.exchange_code : null }], "ticker,trading_date,source");
      await writeChunks(db, "normalized_price_bars", [{ ...bar, split_factor: factor, normalization_version: "1" }], "ticker,trading_date,normalization_version");
      written += 1;
    }
  }
  return written;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "ingestion failed");
  process.exitCode = 1;
});
