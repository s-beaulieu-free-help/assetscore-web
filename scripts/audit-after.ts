import { readFileSync } from "node:fs";
import { requireAdmin } from "./ingest-db.ts";

async function allDecisions(db: ReturnType<typeof requireAdmin>) {
  const rows: Array<Record<string, unknown>> = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from("normalization_decisions").select("id,ticker,published_date,effective_date,factor,action,reason,observed_jump,normalization_version,decided_at,raw_bar_date,validation_result").order("id").range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

async function count(db: ReturnType<typeof requireAdmin>, table: string, ticker?: string) {
  let query = db.from(table).select("ticker", { head: true, count: "exact" });
  if (ticker) query = query.eq("ticker", ticker);
  const { count: total, error } = await query;
  if (error) throw new Error(`${table}: ${error.message}`);
  return total;
}

async function main() {
  const db = requireAdmin();
  const before = JSON.parse(readFileSync("shadow/marketstack/cache/audit-before.json", "utf8")) as Array<Record<string, unknown>>;
  const rows = await allDecisions(db);
  const current = new Map(rows.map((row) => [String(row.id), row]));
  let unchanged = 0;
  let changed = 0;
  const changedIds: string[] = [];
  for (const prior of before) {
    const now = current.get(String(prior.id));
    if (!now) {
      changed += 1;
      changedIds.push(`missing ${prior.id}`);
      continue;
    }
    const same = ["ticker", "published_date", "effective_date", "factor", "action", "reason", "observed_jump", "normalization_version", "decided_at", "raw_bar_date", "validation_result"].every((key) => String(now[key] ?? "") === String(prior[key] ?? ""));
    if (same) unchanged += 1;
    else {
      changed += 1;
      if (changedIds.length < 5) changedIds.push(String(prior.id));
    }
  }
  const byVersion: Record<string, number> = {};
  const byResult: Record<string, number> = {};
  let newRows = 0;
  let newMissingDate = 0;
  let newMissingResult = 0;
  const beforeIds = new Set(before.map((row) => String(row.id)));
  for (const row of rows) {
    const version = String(row.normalization_version);
    byVersion[version] = (byVersion[version] ?? 0) + 1;
    const result = String(row.validation_result ?? "null");
    byResult[`${version}:${result}`] = (byResult[`${version}:${result}`] ?? 0) + 1;
    if (!beforeIds.has(String(row.id))) {
      newRows += 1;
      if (row.raw_bar_date == null) newMissingDate += 1;
      if (row.validation_result == null) newMissingResult += 1;
    }
  }
  const probe = await db.from("raw_price_bars").delete().eq("ticker", "ZZTEST");
  const runs = await db.from("ingestion_runs").select("id,job,mode,status,symbols_seen,symbols_written,api_requests,detail,started_at,finished_at").order("id", { ascending: false }).limit(4);
  const bar = await db.from("normalized_price_bars").select("ticker,trading_date,normalization_version").eq("ticker", "AAPL").order("trading_date", { ascending: false }).limit(1);
  console.log(JSON.stringify({
    previous: before.length,
    current: rows.length,
    unchangedPrevious: unchanged,
    changedPrevious: changed,
    changedIds,
    newRows,
    newMissingDate,
    newMissingResult,
    byVersion,
    byResult,
    deleteProbe: probe.error ? `${probe.error.code} ${probe.error.message}` : "delete permitted",
    zztestRaw: await count(db, "raw_price_bars", "ZZTEST"),
    zztestLatest: await count(db, "latest_prices", "ZZTEST"),
    zztestNormalized: await count(db, "normalized_price_bars", "ZZTEST"),
    rawRows: await count(db, "raw_price_bars"),
    normalizedRows: await count(db, "normalized_price_bars"),
    latestRows: await count(db, "latest_prices"),
    latestBar: bar.data?.[0] ?? bar.error?.message,
    runs: runs.data ?? runs.error?.message,
  }, null, 2));
}

main();
