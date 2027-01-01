import { readFileSync } from "node:fs";
import path from "node:path";

export type MembershipComparison = {
  datedCount: number;
  storedCount: number;
  missingFromStored: string[];
  storedExtras: string[];
};

function csvTickers(file: string): string[] {
  const lines = readFileSync(file, "utf8").trim().split(/\r?\n/);
  return lines.slice(1).map((line) => {
    if (line.startsWith('"')) return line.slice(1, line.indexOf('"', 1));
    return line.split(",")[0] ?? "";
  }).filter(Boolean);
}

export function compareDatedSp500Membership(options: {
  datedCsvPath: string;
  storedUniverse: Array<{ symbol: string; indexes?: string[] }>;
}): MembershipComparison {
  const dated = new Set(csvTickers(options.datedCsvPath));
  const stored = new Set(
    options.storedUniverse
      .filter((row) => (row.indexes ?? []).includes("sp500"))
      .map((row) => row.symbol),
  );
  return {
    datedCount: dated.size,
    storedCount: stored.size,
    missingFromStored: [...dated].filter((ticker) => !stored.has(ticker)).sort(),
    storedExtras: [...stored].filter((ticker) => !dated.has(ticker)).sort(),
  };
}

export function loadPublishedUniverse(cwd = process.cwd()) {
  const dataset = JSON.parse(readFileSync(path.join(cwd, "src", "data", "top-rated.json"), "utf8")) as {
    universe?: Array<{ symbol: string; indexes?: string[] }>;
  };
  return dataset.universe ?? [];
}
