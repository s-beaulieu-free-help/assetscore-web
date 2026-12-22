import type { PillarLabel } from "@/lib/score";

export const PILLAR_COPY: Record<
  PillarLabel,
  { measures: string; matters: string; indicators: string; high: string; low: string; watch: string }
> = {
  Value: {
    measures: "Value measures how expensive the shares are compared with trailing twelve-month earnings.",
    matters: "A cheaper multiple leaves more of the score for the business itself. An expensive multiple pulls the score down even when the business is strong.",
    indicators:
      "The indicator is the current price divided by trailing twelve-month diluted earnings. A lower positive multiple scores higher. Zero or negative trailing earnings leave Value out. A positive multiple is left out when operating earnings are negative, so a one-time gain is not treated as a cheap stock.",
    high: "A high Value score means the trailing multiple is modest.",
    low: "A low Value score means the trailing multiple is high.",
    watch: "Watch the trailing price-to-earnings ratio.",
  },
  Growth: {
    measures: "Growth measures how revenue changed from the prior year.",
    matters: "Faster sales growth supports the score. A drop in sales lowers it.",
    indicators: "The indicator is year-over-year revenue growth from the latest annual comparison.",
    high: "A high Growth score means sales rose quickly versus last year.",
    low: "A low Growth score means sales grew slowly or declined.",
    watch: "Watch year-over-year revenue growth.",
  },
  Quality: {
    measures: "Quality measures profitability.",
    matters: "A company that keeps more of each sales dollar as profit scores higher.",
    indicators:
      "The reported annual net profit margin stays visible. Quality uses operating margin when reported profit is positive only because operating earnings are negative, or when a material documented exceptional gain makes net income diverge from operations. A high reported margin cannot produce an excellent score when operating income is missing.",
    high: "A high Quality score means a wide profit margin.",
    low: "A low Quality score means a thin margin, or a loss.",
    watch: "Watch the annual net profit margin.",
  },
  "Financial Health": {
    measures: "Financial Health measures the balance sheet.",
    matters: "Cash that covers near-term bills, and less debt relative to equity, support the score.",
    indicators:
      "The indicators are the annual current ratio, unrestricted cash, debt including long-term debt, and operating cash flow. The current ratio remains visible. A high current ratio alone cannot produce a perfect score. Negative shareholders' equity is a warning, not low debt. Negative operating cash flow lowers the score. Missing debt or cash-flow data cannot create a perfect score.",
    high: "A high Financial Health score means stronger coverage of short-term bills, less debt relative to equity, or both.",
    low: "A low Financial Health score means tighter liquidity, heavier debt, negative equity, or a combination of those.",
    watch: "Watch the annual current ratio and debt compared with equity.",
  },
  Momentum: {
    measures: "Momentum measures the share price, not the financial statements.",
    matters: "It shows whether the latest price is near the high or the low of the past year.",
    indicators:
      "The indicator is the latest price compared with the 52-week low and high. If that range is missing, and enough price history exists, the score uses the change versus an earlier close.",
    high: "A high Momentum score means the price is close to the 52-week high.",
    low: "A low Momentum score means the price is close to the 52-week low.",
    watch: "Watch where the price sits between the 52-week low and high.",
  },
};
