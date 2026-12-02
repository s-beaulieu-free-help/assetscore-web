"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createSupabaseBrowser } from "@/lib/supabase/browser";
import { rememberStaySignedIn } from "@/lib/supabase/stay-signed-in";

const linkClass = "text-[13px] tracking-[-0.01em] text-muted transition-colors hover:text-foreground";

export function AccountNav({ name, notice = null }: { name: string | null; notice?: string | null }) {
  const router = useRouter();
  const pathname = usePathname();
  function accountLink(href: string, label: string) {
    const active = pathname === href || pathname.startsWith(`${href}/`);
    return (
      <Link href={href} aria-current={active ? "page" : undefined} className={active ? "text-[13px] tracking-[-0.01em] text-foreground" : linkClass}>
        {label}
      </Link>
    );
  }

  async function logout() {
    const supabase = createSupabaseBrowser();
    await supabase.auth.signOut();
    rememberStaySignedIn(false);
    router.push("/");
    router.refresh();
  }

  if (!name) {
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Link href="/login" className={linkClass}>
          Log in
        </Link>
        <Link
          href="/register"
          className="inline-flex h-8 items-center rounded-full border border-line px-3 text-[13px] tracking-[-0.01em] text-foreground transition hover:bg-white/[0.04]"
        >
          Register
        </Link>
      </div>
    );
  }

  return (
    <div className="flex max-w-full flex-wrap items-center gap-x-3 gap-y-2">
      {notice ? (
        <Link href="/pricing" className={linkClass}>
          {notice}
        </Link>
      ) : null}
      {accountLink("/favorites", "Favorites")}
      {accountLink("/portfolios", "Portfolios")}
      {accountLink("/markets", "US Markets")}
      <Link
        href="/account"
        aria-current={pathname.startsWith("/account") ? "page" : undefined}
        className={`${pathname.startsWith("/account") ? "text-[13px] tracking-[-0.01em] text-foreground" : linkClass} max-w-28 truncate`}
      >
        {name}
      </Link>
      <button type="button" onClick={logout} className={linkClass}>
        Log out
      </button>
    </div>
  );
}
