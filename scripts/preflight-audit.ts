import { requireAdmin } from "./ingest-db.ts";

async function count(db: ReturnType<typeof requireAdmin>, table: string, ticker?: string) {
  let query = db.from(table).select("ticker", { head: true, count: "exact" });
  if (ticker) query = query.eq("ticker", ticker);
  const { count: total, error } = await query;
  if (error) throw new Error(`${table}: ${error.message}`);
  return total;
}

async function main() {
  const db = requireAdmin();
  const columns = await db.from("normalization_decisions").select("raw_bar_date,validation_result").limit(1);
  const probe = await db.from("raw_price_bars").delete().eq("ticker", "ZZTEST");
  const decisionRows = await count(db, "normalization_decisions");
  console.log(JSON.stringify({
    migration: columns.error ? columns.error.message : "applied",
    sample: columns.data?.[0] ?? null,
    deleteProbe: probe.error ? `${probe.error.code} ${probe.error.message}` : "delete permitted",
    zztestRaw: await count(db, "raw_price_bars", "ZZTEST"),
    zztestLatest: await count(db, "latest_prices", "ZZTEST"),
    zztestNormalized: await count(db, "normalized_price_bars", "ZZTEST"),
    decisionRows,
    rawRows: await count(db, "raw_price_bars"),
    normalizedRows: await count(db, "normalized_price_bars"),
    latestRows: await count(db, "latest_prices"),
  }, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "preflight failed");
  process.exitCode = 1;
});
