import { headlineScore, HEADLINE_SCORE_SUMMARY, type MethodologyVersion } from "@/lib/score";
import { loadScoreHistory } from "@/lib/score-history";
import { loadScreenerDataset, SCREENER_INDEXES, type ScreenerIndexId, type ScreenerRow } from "@/lib/screener";
import { gicsSector, rankSectors, sectorBySlug } from "@/lib/sectors";
import { labeledMethodologyVersion } from "@/lib/watchlist";

export const RANKING_PAGES = [
  {
    slug: "sp500",
    indexId: "sp500" as const,
    marketAnchor: "sp500",
    name: "S&P 500",
    title: "Best quality S&P 500 stocks",
    description:
      "S&P 500 companies ranked by AssetScore quality: value, growth, profitability, financial health, and momentum from the daily published dataset. Each row links to that stock analysis.",
    lead:
      `This is the public ranking of S&P 500 companies by AssetScore. ${HEADLINE_SCORE_SUMMARY} Quality uses the annual net profit margin for an operating company. A higher rank describes stronger latest figures. It is not a forecast and it is not a recommendation to buy or sell.`,
  },
  {
    slug: "nasdaq100",
    indexId: "nasdaq100" as const,
    marketAnchor: "nasdaq",
    name: "Nasdaq 100",
    title: "Best quality Nasdaq 100 stocks",
    description:
      "Nasdaq 100 stocks ranked by AssetScore from the same daily published dataset as the S&P 500 ranking and the stock pages.",
    lead:
      "Nasdaq 100 companies in the daily published universe, ordered by AssetScore. The score uses the same pillars as each stock page. This list describes the latest figures. It is not a forecast and it is not a recommendation to buy or sell.",
  },
  {
    slug: "dow-jones",
    indexId: "dow" as const,
    marketAnchor: "dow",
    name: "Dow Jones",
    title: "Best quality Dow Jones stocks",
    description:
      "Dow Jones stocks ranked by AssetScore. Each company links to its stock analysis, methodology, and the ratios behind the score.",
    lead:
      `Dow Jones companies in the daily published universe, ordered by AssetScore. ${HEADLINE_SCORE_SUMMARY} This list is not a forecast and it is not a recommendation to buy or sell.`,
  },
] as const;

export const RANKING_FAQS: Record<RankingSlug, Array<{ question: string; answer: string }>> = {
  sp500: [
    {
      question: "How are the best quality S&P 500 stocks ranked?",
      answer:
        `Companies in the published S&P 500 universe are ordered by AssetScore. ${HEADLINE_SCORE_SUMMARY} Quality is the annual net profit margin for an operating company.`,
    },
    {
      question: "Does a high AssetScore mean the stock will rise?",
      answer:
        "No. The score describes the latest annual figures and the price position in the 52-week range. It is research, not a forecast and not a recommendation to buy or sell.",
    },
    {
      question: "How often does the S&P 500 ranking update?",
      answer:
        "The ranking uses the daily published dataset. The page shows the date of that dataset. A live stock page can show a newer quote than the published ranking.",
    },
  ],
  nasdaq100: [
    {
      question: "How are Nasdaq 100 stocks ranked?",
      answer:
        `Nasdaq 100 companies in the daily published dataset are ordered by the same AssetScore used on stock pages. ${HEADLINE_SCORE_SUMMARY}`,
    },
    {
      question: "Is this the same score as the S&P 500 ranking?",
      answer:
        "Yes. A company that is in both indexes uses the same published score. The lists differ because the membership differs.",
    },
  ],
  "dow-jones": [
    {
      question: "How are Dow Jones stocks ranked?",
      answer:
        "Dow Jones companies in the daily published dataset are ordered by AssetScore. Each row links to that company's stock page.",
    },
    {
      question: "Does a high rank mean the shares are undervalued?",
      answer:
        "No. Value is one pillar, based on the trailing twelve-month price-to-earnings ratio when that pillar applies. The headline rank uses all five pillars. A company missing any required pillar is listed as unscored.",
    },
  ],
};

