import type { NewsCategory } from "@/lib/financial-news/types";

export type NewsSource = {
  id: string;
  publisher: string;
  url: string;
  category: NewsCategory;
};

// Official feeds whose publishers state that the material may be copied,
// distributed, or reused. Descriptions shown on the site come from the feed
// itself. Article pages and images are not downloaded.
export const NEWS_SOURCES: NewsSource[] = [
  {
    id: "fed-monetary",
    publisher: "Board of Governors of the Federal Reserve System",
    url: "https://www.federalreserve.gov/feeds/press_monetary.xml",
    category: "Markets",
  },
  {
    id: "fed-speeches",
    publisher: "Board of Governors of the Federal Reserve System",
    url: "https://www.federalreserve.gov/feeds/speeches.xml",
    category: "Economy",
  },
  {
    id: "sec-press",
    publisher: "U.S. Securities and Exchange Commission",
    url: "https://www.sec.gov/news/pressreleases.rss",
    category: "Stocks",
  },
  {
    id: "bls-cpi",
    publisher: "U.S. Bureau of Labor Statistics",
    url: "https://www.bls.gov/feed/cpi.rss",
    category: "Economy",
  },
  {
    id: "bls-employment",
    publisher: "U.S. Bureau of Labor Statistics",
    url: "https://www.bls.gov/feed/empsit.rss",
    category: "Economy",
  },
  {
    id: "bls-ppi",
    publisher: "U.S. Bureau of Labor Statistics",
    url: "https://www.bls.gov/feed/ppi.rss",
    category: "Economy",
  },
  {
    id: "bea",
    publisher: "U.S. Bureau of Economic Analysis",
    url: "https://apps.bea.gov/rss/rss.xml",
    category: "Economy",
  },
  {
    id: "eia-today",
    publisher: "U.S. Energy Information Administration",
    url: "https://www.eia.gov/rss/todayinenergy.xml",
    category: "Commodities",
  },
  {
    id: "eia-press",
    publisher: "U.S. Energy Information Administration",
    url: "https://www.eia.gov/rss/press_rss.xml",
    category: "Commodities",
  },
];

export const NEWS_PER_SOURCE = 12;
