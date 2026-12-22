export const NORMALIZATION_VERSION = "1";

export type RawBar = {
  date: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number;
  volume: number | null;
};

export type SplitEvent = {
  symbol: string;
  date: string;
  factor: number;
};

export type AdjustmentDecision = {
  symbol: string;
  publishedDate: string;
  factor: number | null;
  effectiveDate: string;
  observedJump: number | null;
  action: "apply" | "already-reflected" | "ambiguous" | "ignored";
  reason: string;
};

export type NormalizedBar = RawBar & {
  rawClose: number;
  factor: number;
};

const DAY_MS = 86_400_000;

function finite(value: number | null | undefined) {
  return value != null && Number.isFinite(value) ? value : null;
}

export function planAdjustments(bars: RawBar[], events: SplitEvent[]): AdjustmentDecision[] {
  const ordered = [...bars].sort((left, right) => left.date.localeCompare(right.date));
  const jumps = ordered.slice(1).map((bar, index) => ({
    date: bar.date,
    jump: ordered[index].close / bar.close,
    index: index + 1,
  }));
  const usedDates = new Set<string>();
  return [...events]
    .sort((left, right) => left.date.localeCompare(right.date))
    .map((event) => {
      const factor = finite(event.factor);
      if (factor == null || factor === 1 || (factor < 1.15 && factor > 0.87)) {
        return decision(event, factor, "", null, "ignored", "The factor is too close to one to distinguish from an ordinary session.");
      }
      const nearIndex = ordered.findIndex((bar) => bar.date >= event.date);
      const window = jumps.filter((item) => nearIndex !== -1 && item.index <= nearIndex && item.index >= nearIndex - 8);
      // Large splits can move the close by the published factor and still finish the session well away from a clean multiple.
      const tolerance: [number, number] = factor >= 2 || factor <= 0.5 ? [0.55, 1.55] : [0.97, 1.03];
      const fit = (pool: typeof jumps) => pool.filter((item) => {
        const ratio = item.jump / factor;
        return ratio >= tolerance[0] && ratio <= tolerance[1];
      });
      const nearby = fit(window);
      let chosen = nearby.length === 1 ? nearby[0] : null;
      let action: AdjustmentDecision["action"] = chosen ? "apply" : "already-reflected";
      let reason = chosen
        ? "One nearby session moved by the published factor."
        : "No nearby session moved by the published factor, so the close series is left unchanged.";
      if (!chosen && (factor >= 2 || factor <= 0.5)) {
        const unused = fit(jumps).filter((item) => !usedDates.has(item.date) && Math.abs(Date.parse(item.date) - Date.parse(event.date)) <= 400 * DAY_MS);
        if (unused.length === 1) {
          chosen = unused[0];
          action = "apply";
          reason = "The only matching price jump is near the published date, so that session is the effective date.";
        } else if (unused.length > 1) {
          action = "ambiguous";
          reason = "More than one session matches the factor, so no adjustment is applied.";
        }
      } else if (nearby.length > 1) {
        action = "ambiguous";
        reason = "More than one nearby session matches the factor, so no adjustment is applied.";
        chosen = null;
      }
      if (chosen) usedDates.add(chosen.date);
      return decision(event, factor, chosen?.date ?? "", chosen?.jump ?? null, action, reason);
    });
}

function decision(
  event: SplitEvent,
  factor: number | null,
  effectiveDate: string,
  observedJump: number | null,
  action: AdjustmentDecision["action"],
  reason: string,
): AdjustmentDecision {
  return { symbol: event.symbol, publishedDate: event.date, factor, effectiveDate, observedJump, action, reason };
}

export function splitFactorOn(date: string, decisions: AdjustmentDecision[]) {
  return decisions
    .filter((decision) => decision.action === "apply" && decision.factor != null && date < decision.effectiveDate)
    .reduce((product, decision) => product * (decision.factor as number), 1);
}

export function normalizeBars(bars: RawBar[], decisions: AdjustmentDecision[]): NormalizedBar[] {
  return [...bars]
    .sort((left, right) => left.date.localeCompare(right.date))
    .map((bar) => {
      const factor = splitFactorOn(bar.date, decisions);
      return {
        ...bar,
        rawClose: bar.close,
        open: bar.open == null ? null : bar.open / factor,
        high: bar.high == null ? null : bar.high / factor,
        low: bar.low == null ? null : bar.low / factor,
        close: bar.close / factor,
        volume: bar.volume,
        factor,
      };
    });
}
