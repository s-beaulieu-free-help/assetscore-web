import { mergeNews, parseNewsFeed } from "../src/lib/financial-news/parse";
import { NEWS_SOURCES } from "../src/lib/financial-news/sources";
import type { NewsArticle } from "../src/lib/financial-news/types";

const USER_AGENT = process.env.NEWS_USER_AGENT || "AssetScore/1.0 (+https://assetscore.net)";
const GAP_MS = 400;

async function pause(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function readFeed(url: string) {
  let lastStatus = "request failed";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(20_000),
      });
      if (response.status === 429 || response.status >= 500) {
        lastStatus = String(response.status);
        await pause(1500 * (attempt + 1));
        continue;
      }
      if (!response.ok) throw new Error(String(response.status));
      const xml = await response.text();
      if (!/<item\b|<entry\b/i.test(xml)) throw new Error("response was not a feed");
      return xml;
    } catch (error) {
      lastStatus = error instanceof Error ? error.message : "request failed";
      if (attempt === 0) await pause(1500);
    }
  }
  throw new Error(lastStatus);
}

async function collect() {
  const incoming: NewsArticle[] = [];
  let succeeded = 0;
  for (const source of NEWS_SOURCES) {
    try {
      const xml = await readFeed(source.url);
      const articles = parseNewsFeed(xml, source);
      incoming.push(...articles);
      succeeded += 1;
      console.log(`${source.id}: ${articles.length} releases`);
    } catch (error) {
      console.error(`${source.id}: ${error instanceof Error ? error.message : "unavailable"}. Saved releases were kept.`);
    }
    await pause(GAP_MS);
  }
  return { incoming: mergeNews([], incoming), succeeded };
}

function projectUrl(raw: string) {
  return raw.replace(/\/+$/, "").replace(/\/rest\/v1$/i, "");
}

async function upsert(articles: NewsArticle[]) {
  const url = process.env.SUPABASE_URL ? projectUrl(process.env.SUPABASE_URL) : "";
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    throw new Error("Supabase is not configured. Saved releases were left unchanged.");
  }
  const fetchedAt = new Date().toISOString();
  const rows = articles.map((article) => ({
    url: article.url,
    title: article.title,
    publisher: article.publisher,
    published_at: article.publishedAt,
    description: article.description,
    category: article.category,
    tickers: article.tickers,
    source_id: article.sourceId,
    fetched_at: fetchedAt,
  }));
  for (let index = 0; index < rows.length; index += 50) {
    const response = await fetch(`${url}/rest/v1/market_news`, {
      method: "POST",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates",
      },
      body: JSON.stringify(rows.slice(index, index + 50)),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      const detail = (await response.text()).replace(/\s+/g, " ").slice(0, 240);
      throw new Error(`News cache returned ${response.status}${detail ? `: ${detail}` : ""}. Saved releases were left unchanged.`);
    }
  }
  const cutoff = new Date(Date.now() - 180 * 24 * 60 * 60 * 1000).toISOString();
  const prune = await fetch(`${url}/rest/v1/market_news?published_at=lt.${encodeURIComponent(cutoff)}`, {
    method: "DELETE",
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!prune.ok) console.error(`Old releases were not pruned (${prune.status}). Current releases were saved.`);
}

async function main() {
  const { incoming, succeeded } = await collect();
  if (succeeded === 0 || incoming.length === 0) {
    throw new Error("No feed returned a release. Saved releases were left unchanged.");
  }
  await upsert(incoming);
  console.log(`Saved ${incoming.length} official releases from ${succeeded} feeds.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Financial news refresh failed.");
  process.exit(1);
});
