import Link from "next/link";
import { HEADLINE_SCORE_SUMMARY } from "@/lib/score";

const sources = [
  {
    pillar: "Value",
    source:
      "Trailing twelve-month price-to-earnings ratio. A lower positive multiple scores higher. Zero or negative trailing earnings leave Value out. A positive multiple is left out when operating earnings are negative.",
  },
  { pillar: "Growth", source: "Year-over-year revenue growth from the latest annual comparison. Faster growth scores higher." },
  {
    pillar: "Quality",
    source:
      "Annual net profit margin. A wider margin scores higher. When the net margin is positive only because operating earnings are negative, Quality uses the operating margin.",
  },
  {
    pillar: "Financial Health",
    source:
      "Annual liquidity and leverage together. A current ratio, cash coverage, or quick ratio is not enough by itself, and neither is debt alone. Negative shareholders' equity scores as a warning, not as low debt.",
  },
  {
    pillar: "Momentum",
    source: "Latest quote price between the 52-week low and high. A price near the high scores higher. If that range is missing, Momentum can use the change versus an earlier close.",
  },
];

export function HowItsScored({
  className = "",
  summary = HEADLINE_SCORE_SUMMARY,
}: {
  className?: string;
  summary?: string;
}) {
  return (
    <details className={`rounded-xl border border-line bg-white/[0.03] px-4 py-3 ${className}`}>
      <summary className="cursor-pointer text-sm font-medium tracking-[-0.01em] text-foreground">How it&apos;s scored</summary>
      <div className="mt-3 space-y-3 text-sm leading-6 text-muted">
        <p>{summary}</p>
        <p>Value uses the latest quote and trailing twelve-month earnings. The other statement figures are the latest annual results.</p>
        <ul className="space-y-2">
          {sources.map((item) => (
            <li key={item.pillar}>
              <span className="text-foreground">{item.pillar}.</span> {item.source}
            </li>
          ))}
        </ul>
        <p>
          Banks, insurers, and real estate investment trusts stay in the universe and remain unscored until
          sector-appropriate metrics are stored. General-company ratios are not used as substitutes, and missing
          pillars are not given extra weight.
        </p>
        <p>
          <Link href="/methodology" className="text-foreground hover:text-accent">
            Full methodology
          </Link>
        </p>
      </div>
    </details>
  );
}
