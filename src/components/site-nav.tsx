"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { AnalyzeStockLink } from "@/components/analyze-stock-link";

const linkClass = "text-[13px] tracking-[-0.01em] transition-colors hover:text-foreground";

function itemClass(active: boolean) {
  return `${linkClass} ${active ? "text-foreground" : "text-muted"}`;
}

export function SiteNav({ compact = false }: { compact?: boolean }) {
  const pathname = usePathname();
  const home = pathname === "/";
  const rankings = pathname.startsWith("/rankings");
  const screener = pathname.startsWith("/screener");
  const about = pathname.startsWith("/about");

  if (compact) {
    return (
      <>
        <Link href="/#top-rated" aria-current={rankings ? "page" : undefined} className={itemClass(rankings)}>
          Top Rated
        </Link>
        <Link href="/screener" aria-current={screener ? "page" : undefined} className={itemClass(screener)}>
          Screener
        </Link>
      </>
    );
  }

  return (
    <nav className="hidden items-center gap-7 md:flex" aria-label="Primary">
      <AnalyzeStockLink markCurrent className={itemClass(home)}>
        Home
      </AnalyzeStockLink>
      <Link href="/#top-rated" aria-current={rankings ? "page" : undefined} className={itemClass(rankings)}>
        Top Rated
      </Link>
      <Link href="/screener" aria-current={screener ? "page" : undefined} className={itemClass(screener)}>
        Stock Screener
      </Link>
      <Link href="/#features" className={itemClass(false)}>
        Features
      </Link>
      <Link href="/about" aria-current={about ? "page" : undefined} className={itemClass(about)}>
        About
      </Link>
    </nav>
  );
}
