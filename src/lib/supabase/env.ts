import { normalizeSupabaseProjectUrl } from "@/lib/supabase/project-url";

export function supabaseEnv() {
  const rawUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!rawUrl || !key) return null;
  try {
    return { url: normalizeSupabaseProjectUrl(rawUrl), key };
  } catch {
    return null;
  }
}
