export const C1_SQL_TIMEOUT_MS = 5_000;
export const C1_STDIN_TIMEOUT_MS = 10_000;
export const C1_POOL_END_TIMEOUT_MS = 5_000;
export const C1_CHILD_TIMEOUT_MS = 600_000;

export function redactC1Text(message: string) {
  return message
    .replace(/postgres(?:ql)?:\/\/[^@\s]+@/gi, "postgresql://***@")
    .replace(/password[=:][^\s]+/gi, "password=***")
    .replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g, "[certificate redacted]");
}

export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, stage: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${stage} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function readStdinPassword(
  stdin: NodeJS.ReadableStream = process.stdin,
  timeoutMs = C1_STDIN_TIMEOUT_MS,
) {
  const chunks: Buffer[] = [];
  const read = (async () => {
    for await (const chunk of stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  })();
  const password = await withTimeout(read, timeoutMs, "stdin password delivery");
  if (!password) throw new Error("scoring-read password was not provided on stdin");
  return password;
}

type Releasable = { release: (error?: Error) => void };

export async function connectManyBounded<T extends Releasable>(
  connect: () => Promise<T>,
  count: number,
  stage: string,
) {
  const clients: T[] = [];
  try {
    for (let index = 0; index < count; index += 1) {
      const pending = connect();
      try {
        clients.push(await pending);
      } catch (error) {
        void pending.then((client) => {
          try { client.release(); } catch { /* already released */ }
        }).catch(() => undefined);
        throw error;
      }
    }
    return clients;
  } catch (error) {
    for (const client of clients) {
      try { client.release(); } catch { /* already released */ }
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${stage} failed: ${redactC1Text(message)}`);
  }
}

export async function endPoolBounded(
  pool: { end: () => Promise<unknown>; totalCount?: number },
  timeoutMs = C1_POOL_END_TIMEOUT_MS,
) {
  try {
    await withTimeout(Promise.resolve(pool.end()), timeoutMs, "pool shutdown");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`pool shutdown failed: ${redactC1Text(message)}`);
  }
}
