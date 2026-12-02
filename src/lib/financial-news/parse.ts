import { NEWS_PER_SOURCE, type NewsSource } from "@/lib/financial-news/sources";
import { type NewsArticle, type NewsCategory } from "@/lib/financial-news/types";

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  hellip: "…",
};

export function decodeXml(value: string) {
  const decoded = value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, digits: string) => String.fromCodePoint(Number(digits)))
    .replace(/&([a-z]+);/gi, (entity, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? entity);
  return decoded.includes("&") ? decoded.replace(/&amp;/g, "&") : decoded;
}

export function plainText(value: string) {
  return decodeXml(value)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function resolveNewsUrl(value: string, base: string) {
  try {
    return canonicalNewsUrl(new URL(value, base).toString());
  } catch {
    return null;
  }
}

export function canonicalNewsUrl(value: string) {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.protocol === "http:") url.protocol = "https:";
    url.hash = "";
    const host = url.hostname.toLowerCase();
    url.hostname = host;
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "");
    return url.toString();
  } catch {
    return null;
  }
}

function tagText(block: string, name: string) {
  const match = block.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "i"));
  return match ? plainText(match[1]) : "";
}

function linkFrom(block: string) {
  const tags = [...block.matchAll(/<link\b([^>]*)>([\s\S]*?)<\/link>|<link\b([^>]*)\/?>/gi)];
  for (const tag of tags) {
    const attrs = tag[1] || tag[3] || "";
    const rel = attrs.match(/\brel=["']([^"']+)["']/i)?.[1];
    if (rel && rel !== "alternate") continue;
    const href = attrs.match(/\bhref=["']([^"']+)["']/i)?.[1];
    if (href) return decodeXml(href).trim();
    if (tag[2]) return plainText(tag[2]);
  }
  return "";
}

function publishedFrom(block: string) {
  const raw = tagText(block, "pubDate") || tagText(block, "published") || tagText(block, "updated");
  if (!raw) return null;
  const time = Date.parse(raw);
  if (Number.isNaN(time)) return null;
  return new Date(time).toISOString();
}

function shortDescription(title: string, raw: string) {
  const text = plainText(raw);
  if (text.length < 48) return null;
  if (/\bcopyright\b/i.test(text) && !/public domain/i.test(text)) return null;
  const compact = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const titleKey = compact(title);
  const textKey = compact(text);
  if (!textKey || textKey === titleKey || (textKey.startsWith(titleKey) && text.length < title.length + 40)) return null;
  if (text.length <= 420) return text;
  const limit = text.slice(0, 420);
  const boundary = limit.match(/^[\s\S]*[.!?](?=\s+[A-Z])/);
  const clipped = (boundary?.[0] ?? limit.replace(/\s+\S*$/, "")).trim();
  return clipped ? `${clipped}…` : null;
}

export function categoryFor(title: string, description: string | null, fallback: NewsCategory): NewsCategory {
  const text = `${title} ${description ?? ""}`.toLowerCase();
  if (/\b(semiconductors?|artificial intelligence|software)\b/.test(text)) return "Technology";
  const profits = /\bcorporate profits\b|\bearnings\b/.test(text);
  const gdp = /\bgdp\b|gross domestic product/.test(text);
  if (profits && !gdp) return "Earnings";
  if (/\b(inflation|consumer price|producer price|cpi|ppi|employment|unemployment|payroll|jobs report|personal income)\b/.test(text) || gdp) {
    return "Economy";
  }
  if (/\b(petroleum|gasoline|diesel|crude|natural gas|heating oil|propane)\b/.test(text)) return "Commodities";
  if (/\b(s&p|nasdaq|dow jones|stock market|treasury auction)\b/.test(text)) return "Markets";
  return fallback;
}

function tickersFor(title: string, description: string | null) {
  const text = `${title} ${description ?? ""}`;
  const found = new Set<string>();
  for (const match of text.matchAll(/\((?:NYSE|NASDAQ|Nasdaq):\s*([A-Z]{1,5})\)|\$([A-Z]{1,5})\b/g)) {
    const symbol = match[1] || match[2];
    if (symbol) found.add(symbol);
  }
  return [...found].slice(0, 4);
}

function blocks(xml: string) {
  const items = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].map((match) => match[1]);
  if (items.length > 0) return items;
  return [...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)].map((match) => match[1]);
}

export function parseNewsFeed(xml: string, source: NewsSource): NewsArticle[] {
  const articles: NewsArticle[] = [];
  for (const block of blocks(xml)) {
    const title = tagText(block, "title").replace(/\s+/g, " ").trim();
    const url = resolveNewsUrl(linkFrom(block), source.url);
    const publishedAt = publishedFrom(block);
    if (!title || !url || !publishedAt) continue;
    const rawDescription = tagText(block, "description") || tagText(block, "summary") || tagText(block, "content");
    const description = shortDescription(title, rawDescription);
    articles.push({
      url,
      title,
      publisher: source.publisher,
      publishedAt,
      description,
      category: categoryFor(title, description, source.category),
      tickers: tickersFor(title, description),
      sourceId: source.id,
    });
  }
  return articles
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
    .slice(0, NEWS_PER_SOURCE);
}

export function mergeNews(existing: NewsArticle[], incoming: NewsArticle[]) {
  if (incoming.length === 0) return existing;
  const byUrl = new Map(existing.map((article) => [article.url, article]));
  const titles = new Set(existing.map((article) => titleKey(article)));
  for (const article of incoming) {
    const key = titleKey(article);
    const previous = byUrl.get(article.url);
    if (!previous && titles.has(key)) continue;
    byUrl.set(article.url, previous ? { ...article, description: article.description ?? previous.description } : article);
    titles.add(key);
  }
  return [...byUrl.values()].sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
}

function titleKey(article: NewsArticle) {
  return `${article.publisher}|${article.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()}`;
}
