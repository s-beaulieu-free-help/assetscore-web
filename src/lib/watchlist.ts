import type { ScoreObservation } from "@/lib/score-history";
import type { MethodologyVersion } from "@/lib/score";

export const WATCH_OVERALL_MOVE = 5;
export const WATCH_PILLAR_DROP = 8;
export const METHODOLOGY_CHANGED_NOTICE =
  "The scoring methodology changed. A comparable observation is not yet available.";

const PILLAR_FIELDS = [
  ["Value", "value"],
  ["Growth", "growth"],
  ["Quality", "quality"],
  ["Financial Health", "health"],
  ["Momentum", "momentum"],
] as const;

export function labeledMethodologyVersion(value: string | null | undefined): MethodologyVersion | null {
  if (value === "1" || value === "2" || value === "3" || value === "4" || value === "5") return value;
  return null;
}

export function watchlistNotices(
  current: {
    score: number | null;
    pillars: { label: string; score: number | null }[];
    methodologyVersion?: string | null;
  },
  previous: (Pick<ScoreObservation, "asOf" | "score" | "value" | "growth" | "quality" | "health" | "momentum"> & {
    methodologyVersion?: string | null;
  }) | null,
) {
  if (!previous) return [];
  const currentVersion = labeledMethodologyVersion(current.methodologyVersion);
  const previousVersion = labeledMethodologyVersion(previous.methodologyVersion);
  if (!currentVersion || !previousVersion || currentVersion !== previousVersion) {
    return [METHODOLOGY_CHANGED_NOTICE];
  }
  const notices: string[] = [];
  if (current.score != null && Math.abs(current.score - previous.score) >= WATCH_OVERALL_MOVE) {
    notices.push(`AssetScore moved from ${previous.score} on ${previous.asOf} to ${current.score}.`);
  }
  for (const [label, field] of PILLAR_FIELDS) {
    const before = previous[field];
    const now = current.pillars.find((pillar) => pillar.label === label)?.score;
    if (before == null || now == null || before - now < WATCH_PILLAR_DROP) continue;
    notices.push(`${label} fell from ${before} to ${now}.`);
  }
  return notices;
}
