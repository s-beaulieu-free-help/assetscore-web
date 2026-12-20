import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { MarketDataSource } from "@/components/market-data-status";

export function OnDemandStockState({
  ticker,
  message,
  lastUpdated,
}: {
  ticker: string;
  message: string;
  lastUpdated: string | null;
}) {
  return (
    <div>
      <SiteHeader />
      <main className="mx-auto w-full max-w-6xl px-6 pt-10 pb-24">
        <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase">On-demand stock</p>
        <h1 className="mt-4 text-4xl font-medium tracking-[-0.04em]">{ticker}</h1>
        <MarketDataSource fetchedAt={lastUpdated} />
        <p className="mt-6 max-w-xl text-sm leading-6 text-muted">{message}</p>
        <p className="mt-4 max-w-xl text-sm leading-6 text-muted">
          Missing figures are left blank. A score is omitted when the required inputs are unavailable.
        </p>
      </main>
      <SiteFooter />
    </div>
  );
}
