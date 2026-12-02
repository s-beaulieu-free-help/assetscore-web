import type { ScoreObservation } from "@/lib/score-history";

export const WATCH_OVERALL_MOVE = 5;
export const WATCH_PILLAR_DROP = 8;

const PILLAR_FIELDS = [
  ["Value", "value"],
  ["Growth", "growth"],
  ["Quality", "quality"],
  ["Financial Health", "health"],
  ["Momentum", "momentum"],
] as const;

export function watchlistNotices(
  current: { score: number | null; pillars: { label: string; score: number | null }[] },
  previous: Pick<ScoreObservation, "asOf" | "score" | "value" | "growth" | "quality" | "health" | "momentum"> | null,
) {
  if (!previous) return [];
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
