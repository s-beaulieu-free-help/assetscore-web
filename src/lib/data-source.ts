/**
 * Selects the live stock snapshot source.
 *
 * Production stock pages use Marketstack prices and SEC fundamentals.
 * FMP is not an automatic fallback.
 */

export type DataSource = "marketstack" | "validated";

export function resolveDataSource(_raw: string | undefined = process.env.ASSETSCORE_DATA_SOURCE): DataSource {
  return "validated";
}

export function validatedDataSourceEnabled(_raw?: string | undefined): boolean {
  return true;
}

export function marketstackDataSourceEnabled(): boolean {
  return true;
}
