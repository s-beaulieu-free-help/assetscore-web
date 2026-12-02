export const NEWS_CATEGORIES = ["Markets", "Economy", "Stocks", "Technology", "Earnings", "Commodities"] as const;

export type NewsCategory = (typeof NEWS_CATEGORIES)[number];

export type NewsArticle = {
  url: string;
  title: string;
  publisher: string;
  publishedAt: string;
  description: string | null;
  category: NewsCategory;
  tickers: string[];
  sourceId: string;
};
