// Temporary publication gate. Scheduled publication stays suspended until a reviewed
// commit removes this gate and the matching gate job in publish-rankings.yml.
export const RANKING_PUBLICATION_CONFIRMATION = "PUBLISH RANKINGS";
export const RANKING_PUBLICATION_CONFIRMATION_ENV = "ASSETSCORE_RANKING_PUBLISH_CONFIRM";

export const SCHEDULED_PUBLICATION_SUSPENDED_MESSAGE =
  "Automatic ranking publication is temporarily suspended pending explicit authorization. Nothing was published, written, committed or pushed.";

export type RankingPublicationGate = { allowed: true } | { allowed: false; reason: string };

export function rankingPublicationGate(env: Record<string, string | undefined>): RankingPublicationGate {
  const event = env.GITHUB_EVENT_NAME;
  if (event === "schedule") return { allowed: false, reason: SCHEDULED_PUBLICATION_SUSPENDED_MESSAGE };
  if (env.GITHUB_ACTIONS === "true" && event !== "workflow_dispatch") {
    return { allowed: false, reason: `Ranking publication refused for the ${event ?? "unknown"} event. Only a confirmed manual dispatch can publish.` };
  }
  if (env[RANKING_PUBLICATION_CONFIRMATION_ENV] !== RANKING_PUBLICATION_CONFIRMATION) {
    return {
      allowed: false,
      reason: `Ranking publication requires ${RANKING_PUBLICATION_CONFIRMATION_ENV} to equal "${RANKING_PUBLICATION_CONFIRMATION}" exactly. Nothing was published.`,
    };
  }
  return { allowed: true };
}
