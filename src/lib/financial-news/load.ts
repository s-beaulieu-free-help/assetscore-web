import { createSupabaseServer } from "@/lib/supabase/server";
import { NEWS_CATEGORIES, type NewsArticle, type NewsCategory } from "@/lib/financial-news/types";

const WINDOW_DAYS = 120;

export async function loadFinancialNews(): Promise<NewsArticle[]> {
  try {
    const supabase = await createSupabaseServer();
    if (!supabase) return [];
    const since = new Date(Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await supabase
      .from("market_news")
      .select("url,title,publisher,published_at,description,category,tickers")
      .gte("published_at", since)
      .order("published_at", { ascending: false })
      .limit(80);
    if (error || !data) return [];
    return data.flatMap((row) => {
      const category = NEWS_CATEGORIES.find((item) => item === row.category);
      if (!category || !row.url || !row.title || !row.publisher || !row.published_at) return [];
      return [toArticle(row, category)];
    });
  } catch {
    return [];
  }
}

function toArticle(
  row: {
    url: string;
    title: string;
    publisher: string;
    published_at: string;
    description: string | null;
    tickers: string[] | null;
  },
  category: NewsCategory,
): NewsArticle {
  return {
    url: row.url,
    title: row.title,
    publisher: row.publisher,
    publishedAt: row.published_at,
    description: row.description,
    category,
    tickers: Array.isArray(row.tickers) ? row.tickers.filter((ticker) => typeof ticker === "string") : [],
    sourceId: "",
  };
}
