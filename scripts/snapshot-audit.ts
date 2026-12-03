import { writeFileSync } from "node:fs";
import { requireAdmin } from "./ingest-db.ts";

async function main() {
  const db = requireAdmin();
  const rows: Array<Record<string, unknown>> = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from("normalization_decisions").select("id,ticker,published_date,effective_date,factor,action,reason,observed_jump,normalization_version,decided_at,raw_bar_date,validation_result").order("id").range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  writeFileSync("shadow/marketstack/cache/audit-before.json", JSON.stringify(rows));
  const versions: Record<string, number> = {};
  for (const row of rows) versions[String(row.normalization_version)] = (versions[String(row.normalization_version)] ?? 0) + 1;
  console.log(JSON.stringify({ rows: rows.length, versions, firstId: rows[0]?.id, lastId: rows.at(-1)?.id }));
}

main();