export type RankingSlug = (typeof RANKING_PAGES)[number]["slug"];

export function rankingPage(slug: string) {
  return RANKING_PAGES.find((page) => page.slug === slug) ?? null;
}

export function sectorRankingPage(slug: string) {
  const sector = sectorBySlug(slug);
  if (!sector) return null;
  return {
    slug: sector.slug,
    name: sector.name,
    title: `Best quality ${sector.name} stocks`,
    description: `${sector.name} companies in the daily published universe, ranked by the same AssetScore as the S&P 500, Nasdaq 100, and Dow Jones lists.`,
    lead: `${sector.name} companies in the daily published universe, ordered by AssetScore. The sector is the company's published classification. A company with no recognized sector is left out. ${HEADLINE_SCORE_SUMMARY} This list describes the latest figures. It is not a forecast and it is not a recommendation to buy or sell.`,
  };
}

export function rankedIndex(indexId: ScreenerIndexId) {
  const dataset = loadScreenerDataset();
  const rows = dataset.rows
    .filter((row) => row.indexes.includes(indexId))
    .sort((left, right) => {
      const leftScore = left.score ?? Number.NEGATIVE_INFINITY;
      const rightScore = right.score ?? Number.NEGATIVE_INFINITY;
      return rightScore - leftScore || left.symbol.localeCompare(right.symbol);
    });
  return { publishedAt: dataset.publishedAt, rows };
}

export function rankedSectors() {
  const dataset = loadScreenerDataset();
  return { publishedAt: dataset.publishedAt, sectors: rankSectors(dataset.rows) };
}

export function rankedSector(slug: string) {
  const ranked = rankedSectors();
  return { publishedAt: ranked.publishedAt, sector: ranked.sectors.find((sector) => sector.slug === slug) ?? null };
}

export type RankChange = { label: string; direction: "up" | "down" | "new"; title: string };

export const RANK_CHANGE_UNAVAILABLE =
  "Rank changes are unavailable because a comparable ranking from the same methodology is not yet available.";

export type RankChangeCurrentRow = {
  symbol: string;
  methodologyVersion?: string | null;
};

export type RankChangePreviousRow = {
  symbol: string;
  methodologyVersion?: string | null;
  value: number | null;
  growth: number | null;
  quality: number | null;
  health: number | null;
  momentum: number | null;
};

export function completeDatasetMethodology(rows: Array<{ methodologyVersion?: string | null }>): MethodologyVersion | null {
  if (rows.length === 0) return null;
  const versions = rows.map((row) => labeledMethodologyVersion(row.methodologyVersion));
  if (versions.some((version) => version == null)) return null;
  return versions.every((version) => version === versions[0]) ? versions[0] : null;
}

export function currentDatasetMethodology(rows: Array<{ methodologyVersion?: string | null }>): MethodologyVersion | null {
  return completeDatasetMethodology(rows);
}

export function previousDatasetMethodology(rows: Array<{ methodologyVersion?: string | null }>): MethodologyVersion | null {
  return completeDatasetMethodology(rows);
}

