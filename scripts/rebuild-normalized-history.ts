/**
 * Rebuilds normalization decisions and version-1 normalized bars from raw provider bars.
 * Default mode is dry-run. Writes require --write and are not part of local validation.
 */
import { NORMALIZATION_VERSION, rebuildNormalizedHistory, type RawBar, type SplitEvent } from "../src/lib/corporate-actions.ts";
import { nextAuditVersion } from "../src/lib/data-eligibility.ts";
import { requireAdmin, writeChunks } from "./ingest-db.ts";

function arg(name: string) {
  const flag = process.argv.find((item) => item.startsWith(`${name}=`));
  return flag ? flag.slice(name.length + 1) : null;
}

async function loadRaw(db: ReturnType<typeof requireAdmin>, ticker: string): Promise<RawBar[]> {
  const rows: RawBar[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db
      .from("raw_price_bars")
      .select("trading_date,open,high,low,close,volume")
      .eq("ticker", ticker)
      .eq("validation_status", "valid")
      .order("trading_date", { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(error.message);
    const batch = data ?? [];
    for (const row of batch) {
      rows.push({
        date: String(row.trading_date).slice(0, 10),
        open: row.open == null ? null : Number(row.open),
        high: row.high == null ? null : Number(row.high),
        low: row.low == null ? null : Number(row.low),
        close: Number(row.close),
        volume: row.volume == null ? null : Number(row.volume),
      });
    }
    if (batch.length < 1000) break;
  }
  return rows;
}

async function main() {
  const write = process.argv.includes("--write");
  const ticker = (arg("--ticker") ?? "").toUpperCase();
  if (!ticker) throw new Error("Pass --ticker=SYMBOL. Writes also require --write.");
  const db = requireAdmin();
  const raw = await loadRaw(db, ticker);
  const { data: actionRows, error: actionError } = await db.from("corporate_actions").select("action_date,factor").eq("ticker", ticker);
  if (actionError) throw new Error(actionError.message);
  const events: SplitEvent[] = (actionRows ?? [])
    .filter((row) => row.factor != null)
    .map((row) => ({ symbol: ticker, date: String(row.action_date).slice(0, 10), factor: Number(row.factor) }));
  const rebuilt = rebuildNormalizedHistory(raw, events);
  const summary = {
    ticker,
    rawBars: raw.length,
    decisions: rebuilt.decisions.map((decision) => ({
      publishedDate: decision.publishedDate,
      factor: decision.factor,
      action: decision.action,
      effectiveDate: decision.effectiveDate || null,
      observedJump: decision.observedJump,
    })),
    blocked: rebuilt.blocked,
    write,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (!write) return;

  const retrievedAt = new Date().toISOString();
  await writeChunks(
    db,
    "normalized_price_bars",
    rebuilt.bars.filter((bar) => bar.close > 0).map((bar) => ({
      ticker,
      trading_date: bar.date,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      split_factor: bar.factor,
      normalization_version: NORMALIZATION_VERSION,
      source: "marketstack",
      retrieved_at: retrievedAt,
      validation_status: rebuilt.blocked ? "rejected" : "valid",
    })),
    "ticker,trading_date,normalization_version",
  );
  const { data: priorVersions, error: versionError } = await db.from("normalization_decisions").select("normalization_version").eq("ticker", ticker);
  if (versionError) throw new Error(versionError.message);
  const version = nextAuditVersion([...(priorVersions ?? []).map((row) => String(row.normalization_version))]);
  const decisionRows = rebuilt.decisions.map((decision) => ({
    ticker,
    published_date: decision.publishedDate,
    effective_date: decision.effectiveDate || null,
    factor: decision.factor,
    action: decision.action,
    reason: decision.reason,
    observed_jump: decision.observedJump,
    normalization_version: version,
    decided_at: retrievedAt,
  }));
  const { error: insertError } = await db.from("normalization_decisions").insert(decisionRows);
  if (insertError) throw new Error(insertError.message);
  // Snapshot and incremental ingest read version 1 decisions. Replace that working set after the audit copy is stored.
  const { error: deleteError } = await db.from("normalization_decisions").delete().eq("ticker", ticker).eq("normalization_version", NORMALIZATION_VERSION);
  if (deleteError) throw new Error(deleteError.message);
  const { error: replaceError } = await db.from("normalization_decisions").insert(
    decisionRows.map((row) => ({ ...row, normalization_version: NORMALIZATION_VERSION })),
  );
  if (replaceError) throw new Error(replaceError.message);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "rebuild failed");
  process.exitCode = 1;
});
