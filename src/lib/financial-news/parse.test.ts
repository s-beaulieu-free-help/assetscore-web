import assert from "node:assert/strict";
import test from "node:test";
import { NEWS_SOURCES } from "./sources";
import { categoryFor, mergeNews, parseNewsFeed } from "./parse";

const fed = NEWS_SOURCES.find((source) => source.id === "fed-monetary");
const bls = NEWS_SOURCES.find((source) => source.id === "bls-cpi");
const bea = NEWS_SOURCES.find((source) => source.id === "bea");

test("a repeated headline is not shown again as the description", () => {
  assert.ok(fed);
  const articles = parseNewsFeed(
    `<?xml version="1.0"?><rss version="2.0"><channel><item>
      <title>Federal Reserve issues FOMC statement</title>
      <link><![CDATA[https://www.federalreserve.gov/newsevents/pressreleases/monetary20261028a.htm]]></link>
      <description><![CDATA[Federal Reserve issues FOMC statement]]></description>
      <pubDate>Wed, 28 Oct 2026 18:00:00 GMT</pubDate>
    </item></channel></rss>`,
    fed,
  );
  assert.equal(articles.length, 1);
  assert.equal(articles[0].description, null);
  assert.equal(articles[0].category, "Markets");
  assert.equal(articles[0].publishedAt, "2026-10-28T18:00:00.000Z");
});

test("an official Atom summary is kept and inflation is filed under Economy", () => {
  assert.ok(bls);
  const articles = parseNewsFeed(
    `<?xml version="1.0"?><feed><entry>
      <title>CPI for all items increases 0.4% in October; shelter rises</title>
      <link href="https://www.bls.gov/news.release/archives/cpi_11102026.htm"/>
      <content>In October, the Consumer Price Index for All Urban Consumers rose 0.4 percent, seasonally adjusted. The index for all items less food and energy rose 0.3 percent.</content>
      <published>2026-11-10T07:55:47-05:00</published>
    </entry></feed>`,
    bls,
  );
  assert.equal(articles.length, 1);
  assert.match(articles[0].description ?? "", /Consumer Price Index/);
  assert.equal(articles[0].category, "Economy");
  assert.equal(articles[0].url, "https://www.bls.gov/news.release/archives/cpi_11102026.htm");
});

test("a GDP release that also mentions profits stays with the economy", () => {
  assert.ok(bea);
  const articles = parseNewsFeed(
    `<rss><channel><item>
      <title>GDP, (Second Estimate) and Corporate Profits, 3rd Quarter 2026</title>
      <link>https://www.bea.gov/news/2026/gdp-second-estimate</link>
      <description><![CDATA[<p>Real gross domestic product (GDP) increased at an annual rate of 4.3 percent in the third quarter of 2026, according to the second estimate released today by the U.S. Bureau of Economic Analysis.</p>]]></description>
      <pubDate>Wed, 25 Nov 2026 08:30:00 EST</pubDate>
    </item></channel></rss>`,
    bea,
  );
  assert.equal(articles[0].category, "Economy");
  assert.match(articles[0].description ?? "", /^Real gross domestic product/);
});

test("duplicate links and an empty refresh do not remove saved releases", () => {
  assert.ok(fed);
  const first = parseNewsFeed(
    `<rss><channel><item>
      <title>Federal Reserve issues FOMC statement</title>
      <link>https://www.federalreserve.gov/newsevents/pressreleases/monetary20261028a.htm</link>
      <pubDate>Wed, 28 Oct 2026 18:00:00 GMT</pubDate>
    </item></channel></rss>`,
    fed,
  );
  const second = parseNewsFeed(
    `<rss><channel><item>
      <title>Federal Reserve issues FOMC statement</title>
      <link>http://www.federalreserve.gov/newsevents/pressreleases/monetary20261028a.htm/</link>
      <description>The Federal Open Market Committee decided to maintain the target range for the federal funds rate. The decision was unanimous.</description>
      <pubDate>Wed, 28 Oct 2026 18:00:00 GMT</pubDate>
    </item></channel></rss>`,
    fed,
  );
  const merged = mergeNews(first, second);
  assert.equal(merged.length, 1);
  assert.match(merged[0].description ?? "", /federal funds rate/);
  assert.deepEqual(mergeNews(merged, []), merged);
});

test("a near-duplicate headline from the same publisher is not added twice", () => {
  const saved = {
    url: "https://www.sec.gov/newsroom/press-releases/2026-1",
    title: "SEC proposes compensation disclosure reforms",
    publisher: "U.S. Securities and Exchange Commission",
    publishedAt: "2026-11-13T16:57:00.000Z",
    description: null,
    category: "Stocks" as const,
    tickers: [],
    sourceId: "sec-press",
  };
  const incoming = { ...saved, url: "https://www.sec.gov/newsroom/press-releases/2026-1-copy", title: "SEC proposes compensation disclosure reforms!" };
  assert.equal(mergeNews([saved], [incoming]).length, 1);
});

test("a relative publisher link is resolved against the feed", () => {
  const source = NEWS_SOURCES.find((item) => item.id === "eia-press");
  assert.ok(source);
  const articles = parseNewsFeed(
    `<rss><channel><item>
      <title>EIA raises November natural gas storage forecast after warm start to month</title>
      <link>/pressroom/releases/press594.php</link>
      <pubDate>Tue, 10 Nov 2026 12:00:00 EST</pubDate>
      <description>The U.S. Energy Information Administration expects almost 70 billion cubic feet more natural gas to be in storage at the end of November than it forecast in October.</description>
    </item></channel></rss>`,
    source,
  );
  assert.equal(articles[0]?.url, "https://www.eia.gov/pressroom/releases/press594.php");
  assert.equal(articles[0]?.category, "Commodities");
});

test("category keywords stay specific", () => {
  assert.equal(categoryFor("Corporate profits increased in the third quarter", "Profits from current production increased.", "Economy"), "Earnings");
  assert.equal(categoryFor("Semiconductor equipment spending rose", "Artificial intelligence demand was cited.", "Commodities"), "Technology");
  assert.equal(categoryFor("Regular gasoline prices were mixed", "Retail gasoline and diesel prices changed.", "Economy"), "Commodities");
});
