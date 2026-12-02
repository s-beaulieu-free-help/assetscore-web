import { industryGroupFor, type IndustryGroup } from "../../src/lib/score";

export type PublishedRow = {
  symbol: string;
  name: string;
  score: number;
  band: string;
  price: number | null;
  marketCap: number | null;
  pe: number | null;
  revenueGrowth: number | null;
  netMargin: number | null;
  currentRatio: number | null;
  debtToEquity: number | null;
  value: number | null;
  growth: number | null;
  quality: number | null;
  health: number | null;
  momentum: number | null;
  sector?: string | null;
  industry?: string | null;
};

export type SelectedCompany = {
  row: PublishedRow;
  bucket: string;
  industryGroup: IndustryGroup;
};

export function selectCompanies(universe: PublishedRow[]): SelectedCompany[] {
  const picked: SelectedCompany[] = [];
  const seen = new Set<string>();
  const take = (rows: PublishedRow[], bucket: string, cap: number) => {
    for (const row of rows) {
      if (picked.length >= 110 || seen.has(row.symbol)) continue;
      seen.add(row.symbol);
      picked.push({ row, bucket, industryGroup: industryGroupFor(row.sector, row.industry) });
      if (picked.filter((item) => item.bucket === bucket).length >= cap) return;
    }
  };
  take(
    universe.filter((row) => /technology/i.test(row.sector ?? "") && (row.marketCap ?? 0) >= 50e9 && (row.netMargin ?? 0) > 0).sort((left, right) => (right.marketCap ?? 0) - (left.marketCap ?? 0)),
    "large-tech",
    20,
  );
  take([...universe].filter((row) => (row.marketCap ?? 0) > 0).sort((left, right) => (left.marketCap ?? 0) - (right.marketCap ?? 0)), "smaller", 15);
  take(universe.filter((row) => (row.netMargin ?? 0) < 0), "unprofitable", 15);
  take(universe.filter((row) => industryGroupFor(row.sector, row.industry) === "bank"), "bank", 12);
  take(universe.filter((row) => industryGroupFor(row.sector, row.industry) === "insurance"), "insurance", 12);
  take(universe.filter((row) => industryGroupFor(row.sector, row.industry) === "reit"), "reit", 12);
  take(universe.filter((row) => ["ASML", "LIN", "ACN", "TRI", "SHOP", "MELI", "PDD", "NEM", "FCX"].includes(row.symbol)), "foreign", 12);
  take(
    universe.filter((row) => industryGroupFor(row.sector, row.industry) === "general" && (row.netMargin ?? 0) > 0).sort((left, right) => (right.marketCap ?? 0) - (left.marketCap ?? 0)),
    "other-profitable",
    40,
  );
  return picked;
}
