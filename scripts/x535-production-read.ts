/** Read-only production helpers for the X5.35 dry-run. Never writes. */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { resolveSupabaseProjectUrl } from "../src/lib/supabase/project-url.ts";
import type { SecIngestRow } from "../src/lib/sec-ingest-accounting.ts";
import { SEC_FACT_ACCOUNTING_COLUMNS } from "../src/lib/sec-ingest-accounting.ts";

export function productionReader(): { db: SupabaseClient; url: string } {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set.");
  const url = resolveSupabaseProjectUrl(process.env).url;
  return {
    url,
    db: createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } }),
  };
}

export async function readTickerFacts(db: SupabaseClient, ticker: string): Promise<SecIngestRow[]> {
  const rows: SecIngestRow[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db
      .from("sec_statement_facts")
      .select(SEC_FACT_ACCOUNTING_COLUMNS)
      .eq("ticker", ticker)
      .range(from, from + 999);
    if (error) throw new Error(`${ticker} facts: ${error.message}`);
    const batch = (data ?? []) as SecIngestRow[];
    rows.push(...batch);
    if (batch.length < 1000) return rows;
  }
}

export async function restAll<T>(url: string, pathAndQuery: string): Promise<T[]> {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set.");
  const rows: T[] = [];
  for (let offset = 0; ; offset += 1000) {
    const separator = pathAndQuery.includes("?") ? "&" : "?";
    const response = await fetch(`${url}/rest/v1/${pathAndQuery}${separator}limit=1000&offset=${offset}`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
    });
    if (!response.ok) throw new Error(`Stored market data returned ${response.status} for ${pathAndQuery.split("?")[0]}.`);
    const chunk = (await response.json()) as T[];
    rows.push(...chunk);
    if (chunk.length < 1000) return rows;
  }
}
