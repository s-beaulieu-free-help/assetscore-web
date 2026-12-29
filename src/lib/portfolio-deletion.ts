export const DELETION_BLOCKED_SQLSTATE = "LSD01";
export const DELETION_BLOCKED_DB_MESSAGE = "portfolio_guard: deletion is blocked by unresolved legacy shares";

export type DeletionTarget = "holding" | "portfolio" | "account";

export type DeletionError = { message?: string | null; code?: string | null } | null | undefined;

export type DeletionResponse = {
  error: DeletionError;
  data?: unknown;
};

export type DeletionOutcome =
  | { status: "deleted" }
  | { status: "blocked"; message: string }
  | { status: "failed"; message: string };

const SUBJECT: Record<DeletionTarget, string> = {
  holding: "This stock",
  portfolio: "This portfolio",
  account: "Your account",
};

export function isDeletionBlocked(error: DeletionError) {
  if (!error) return false;
  if (error.code === DELETION_BLOCKED_SQLSTATE && error.message === DELETION_BLOCKED_DB_MESSAGE) return true;
  return error.code === "55000";
}

export function deletionBlockedMessage(target: DeletionTarget, error?: DeletionError) {
  if (error?.code === "55000") {
    return `${SUBJECT[target]} was not deleted. The database refused the deletion, and nothing was removed.`;
  }
  return `${SUBJECT[target]} was not deleted. Deletion is blocked because unresolved historical portfolio data remains. These historical share records are preserved, and nothing was removed.`;
}

export function deletionConfirmation(lead: string) {
  return `${lead}\n\nDeletion will be refused if unresolved historical portfolio data remains.`;
}

export function classifyDeletion(target: DeletionTarget, response: DeletionResponse, expectedId?: string): DeletionOutcome {
  if (response.error) {
    if (isDeletionBlocked(response.error)) return { status: "blocked", message: deletionBlockedMessage(target, response.error) };
    const detail = response.error.message?.trim() || "The database did not report a reason.";
    return { status: "failed", message: detail };
  }
  if (expectedId !== undefined) {
    const rows = Array.isArray(response.data) ? response.data : [];
    const removed = rows.some((row) => row && typeof row === "object" && (row as { id?: unknown }).id === expectedId);
    if (!removed) return { status: "failed", message: `${SUBJECT[target]} was not deleted. No matching record was removed.` };
  }
  return { status: "deleted" };
}

export async function performDeletion(
  target: DeletionTarget,
  request: () => PromiseLike<DeletionResponse>,
  expectedId?: string,
): Promise<DeletionOutcome> {
  try {
    return classifyDeletion(target, await request(), expectedId);
  } catch (error) {
    const detail = error instanceof Error && error.message ? error.message : "The deletion request failed.";
    return { status: "failed", message: detail };
  }
}
