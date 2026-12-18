import type { Metadata } from "next";
import { after } from "next/server";
import { notFound } from "next/navigation";
import { StockView } from "@/components/stock-view";
import { UpgradeNote } from "@/components/upgrade-note";
import { readAnalyticsConsent, recordConsentedEvent, recordDailyCount } from "@/lib/analytics";
import { loadAccess, recordStockEvaluation } from "@/lib/billing/access";
import { buildStockPage, FmpNotFoundError } from "@/lib/fmp";
import { ranksForSymbol } from "@/lib/rankings";
import { historyForSymbolResolved } from "@/lib/score-history";
import { shareMetadata } from "@/lib/seo";
import { getStockSnapshot } from "@/lib/stock-snapshot";
import { parseTicker } from "@/lib/stocks";
import { ValidatedSnapshotError } from "@/lib/validated-snapshot";
import { loadViewer } from "@/lib/viewer";

type StockPageProps = {
  params: Promise<{ ticker: string }>;
  searchParams: Promise<{ welcome?: string }>;
};

export async function generateMetadata({ params }: StockPageProps): Promise<Metadata> {
  const { ticker: raw } = await params;
  const ticker = parseTicker(raw);
  if (!ticker) return { title: "Stock not found · AssetScore" };

  try {
    const snapshot = await getStockSnapshot(ticker);
    const stock = buildStockPage(snapshot);
    const title = `${stock.name} (${stock.ticker}) Stock Analysis & AssetScore | AssetScore`;
    const description =
      stock.score == null
        ? `${stock.name} (${stock.ticker}) stock analysis: value, growth, quality, financial health, and momentum. A score is omitted when the required figures are missing. Research, not a forecast.`
        : `${stock.name} (${stock.ticker}) AssetScore is ${stock.score} (${stock.band}). See value, growth, quality, financial health, and momentum from the latest annual figures and quote. Research, not a forecast.`;
    return shareMetadata({ title, description, path: `/stocks/${stock.ticker}` });
  } catch {
    return shareMetadata({
      title: `${ticker} · AssetScore`,
      description: `AssetScore research for ${ticker}: the 0–100 score, five pillars, and the latest reported figures.`,
      path: `/stocks/${ticker}`,
    });
  }
}

export default async function StockPage({ params, searchParams }: StockPageProps) {
  const { ticker: raw } = await params;
  const welcome = (await searchParams).welcome === "1";
  const ticker = parseTicker(raw);
  if (!ticker) notFound();

  const [{ user }, access, snapshot, scoreHistory] = await Promise.all([
    loadViewer(),
    loadAccess(),
    getStockSnapshot(ticker).catch((error: unknown) => {
      if (error instanceof FmpNotFoundError) return null;
      if (error instanceof ValidatedSnapshotError && error.status === 404) return null;
      throw error;
    }),
    historyForSymbolResolved(ticker),
  ]);
  if (access.isFree) {
    const gate = await recordStockEvaluation(ticker);
    if (!gate.allowed) {
      return (
        <UpgradeNote
          title="Evaluate more investment opportunities."
          copy="The Free plan includes 10 stock evaluations each calendar month. This month's 10 are used. A company you already opened this month does not count again."
        />
      );
    }
  }

  if (!snapshot) notFound();

  // Consent must be read while the request is live — not inside after().
  const consented = await readAnalyticsConsent();
  after(() => {
    void recordDailyCount("stock_page_view", { consented });
  });
  if (user) {
    const userId = user.id;
    after(() => {
      void recordConsentedEvent("first_stock_evaluation", undefined, { consented, userId });
    });
    if (access.isFree) {
      after(() => {
        void recordConsentedEvent("free_activity", undefined, { consented, userId });
      });
    }
  }

  return (
    <StockView
      stock={buildStockPage(snapshot)}
      ranks={ranksForSymbol(snapshot.symbol)}
      scoreHistory={scoreHistory}
      showAds={access.shouldDisplayAds}
      signedIn={Boolean(user)}
      welcome={welcome && Boolean(user)}
    />
  );
}
