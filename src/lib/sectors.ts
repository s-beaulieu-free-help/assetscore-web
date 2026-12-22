export const SECTOR_TOP_COUNT = 20;

export const GICS_SECTORS = [
  { slug: "information-technology", name: "Information Technology", labels: ["Information Technology", "Technology"] },
  { slug: "health-care", name: "Health Care", labels: ["Health Care", "Healthcare"] },
  { slug: "financials", name: "Financials", labels: ["Financials", "Financial Services"] },
  { slug: "energy", name: "Energy", labels: ["Energy"] },
  { slug: "industrials", name: "Industrials", labels: ["Industrials"] },
  { slug: "consumer-discretionary", name: "Consumer Discretionary", labels: ["Consumer Discretionary", "Consumer Cyclical"] },
  { slug: "consumer-staples", name: "Consumer Staples", labels: ["Consumer Staples", "Consumer Defensive"] },
  { slug: "communication-services", name: "Communication Services", labels: ["Communication Services"] },
  { slug: "materials", name: "Materials", labels: ["Materials", "Basic Materials"] },
  { slug: "real-estate", name: "Real Estate", labels: ["Real Estate"] },
  { slug: "utilities", name: "Utilities", labels: ["Utilities"] },
] as const;

export type GicsSector = (typeof GICS_SECTORS)[number];
export type GicsSectorSlug = GicsSector["slug"];

const BY_LABEL = new Map<string, GicsSector>();
for (const sector of GICS_SECTORS) {
  for (const label of sector.labels) BY_LABEL.set(label.trim().toLowerCase(), sector);
}

export function gicsSector(label: string | null | undefined) {
  if (!label?.trim()) return null;
  return BY_LABEL.get(label.trim().toLowerCase()) ?? null;
}

export type SectorCandidate = {
  symbol: string;
  name: string;
  score: number | null;
  band: string;
  sector?: string | null;
};

export type SectorRanking = {
  slug: GicsSectorSlug;
  name: string;
  eligible: number;
  entries: Array<{ rank: number; symbol: string; name: string; score: number; band: string }>;
};

export function rankSectors(rows: SectorCandidate[]): SectorRanking[] {
  return GICS_SECTORS.map((sector) => {
    const eligible = rows
      .filter((row): row is SectorCandidate & { score: number } => row.score != null && Number.isFinite(row.score) && gicsSector(row.sector)?.slug === sector.slug)
      .sort((left, right) => right.score - left.score || left.symbol.localeCompare(right.symbol));
    return {
      slug: sector.slug,
      name: sector.name,
      eligible: eligible.length,
      entries: eligible.slice(0, SECTOR_TOP_COUNT).map((row, index) => ({
        rank: index + 1,
        symbol: row.symbol,
        name: row.name,
        score: row.score,
        band: row.band,
      })),
    };
  });
}

export function sectorBySlug(slug: string) {
  return GICS_SECTORS.find((sector) => sector.slug === slug) ?? null;
}

export function preservePublishedSectors<T extends { entries?: unknown[] }>(previous: T[] | null, next: T[]) {
  const count = (lists: T[] | null) => (lists ?? []).reduce((sum, list) => sum + (list.entries?.length ?? 0), 0);
  if (count(next) === 0 && count(previous) > 0) return previous as T[];
  return next;
}
