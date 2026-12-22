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
const MATCH_LIMIT = Math.log(1.55);

function finite(value: number | null | undefined) {
  return value != null && Number.isFinite(value) ? value : null;
}

type Jump = { date: string; jump: number; index: number };

/**
 * A split is accepted only when the observed close ratio is closer to the
 * published factor than to an ordinary session, and the residual move stays
 * inside a session-sized band. A residual such as 1.191 after an 8-for-1
 * event is market movement, not a reason to reject the event.
 */
function tightSplitJump(jump: number, factor: number): "apply" | "already-reflected" | "ambiguous" {
  if (!(jump > 0) || !(factor > 0)) return "ambiguous";
  const residual = jump / factor;
  if (residual >= 0.97 && residual <= 1.03) return "apply";
  if (jump >= 0.97 && jump <= 1.03) return "already-reflected";
  return Math.abs(Math.log(jump)) <= MATCH_LIMIT ? "already-reflected" : "ambiguous";
}

export function classifySplitJump(jump: number, factor: number): "apply" | "already-reflected" | "ambiguous" {
  if (!(jump > 0) || !(factor > 0) || !Number.isFinite(jump) || !Number.isFinite(factor)) return "ambiguous";
  const distanceToFactor = Math.abs(Math.log(jump / factor));
  const distanceToOne = Math.abs(Math.log(jump));
  if (distanceToFactor <= MATCH_LIMIT && distanceToFactor + 1e-12 < distanceToOne) return "apply";
  if (distanceToOne <= MATCH_LIMIT && distanceToOne + 1e-12 < distanceToFactor) return "already-reflected";
  return "ambiguous";
}

export function planAdjustments(bars: RawBar[], events: SplitEvent[]): AdjustmentDecision[] {
  const ordered = [...bars].sort((left, right) => left.date.localeCompare(right.date));
  const jumps: Jump[] = ordered.slice(1).map((bar, index) => ({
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
      const window = jumps.filter((item) => nearIndex !== -1 && item.index <= nearIndex && item.index >= nearIndex - 8 && !usedDates.has(item.date));
      const large = factor >= 2 || factor <= 0.5;
      const classified = window.map((item) => ({
        item,
        kind: large ? classifySplitJump(item.jump, factor) : tightSplitJump(item.jump, factor),
      }));
      const nearbyApply = classified.filter((entry) => entry.kind === "apply");
      const nearbyAmbiguous = classified.filter((entry) => entry.kind === "ambiguous");
      let chosen: Jump | null = nearbyApply.length === 1 ? nearbyApply[0].item : null;
      let action: AdjustmentDecision["action"] = chosen ? "apply" : "already-reflected";
      let reason = chosen
        ? "One nearby session moved by the published factor, and the residual move is consistent with ordinary trading."
        : "No nearby session moved by the published factor, so the close series is left unchanged.";

      if (nearbyApply.length > 1) {
        return decision(event, factor, "", null, "ambiguous", "More than one nearby session matches the factor, so no adjustment is applied.");
      }

      if (!chosen && nearbyAmbiguous.length > 0 && (factor >= 2 || factor <= 0.5)) {
        const unexplained = nearbyAmbiguous.filter((entry) => Math.abs(Math.log(entry.item.jump)) > MATCH_LIMIT);
        if (unexplained.length === 1 && nearbyApply.length === 0) {
          return decision(
            event,
            factor,
            unexplained[0].item.date,
            unexplained[0].item.jump,
            "ambiguous",
            "The nearby price change is neither an ordinary session nor a clean match to the published factor.",
          );
        }
        if (unexplained.length > 1) {
          return decision(event, factor, "", null, "ambiguous", "More than one nearby session is ambiguous relative to the published factor.");
        }
      }

      if (!chosen && (factor >= 2 || factor <= 0.5)) {
        const unused = jumps.filter((item) => !usedDates.has(item.date) && Math.abs(Date.parse(item.date) - Date.parse(event.date)) <= 400 * DAY_MS);
        const broaderApply = unused.filter((item) => (large ? classifySplitJump(item.jump, factor) : tightSplitJump(item.jump, factor)) === "apply");
        if (broaderApply.length === 1) {
          chosen = broaderApply[0];
          action = "apply";
          reason = "The only matching price jump is near the published date, so that session is the effective date.";
        } else if (broaderApply.length > 1) {
          action = "ambiguous";
          reason = "More than one session matches the factor, so no adjustment is applied.";
        }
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

/** Adjacent closes that still differ by a split-sized ratio are not a continuous series. */
export function hasSplitSizedDiscontinuity(closes: Array<number | null | undefined>): boolean {
  const values = closes.filter((value): value is number => value != null && Number.isFinite(value) && value > 0);
  for (let index = 1; index < values.length; index += 1) {
    const ratio = values[index - 1] / values[index];
    if (ratio >= 1.8 || ratio <= 1 / 1.8) return true;
  }
  return false;
}

export function historyNeedsBlock(decisions: AdjustmentDecision[], normalizedCloses: Array<number | null | undefined>): boolean {
  if (decisions.some((item) => item.action === "ambiguous")) return true;
  return hasSplitSizedDiscontinuity(normalizedCloses);
}

/**
 * Rebuilds normalized bars from the original raw provider series.
 * A second pass over an already normalized series must start from raw bars,
 * otherwise an already-reflected decision would be the only safe outcome.
 */
export function rebuildNormalizedHistory(rawBars: RawBar[], events: SplitEvent[]) {
  const decisions = planAdjustments(rawBars, events);
  const bars = normalizeBars(rawBars, decisions);
  return {
    decisions,
    bars,
    blocked: historyNeedsBlock(
      decisions,
      bars.map((bar) => bar.close),
    ),
  };
}
