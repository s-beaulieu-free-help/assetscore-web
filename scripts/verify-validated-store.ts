import { createClient } from "@supabase/supabase-js";
import { requireAdmin } from "./ingest-db.ts";

const TICKER = "ZZTEST";
const checks: string[] = [];

function pass(name: string) {
  checks.push(`pass ${name}`);
}

function fail(name: string, detail: string) {
  checks.push(`fail ${name}: ${detail}`);
}

async function main() {
  const db = requireAdmin();
  const tables = ["raw_price_bars", "normalized_price_bars", "corporate_actions", "normalization_decisions", "latest_prices", "sec_statement_facts", "ingestion_runs"];
  for (const table of tables) {
    const { error } = await db.from(table).select("*", { head: true, count: "exact" });
    if (error) fail(table, error.message);
    else pass(`${table} exists`);
  }

  const now = new Date().toISOString();
  const older = new Date(Date.now() - 86_400_000).toISOString();
  const base = {
    ticker: TICKER,
    trading_date: "2020-01-02",
    open: 10,
    high: 11,
    low: 9,
    close: 10,
    volume: 100,
    currency: "USD",
    exchange: "XNAS",
    source: "marketstack",
    retrieved_at: now,
    validation_status: "valid",
  };
  const inserted = await db.from("raw_price_bars").insert(base);
  if (inserted.error) fail("valid insert", inserted.error.message);
  else pass("valid insert");

  const duplicate = await db.from("raw_price_bars").upsert({ ...base, close: 10.5, retrieved_at: new Date(Date.now() + 1000).toISOString() }, { onConflict: "ticker,trading_date,source" });
  const { data: afterDuplicate } = await db.from("raw_price_bars").select("close").eq("ticker", TICKER).eq("trading_date", "2020-01-02");
  if (duplicate.error || afterDuplicate?.length !== 1) fail("idempotent upsert", duplicate.error?.message ?? `rows ${afterDuplicate?.length}`);
  else pass("idempotent upsert");

  const olderWrite = await db.from("raw_price_bars").update({ close: 1, retrieved_at: older }).eq("ticker", TICKER).eq("trading_date", "2020-01-02");
  const { data: afterOlder } = await db.from("raw_price_bars").select("close").eq("ticker", TICKER).eq("trading_date", "2020-01-02").single();
  if (olderWrite.error || Number(afterOlder?.close) === 1) fail("older update blocked", olderWrite.error?.message ?? `close became ${afterOlder?.close}`);
  else pass("older update blocked");

  const emptyWrite = await db.from("raw_price_bars").update({ close: null }).eq("ticker", TICKER).eq("trading_date", "2020-01-02");
  const { data: afterEmpty } = await db.from("raw_price_bars").select("close").eq("ticker", TICKER).eq("trading_date", "2020-01-02").single();
  if (emptyWrite.error || afterEmpty?.close == null) fail("empty update blocked", emptyWrite.error?.message ?? "close became empty");
  else pass("empty update blocked");

  const invalid = await db.from("raw_price_bars").insert({ ...base, trading_date: "2020-01-03", close: 0, retrieved_at: now });
  if (invalid.error) pass("invalid close rejected");
  else fail("invalid close rejected", "a zero close was stored");

  const latest = await db.from("latest_prices").upsert({
    ticker: TICKER,
    trading_date: "2020-01-02",
    close: 10,
    retrieved_at: now,
    validation_status: "valid",
  }, { onConflict: "ticker" });
  const latestOld = await db.from("latest_prices").update({ close: 1, retrieved_at: older }).eq("ticker", TICKER);
  const { data: latestRow } = await db.from("latest_prices").select("close").eq("ticker", TICKER).single();
  if (latest.error || latestOld.error || Number(latestRow?.close) === 1) fail("latest price protection", latest.error?.message ?? latestOld.error?.message ?? `close became ${latestRow?.close}`);
  else pass("latest price protection");

  const publicKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (publicKey && url) {
    const anon = createClient(url, publicKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const hidden = await anon.from("raw_price_bars").select("ticker").limit(1);
    if (hidden.error || (hidden.data ?? []).length === 0) pass("public key cannot read raw prices");
    else fail("public key cannot read raw prices", "rows were returned");
  }

  await db.from("raw_price_bars").delete().eq("ticker", TICKER);
  await db.from("latest_prices").delete().eq("ticker", TICKER);
  const { count } = await db.from("raw_price_bars").select("ticker", { head: true, count: "exact" }).eq("ticker", TICKER);
  if (count === 0) pass("test rows removed");
  else fail("test rows removed", `left ${count}`);

  console.log(checks.join("\n"));
  if (checks.some((line) => line.startsWith("fail"))) process.exitCode = 1;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "verification failed";
  console.error(message.includes("SUPABASE") ? "The service-role key was rejected or is missing." : message);
  process.exitCode = 1;
});
