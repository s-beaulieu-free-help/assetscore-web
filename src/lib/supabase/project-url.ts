/**
 * Normalize and resolve the Supabase project base URL for createClient / REST callers.
 * Working GHA publish scripts strip trailing slashes and an optional `/rest/v1` suffix
 * because the repository secret may store a REST endpoint rather than the project origin.
 */

export type SupabaseUrlSource = "NEXT_PUBLIC_SUPABASE_URL" | "SUPABASE_URL";

export type ResolveSupabaseProjectUrlResult = {
  url: string;
  source: SupabaseUrlSource;
};

/** Redact credentials and host-identifying URL text from error surfaces. */
export function redactSupabaseUrl(text: string, rawUrl?: string): string {
  let out = text;
  if (rawUrl) {
    out = out.split(rawUrl).join("[supabase-url]");
    try {
      const host = new URL(rawUrl.trim()).hostname;
      if (host) out = out.split(host).join("[supabase-host]");
    } catch {
      // ignore unparseable raw values
    }
  }
  out = out.replace(/https?:\/\/[^\s"'`]+/gi, "[supabase-url]");
  return out;
}

/**
 * Returns the project origin (scheme + host), stripping trailing slashes and `/rest/v1`.
 * Does not accept arbitrary remaining path segments.
 */
export function normalizeSupabaseProjectUrl(raw: string): string {
  const trimmed = raw.trim().replace(/^["']|["']$/g, "");
  if (!trimmed) {
    throw new Error("Supabase project URL is missing.");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Supabase project URL is malformed.");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("Supabase project URL must use HTTPS.");
  }

  // Match publish-* script normalization used successfully in GitHub Actions.
  let normalized = trimmed.replace(/\/+$/, "").replace(/\/rest\/v1$/i, "");
  // If the value still had a trailing slash after /rest/v1, strip again.
  normalized = normalized.replace(/\/+$/, "");

  let after: URL;
  try {
    after = new URL(normalized);
  } catch {
    throw new Error("Supabase project URL is malformed after normalization.");
  }

  if (after.pathname && after.pathname !== "/") {
    throw new Error("Supabase project URL has an unexpected path after normalization.");
  }

  if (after.search || after.hash) {
    throw new Error("Supabase project URL must not include query or hash components.");
  }

  return `${after.protocol}//${after.host}`;
}

export function resolveSupabaseProjectUrl(
  env: NodeJS.Dict<string | undefined> = process.env,
): ResolveSupabaseProjectUrlResult {
  const nextPublic = env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const supabaseUrl = env.SUPABASE_URL?.trim();

  if (nextPublic) {
    return { url: normalizeSupabaseProjectUrl(nextPublic), source: "NEXT_PUBLIC_SUPABASE_URL" };
  }
  if (supabaseUrl) {
    return { url: normalizeSupabaseProjectUrl(supabaseUrl), source: "SUPABASE_URL" };
  }
  throw new Error("Supabase project URL is not set (NEXT_PUBLIC_SUPABASE_URL or SUPABASE_URL).");
}
