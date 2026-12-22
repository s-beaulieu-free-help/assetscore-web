import type { Metadata } from "next";
import { after } from "next/server";
import { notFound } from "next/navigation";
import { StockView } from "@/components/stock-view";
import { UpgradeNote } from "@/components/upgrade-note";
import { readAnalyticsConsent, recordConsentedEvent, recordDailyCount } from "@/lib/analytics";
import { loadAccess, recordStockEvaluation } from "@/lib/billing/access";
import { buildStockPage } from "@/lib/fmp";
import { ranksForSymbol } from "@/lib/rankings";
import { historyForSymbolResolved } from "@/lib/score-history";
import { shareMetadata } from "@/lib/seo";
import { getStockSnapshot } from "@/lib/stock-snapshot";
import { parseTicker } from "@/lib/stocks";
import { ValidatedSnapshotError } from "@/lib/validated-snapshot";
import { loadViewer } from "@/lib/viewer";
import { classifyPopulation } from "@/lib/universe-population";
import { loadProductionOnDemandPage } from "@/lib/on-demand-page";
import { OnDemandStockState } from "@/components/on-demand-stock-state";
import { CuratedUnavailableState } from "@/components/curated-unavailable-state";
import { curatedUnavailableMember } from "@/lib/curated-availability";

type StockPageProps = {
  params: Promise<{ ticker: string }>;
  searchParams: Promise<{ welcome?: string }>;
};

export async function generateMetadata({ params }: StockPageProps): Promise<Metadata> {
  const { ticker: raw } = await params;
  const ticker = parseTicker(raw);
  if (!ticker) return { title: "Stock not found · AssetScore" };

  try {
    if (classifyPopulation(ticker) === "on_demand") {
      const onDemand = await loadProductionOnDemandPage(ticker);
      if (!onDemand.snapshot) {
        return shareMetadata({
          title: `${ticker} · AssetScore`,
          description: onDemand.message,
          path: `/stocks/${ticker}`,
        });
      }
      const stock = buildStockPage(onDemand.snapshot);
      const title = `${stock.name} (${stock.ticker}) Stock Analysis & AssetScore | AssetScore`;
      return shareMetadata({
        title,
        description: `${stock.name} (${stock.ticker}) stock analysis from stored on-demand data.`,
        path: `/stocks/${stock.ticker}`,
      });
    }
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

  if (classifyPopulation(ticker) === "on_demand") {
    const [{ user }, access, onDemand, scoreHistory] = await Promise.all([
      loadViewer(),
      loadAccess(),
      loadProductionOnDemandPage(ticker),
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
    if (!onDemand.snapshot) {
      return <OnDemandStockState ticker={ticker} message={onDemand.message} lastUpdated={onDemand.lastUpdated} />;
    }
    return (
      <StockView
        stock={buildStockPage(onDemand.snapshot)}
        ranks={ranksForSymbol(onDemand.snapshot.symbol)}
        scoreHistory={scoreHistory}
        showAds={access.shouldDisplayAds}
        signedIn={Boolean(user)}
        welcome={welcome && Boolean(user)}
        dataNotice={
          onDemand.stale
            ? `${onDemand.message} Cached data as of ${onDemand.lastUpdated ?? onDemand.snapshot.priceDate ?? "an unreturned market session"}.`
            : onDemand.status === "partial"
              ? onDemand.message
              : null
        }
      />
    );
  }

  const [{ user }, access, snapshot, scoreHistory] = await Promise.all([
    loadViewer(),
    loadAccess(),
    getStockSnapshot(ticker).catch((error: unknown) => {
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

  if (!snapshot) {
    const unavailable = curatedUnavailableMember(ticker);
    if (!unavailable) notFound();
    return (
      <CuratedUnavailableState
        ticker={unavailable.ticker}
        name={unavailable.name}
        indexes={unavailable.indexes}
        publishedScore={unavailable.publishedScore}
        methodologyVersion={unavailable.methodologyVersion}
      />
    );
  }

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
      dataNotice={
        snapshot.quoteFreshness === "stale"
          ? `This quote is stale. Showing the latest stored end-of-day close${snapshot.cacheRetrievedAt ? ` retrieved ${snapshot.cacheRetrievedAt}` : ""}.`
          : snapshot.cacheRetrievedAt
            ? null
            : "A quote retrieval timestamp was not returned."
      }
    />
  );
}
