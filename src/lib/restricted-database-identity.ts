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

export function createVerifiedPoolQueryClient(options: {
  pool: RestrictedDatabasePool;
  expectedUser: string;
  identityRejectedMessage: string;
  identityQueryFailedMessage: string;
  queryFailedMessage: string;
  redact: (message: string) => string;
}) {
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      let client: RestrictedDatabasePoolClient | undefined;
      let discard = false;
      try {
        client = await options.pool.connect();
        try {
          await client.query(RESTRICTED_DATABASE_READ_ONLY_SQL);
          const identity = await client.query(RESTRICTED_DATABASE_IDENTITY_SQL);
          assertRestrictedDatabaseIdentity(
            identity.rows[0] as RestrictedDatabaseIdentityRow | undefined,
            options.expectedUser,
            options.identityRejectedMessage,
          );
        } catch (error) {
          discard = true;
          if (error instanceof Error && error.message === options.identityRejectedMessage) {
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
