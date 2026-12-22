import { loadScreenerDataset } from "@/lib/screener";
import { classifyPopulation } from "@/lib/universe-population";

export function curatedUnavailableMember(ticker: string) {
  if (classifyPopulation(ticker) !== "curated") return null;
  const row = loadScreenerDataset().rows.find((item) => item.symbol === ticker);
  return {
    ticker,
    name: row?.name ?? ticker,
    indexes: row?.indexes ?? [],
    publishedScore: row?.score ?? null,
    methodologyVersion: row?.methodologyVersion ?? null,
    scoreStatus: row?.scoreStatus ?? (row?.score != null ? "carried-forward" : "unavailable"),
  };
}
