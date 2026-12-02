import Link from "next/link";
import { AccountNav } from "@/components/account-nav";
import { AnalyzeStockLink } from "@/components/analyze-stock-link";
import { BrandLogo } from "@/components/brand-logo";
import { SiteNav } from "@/components/site-nav";

export function SiteHeaderBar({ name, notice = null }: { name: string | null; notice?: string | null }) {
  return (
    <header className="sticky top-0 z-40 border-b border-line bg-background/80 backdrop-blur-md">
      <div className="mx-auto flex min-h-16 w-full max-w-6xl flex-wrap items-center justify-between gap-x-5 gap-y-2 px-6">
        <Link href="/" className="flex min-w-0 items-center gap-2.5">
          <BrandLogo priority />
          <span className="truncate text-[13px] font-medium tracking-[-0.02em]">
            AssetScore
            <span className="text-muted">.net</span>
          </span>
        </Link>
        <SiteNav />
        <div className="flex w-full min-w-0 items-center gap-3 overflow-x-auto md:w-auto md:justify-end md:overflow-visible">
          <span className="contents md:hidden">
            <SiteNav compact />
          </span>
          <AccountNav name={name} notice={notice} />
          <AnalyzeStockLink className="inline-flex h-8 shrink-0 items-center rounded-full bg-accent px-3.5 text-[13px] font-medium tracking-[-0.01em] text-ink transition hover:brightness-110">
            Analyze a Stock
          </AnalyzeStockLink>
        </div>
      </div>
    </header>
  );
}
