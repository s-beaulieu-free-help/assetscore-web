export const RESTRICTED_DATABASE_NAME = "postgres";
export const RESTRICTED_DATABASE_READ_ONLY_SQL =
  "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY";
export const RESTRICTED_DATABASE_IDENTITY_SQL =
  "select current_user as current_user, current_database() as current_database, current_setting('transaction_read_only') as transaction_read_only";

export type RestrictedDatabaseIdentityRow = {
  current_user?: unknown;
  current_database?: unknown;
  transaction_read_only?: unknown;
  current_setting?: unknown;
};

export type RestrictedDatabasePoolClient = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
  release: (err?: Error | boolean) => void;
};

export type RestrictedDatabasePool = {
  connect: () => Promise<RestrictedDatabasePoolClient>;
};

export function assertRestrictedDatabaseIdentity(
  row: RestrictedDatabaseIdentityRow | undefined,
  expectedUser: string,
  failureMessage: string,
) {
  const currentUser = String(row?.current_user ?? "").trim();
  const currentDatabase = String(row?.current_database ?? "").trim();
  const readOnly = String(row?.transaction_read_only ?? row?.current_setting ?? "")
    .trim()
    .toLowerCase();
  if (
    currentUser !== expectedUser ||
    currentDatabase !== RESTRICTED_DATABASE_NAME ||
    readOnly !== "on"
  ) {
    throw new Error(failureMessage);
  }
}

export const CANONICAL_IDENTITY_EVENT = "canonical_identity_verification";
export const CANONICAL_IDENTITY_ADAPTER = "canonical";
const IDENTITY_VALUE_PATTERN = /^[A-Za-z0-9_]+$/;
const IDENTITY_VALUE_MAX_LENGTH = 63;

export type CanonicalIdentityReason =
  | "identity_accepted"
  | "role_mismatch"
  | "database_mismatch"
  | "read_only_mismatch"
  | "identity_query_failed"
  | "identity_value_unprintable";

export type CanonicalIdentityEvent = {
  event: typeof CANONICAL_IDENTITY_EVENT;
  schema_version: 1;
  adapter: typeof CANONICAL_IDENTITY_ADAPTER;
  outcome: "accepted" | "rejected";
  reason: CanonicalIdentityReason;
  current_user?: string;
  current_database?: string;
  transaction_read_only?: string;
  expected_user: string;
  expected_database: typeof RESTRICTED_DATABASE_NAME;
  expected_read_only: "on";
  same_client: true;
  application_query_started: false;
  client_discarded: boolean;
  vercel_deployment_id?: string;
  vercel_git_commit_sha?: string;
  event_id: string;
};

export type RestrictedDatabaseIdentityObserver = (event: CanonicalIdentityEvent) => void;

export function sanitizeRestrictedIdentityValue(value: unknown): string | null {
  const text = String(value ?? "").trim();
  if (!text || text.length > IDENTITY_VALUE_MAX_LENGTH || !IDENTITY_VALUE_PATTERN.test(text)) {
    return null;
  }
  return text;
}

function observedIdentityFields(row: RestrictedDatabaseIdentityRow | undefined) {
  const rawUser = String(row?.current_user ?? "").trim();
  const rawDatabase = String(row?.current_database ?? "").trim();
  const rawReadOnly = String(row?.transaction_read_only ?? row?.current_setting ?? "")
    .trim()
    .toLowerCase();
  return {
    rawUser,
    rawDatabase,
    rawReadOnly,
    current_user: sanitizeRestrictedIdentityValue(rawUser) ?? undefined,
    current_database: sanitizeRestrictedIdentityValue(rawDatabase) ?? undefined,
    transaction_read_only: sanitizeRestrictedIdentityValue(rawReadOnly) ?? undefined,
    unprintable:
      (rawUser !== "" && sanitizeRestrictedIdentityValue(rawUser) == null) ||
      (rawDatabase !== "" && sanitizeRestrictedIdentityValue(rawDatabase) == null) ||
      (rawReadOnly !== "" && sanitizeRestrictedIdentityValue(rawReadOnly) == null),
  };
}

