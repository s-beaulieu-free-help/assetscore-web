/**
 * Selects the live stock snapshot source.
 *
 * ASSETSCORE_DATA_SOURCE:
 *   - unset / anything other than "validated" → FMP (production default)
 *   - "validated" (case-insensitive) → Marketstack/SEC Supabase adapter
 *
 * Missing or unrecognized values never enable the validated path.
 */

export type DataSource = "fmp" | "validated";

export function resolveDataSource(raw: string | undefined = process.env.ASSETSCORE_DATA_SOURCE): DataSource {
  if (typeof raw !== "string") return "fmp";
  const value = raw.trim().toLowerCase();
  if (value === "validated") return "validated";
  return "fmp";
}

export function validatedDataSourceEnabled(raw?: string | undefined): boolean {
  return resolveDataSource(raw) === "validated";
}
