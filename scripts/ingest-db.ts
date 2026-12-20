import { existsSync, readFileSync } from "node:fs";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { redactSupabaseUrl, resolveSupabaseProjectUrl } from "../src/lib/supabase/project-url.ts";

export function loadLocalEnv() {
  const file = new URL("../.env.local", import.meta.url);
  let pathname = file.pathname;
  if (process.platform === "win32" && pathname.startsWith("/")) pathname = pathname.slice(1);
  if (!existsSync(pathname)) return;
  const text = readFileSync(pathname, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z0-9_]+)=(.*)$/);
    if (!match || process.env[match[1]]) continue;
    process.env[match[1]] = match[2].trim().replace(/^"|"$/g, "");
  }
}

export function requireAdmin(): SupabaseClient {
  loadLocalEnv();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) {
    throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set. Ingestion does not use the public key, and no rows were written.");
  }

  let url: string;
  try {
    // Prefer NEXT_PUBLIC_SUPABASE_URL (app/local), fall back to SUPABASE_URL (GHA).
    // Normalize so a secret stored as .../rest/v1 still yields a project origin for createClient.
    url = resolveSupabaseProjectUrl(process.env).url;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Supabase project URL is invalid.";
    throw new Error(redactSupabaseUrl(message));
  }

  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

export async function insertChunks(db: SupabaseClient, table: string, rows: Record<string, unknown>[]) {
  for (let index = 0; index < rows.length; index += 400) {
    const slice = rows.slice(index, index + 400);
    if (!slice.length) continue;
    const { error } = await db.from(table).insert(slice);
    if (error) throw new Error(redactSupabaseUrl(`${table}: ${error.message}`, urlForRedact()));
  }
}

export async function writeChunks(db: SupabaseClient, table: string, rows: Record<string, unknown>[], onConflict: string) {
  for (let index = 0; index < rows.length; index += 400) {
    const slice = rows.slice(index, index + 400);
    if (!slice.length) continue;
    const { error } = await db.from(table).upsert(slice, { onConflict });
    if (error) throw new Error(redactSupabaseUrl(`${table}: ${error.message}`, urlForRedact()));
  }
}

export async function startRun(db: SupabaseClient, job: string, mode: string) {
  const { data, error } = await db.from("ingestion_runs").insert({ job, mode, status: "running" }).select("id").single();
  if (error) throw new Error(redactSupabaseUrl(`ingestion_runs: ${error.message}. Apply both validated-data migrations before ingesting.`, urlForRedact()));
  return data.id as number;
}

/** `written` is stored in ingestion_runs.symbols_written.
 * For SEC and Marketstack this is the company/symbol processed count, not a record insert/update total.
 * Renaming the column is a production schema change and is not done here.
 */
export async function finishRun(db: SupabaseClient, id: number, status: string, seen: number, written: number, requests: number, detail: string) {
  const { error } = await db.from("ingestion_runs").update({
    status,
    finished_at: new Date().toISOString(),
    symbols_seen: seen,
    symbols_written: written,
    api_requests: requests,
    detail: detail.slice(0, 4000),
  }).eq("id", id);
  if (error) throw new Error(redactSupabaseUrl(`ingestion_runs: ${error.message}`, urlForRedact()));
}

function urlForRedact(): string | undefined {
  try {
    return resolveSupabaseProjectUrl(process.env).url;
  } catch {
    return process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || undefined;
  }
}
