import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";

export function CuratedUnavailableState({
  ticker,
  name,
  indexes,
  publishedScore,
  methodologyVersion,
}: {
  ticker: string;
  name: string;
  indexes: string[];
  publishedScore: number | null;
  methodologyVersion: string | null;
}) {
  const membership = indexes.length ? indexes.join(", ") : "the published universe";
  return (
    <div>
      <SiteHeader />
      <main className="mx-auto w-full max-w-6xl px-6 pt-10 pb-24">
        <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase">Published universe</p>
        <h1 className="mt-4 text-4xl font-medium tracking-[-0.04em]">{name}</h1>
        <p className="mt-2 font-mono text-sm text-muted">{ticker}</p>
        <p className="mt-6 max-w-xl text-sm leading-6 text-muted">
          Current market data is unavailable for {ticker}. No eligible latest price is stored, so a current score is not calculated.
        </p>
        <p className="mt-4 max-w-xl text-sm leading-6 text-muted">
          {name} remains in {membership}. Missing figures are left blank. They are not filled with a guess.
        </p>
        {publishedScore != null ? (
          <p className="mt-4 max-w-xl text-sm leading-6 text-muted">
            The previously published AssetScore is {publishedScore}
            {methodologyVersion ? `, methodology ${methodologyVersion}` : ""}. That carried-forward score is not a current methodology 4 score.
          </p>
        ) : (
          <p className="mt-4 max-w-xl text-sm leading-6 text-muted">No published score is available for {ticker}.</p>
        )}
      </main>
      <SiteFooter />
    </div>
  );
}