function correlationFields() {
  const deploymentId = sanitizeRestrictedIdentityValue(process.env.VERCEL_DEPLOYMENT_ID);
  const commitSha = sanitizeRestrictedIdentityValue(process.env.VERCEL_GIT_COMMIT_SHA);
  return {
    ...(deploymentId ? { vercel_deployment_id: deploymentId } : {}),
    ...(commitSha ? { vercel_git_commit_sha: commitSha } : {}),
  };
}

function rejectionReason(
  row: RestrictedDatabaseIdentityRow | undefined,
  expectedUser: string,
): CanonicalIdentityReason {
  const observed = observedIdentityFields(row);
  if (observed.unprintable) return "identity_value_unprintable";
  if (observed.rawUser !== expectedUser) return "role_mismatch";
  if (observed.rawDatabase !== RESTRICTED_DATABASE_NAME) return "database_mismatch";
  return "read_only_mismatch";
}

export function buildCanonicalIdentityEvent(options: {
  outcome: "accepted" | "rejected";
  reason: CanonicalIdentityReason;
  expectedUser: string;
  row?: RestrictedDatabaseIdentityRow;
  clientDiscarded: boolean;
}): CanonicalIdentityEvent {
  const observed = observedIdentityFields(options.row);
  return {
    event: CANONICAL_IDENTITY_EVENT,
    schema_version: 1,
    adapter: CANONICAL_IDENTITY_ADAPTER,
    outcome: options.outcome,
    reason: options.reason,
    ...(observed.current_user ? { current_user: observed.current_user } : {}),
    ...(observed.current_database ? { current_database: observed.current_database } : {}),
    ...(observed.transaction_read_only ? { transaction_read_only: observed.transaction_read_only } : {}),
    expected_user: options.expectedUser,
    expected_database: RESTRICTED_DATABASE_NAME,
    expected_read_only: "on",
    same_client: true,
    application_query_started: false,
    client_discarded: options.clientDiscarded,
    ...correlationFields(),
    event_id: crypto.randomUUID(),
  };
}

function emitIdentityEvent(
  observer: RestrictedDatabaseIdentityObserver | undefined,
  event: CanonicalIdentityEvent,
) {
  if (!observer) return;
  try {
    observer(event);
  } catch {
    // Logging must not change identity acceptance or rejection.
  }
}

export function createVerifiedPoolQueryClient(options: {
  pool: RestrictedDatabasePool;
  expectedUser: string;
  identityRejectedMessage: string;
  identityQueryFailedMessage: string;
  queryFailedMessage: string;
  redact: (message: string) => string;
  onIdentityEvent?: RestrictedDatabaseIdentityObserver;
}) {
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      let client: RestrictedDatabasePoolClient | undefined;
      let discard = false;
      try {
        client = await options.pool.connect();
        let identityRow: RestrictedDatabaseIdentityRow | undefined;
        try {
          await client.query(RESTRICTED_DATABASE_READ_ONLY_SQL);
          const identity = await client.query(RESTRICTED_DATABASE_IDENTITY_SQL);
          identityRow = identity.rows[0] as RestrictedDatabaseIdentityRow | undefined;
          assertRestrictedDatabaseIdentity(
            identityRow,
            options.expectedUser,
            options.identityRejectedMessage,
          );
          emitIdentityEvent(
            options.onIdentityEvent,
            buildCanonicalIdentityEvent({
              outcome: "accepted",
              reason: "identity_accepted",
              expectedUser: options.expectedUser,
              row: identityRow,
              clientDiscarded: false,
            }),
          );
        } catch (error) {
          discard = true;
          const rejected =
            error instanceof Error && error.message === options.identityRejectedMessage;
          emitIdentityEvent(
            options.onIdentityEvent,
            buildCanonicalIdentityEvent({
              outcome: "rejected",
              reason: rejected
                ? rejectionReason(identityRow, options.expectedUser)
                : "identity_query_failed",
              expectedUser: options.expectedUser,
              row: rejected ? identityRow : undefined,
              clientDiscarded: true,
            }),
          );
          if (rejected) {
            throw error;
          }
          throw new Error(options.identityQueryFailedMessage);
        }
        const result = await client.query(sql, params);
        return result.rows as T[];
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message === options.identityRejectedMessage ||
            error.message === options.identityQueryFailedMessage)
        ) {
          throw error;
        }
        const message = error instanceof Error ? error.message : options.queryFailedMessage;
        throw new Error(options.redact(message));
      } finally {
        client?.release(discard);
      }
    },
  };
}
