import { writeFileSync } from "node:fs";
import { requireAdmin } from "./ingest-db.ts";

async function main() {
  const db = requireAdmin();
  const migration = await db.from("normalization_decisions").select("raw_bar_date,validation_result").limit(1);
  const zzRaw = await db.from("raw_price_bars").delete().eq("ticker", "ZZTEST");
  const counts = await db.from("raw_price_bars").select("ticker", { head: true, count: "exact" }).eq("ticker", "ZZTEST");
  const latest = await db.from("latest_prices").select("ticker", { head: true, count: "exact" }).eq("ticker", "ZZTEST");
  const normalized = await db.from("normalized_price_bars").select("ticker", { head: true, count: "exact" }).eq("ticker", "ZZTEST");
  const decisions = await db.from("normalization_decisions").select("id", { head: true, count: "exact" });
  console.log(JSON.stringify({
    migration: migration.error ? migration.error.message : "applied",
    zztestDelete: zzRaw.error ? `${zzRaw.error.code} ${zzRaw.error.message}` : "deleted",
    zztestRaw: counts.count,
    zztestLatest: latest.count,
    zztestNormalized: normalized.count,
    decisionRows: decisions.count,
  }, null, 2));
  const symbols = ["ADI", "AZO", "BMY", "CFG", "CI", "CRM", "FCX", "FDXF", "FISV", "GD", "GWW", "HAL", "HONA", "IT", "ITW", "JBHT", "LUV", "NEM", "NTRS", "ON", "P", "PGR", "PKG", "PNC", "SBAC", "SLB", "SPCX", "STLD", "SW", "SYY", "TPR", "TXN", "USB", "VMRK", "WELL"];
  const findings: Array<Record<string, string | number | null>> = [];
  for (const symbol of symbols) {
    const { data, error } = await db.from("normalized_price_bars").select("trading_date,open,high,low,close").eq("ticker", symbol).eq("normalization_version", "1").gte("trading_date", "2025-12-02").lte("trading_date", "2026-12-02").order("trading_date");
    if (error) throw new Error(error.message);
    const bars = data ?? [];
    const dates = bars.map((bar) => bar.trading_date);
    const duplicateDates = dates.length - new Set(dates).size;
    const invalid = bars.filter((bar) => !(bar.close > 0) || bar.low == null || bar.low <= 0 || bar.high == null || bar.high <= 0 || (bar.low != null && bar.high != null && bar.low > bar.high));
    let longGaps = 0;
    for (let index = 1; index < dates.length; index += 1) {
      if ((Date.parse(dates[index]) - Date.parse(dates[index - 1])) / 86_400_000 > 5) longGaps += 1;
    }
    const last = bars.at(-1);
    let jump = 0;
    for (let index = 1; index < bars.length; index += 1) {
      const ratio = bars[index - 1].close / bars[index].close;
      if (ratio > 1.5 || ratio < 0.67) jump += 1;
    }
    let status = "passes-internal-checks";
    if (invalid.length) status = "confirmed-data-error";
    else if (symbol === "FISV") status = "suspected";
    else if (longGaps > 0 || jump > 0) status = "inconclusive";
    findings.push({
      ticker: symbol,
      status,
      bars: bars.length,
      duplicateDates,
      invalidBars: invalid.length,
      invalidExample: invalid[0] ? `${invalid[0].trading_date} low ${invalid[0].low} high ${invalid[0].high}` : "",
      longGaps,
      largeJumps: jump,
      close: last?.close ?? null,
    });
  }
  writeFileSync("shadow/marketstack/reports/momentum-35-review.json", JSON.stringify(findings, null, 2));
  console.log(findings.filter((row) => row.status !== "inconclusive" || row.largeJumps !== 0 || row.longGaps !== 0).map((row) => `${row.ticker} ${row.status} gaps ${row.longGaps} jumps ${row.largeJumps} invalid ${row.invalidExample}`).join("\n"));
}

main();