export function rankChangesFromDatasets(
  current: RankChangeCurrentRow[],
  previous: RankChangePreviousRow[],
): { available: boolean; methodologyVersion: MethodologyVersion | null; changes: Map<string, RankChange> } {
  const currentVersion = currentDatasetMethodology(current);
  const previousVersion = previousDatasetMethodology(previous);
  if (!currentVersion || !previousVersion || currentVersion !== previousVersion) {
    return { available: false, methodologyVersion: null, changes: new Map() };
  }
  const members = new Set(current.map((row) => row.symbol));
  const prior = new Map<string, RankChangePreviousRow>();
  for (const row of previous) {
    if (!members.has(row.symbol)) continue;
    prior.set(row.symbol, row);
  }
  if (prior.size < Math.ceil(members.size * 0.8)) {
    return { available: false, methodologyVersion: currentVersion, changes: new Map() };
  }
  const previousRank = new Map(
    [...prior.values()]
      .flatMap((row) => {
        const score = headlineScore([row.value, row.growth, row.quality, row.health, row.momentum]);
        return score == null ? [] : [{ symbol: row.symbol, score }];
      })
      .sort((left, right) => right.score - left.score || left.symbol.localeCompare(right.symbol))
      .map((row, index) => [row.symbol, index + 1] as const),
  );
  const changes = new Map<string, RankChange>();
  current.forEach((row, index) => {
    const earlier = previousRank.get(row.symbol);
    if (earlier == null) {
      changes.set(row.symbol, { label: "New", direction: "new", title: "Not in the previous stored list." });
      return;
    }
    const places = earlier - (index + 1);
    if (places > 0) {
      changes.set(row.symbol, {
        label: `↑ ${places}`,
        direction: "up",
        title: `Rank is ${places} ${places === 1 ? "place" : "places"} higher than the previous stored list.`,
      });
    }
    if (places < 0) {
      const dropped = Math.abs(places);
      changes.set(row.symbol, {
        label: `↓ ${dropped}`,
        direction: "down",
        title: `Rank is ${dropped} ${dropped === 1 ? "place" : "places"} lower than the previous stored list.`,
      });
    }
  });
  return { available: true, methodologyVersion: currentVersion, changes };
}

export function rankChangeComparison(indexId: ScreenerIndexId, current: RankChangeCurrentRow[]) {
  const ranked = rankedIndex(indexId);
  const members = new Set(ranked.rows.map((row) => row.symbol));
  const history = loadScoreHistory().filter((row) => members.has(row.symbol));
  const publishedDay = ranked.publishedAt?.slice(0, 10) ?? null;
  const previousDay = [...new Set(history.map((row) => row.asOf))]
    .filter((day) => !publishedDay || day < publishedDay)
    .sort()
    .at(-1);
  if (!previousDay || members.size === 0) {
    return { available: false, methodologyVersion: null, changes: new Map<string, RankChange>() };
  }
  const previous = history.filter((row) => row.asOf === previousDay);
  const currentRows = current.map((row) => ({
    symbol: row.symbol,
    methodologyVersion: row.methodologyVersion ?? ranked.rows.find((item) => item.symbol === row.symbol)?.methodologyVersion ?? null,
  }));
  return rankChangesFromDatasets(currentRows, previous);
}

export function rankChanges(indexId: ScreenerIndexId, current: RankChangeCurrentRow[]) {
  return rankChangeComparison(indexId, current).changes;
}

export function rankingSymbols() {
  const symbols = new Set<string>();
  for (const index of SCREENER_INDEXES) {
    for (const row of rankedIndex(index.id).rows) symbols.add(row.symbol);
  }
  return [...symbols].sort();
}

export function indexName(id: ScreenerIndexId) {
  return SCREENER_INDEXES.find((index) => index.id === id)?.name ?? id;
}

export function ranksForSymbol(symbol: string) {
  const dataset = loadScreenerDataset();
  const indexRanks = RANKING_PAGES.flatMap((page) => {
    const rows = dataset.rows
      .filter((row) => row.indexes.includes(page.indexId))
      .filter((row) => row.score != null)
      .sort((left, right) => (right.score ?? -1) - (left.score ?? -1) || left.symbol.localeCompare(right.symbol));
    const index = rows.findIndex((row) => row.symbol === symbol);
    if (index < 0) return [];
    return [{ slug: page.slug, name: page.name, rank: index + 1 }];
  });
  const company = dataset.rows.find((row) => row.symbol === symbol);
  const sector = gicsSector(company?.sector);
  if (!sector || company?.score == null) return indexRanks;
  const peers = dataset.rows
    .filter((row) => row.score != null && gicsSector(row.sector)?.slug === sector.slug)
    .sort((left, right) => (right.score ?? -1) - (left.score ?? -1) || left.symbol.localeCompare(right.symbol));
  const position = peers.findIndex((row) => row.symbol === symbol);
  if (position < 0) return indexRanks;
  return [...indexRanks, { slug: sector.slug, name: sector.name, rank: position + 1 }];
}

export type RankedRow = ScreenerRow;
