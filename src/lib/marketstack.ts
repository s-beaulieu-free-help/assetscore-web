const BASE = "https://api.marketstack.com";
const SPACING_MS = 220;

export class MarketstackError extends Error {
  readonly status: number;

  constructor(message: string, status = 500) {
    super(message);
    this.name = "MarketstackError";
    this.status = status;
  }
}

type Page<T> = { pagination: { limit: number; offset: number; count: number; total: number }; data: T[] };

let nextRequestAt = 0;

function key() {
  const value = process.env.MARKETSTACK_API_KEY;
  if (!value) throw new MarketstackError("Market prices are unavailable.", 500);
  return value;
}

function redact(text: string) {
  const secret = process.env.MARKETSTACK_API_KEY;
  return secret ? text.split(secret).join("[redacted]") : text;
}

async function waitTurn() {
  const now = Date.now();
  const start = Math.max(now, nextRequestAt);
  nextRequestAt = start + SPACING_MS;
  if (start > now) await new Promise((resolve) => setTimeout(resolve, start - now));
}

export type MarketstackPageOptions = {
  beforeAttempt?: () => Promise<void> | void;
  onRecords?: (count: number) => void;
};

export async function marketstackPage<T>(
  path: string,
  params: Record<string, string | number>,
  options: MarketstackPageOptions = {},
): Promise<Page<T>> {
  const url = new URL(`${BASE}${path}`);
  url.searchParams.set("access_key", key());
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, String(value));
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await waitTurn();
    if (options.beforeAttempt) {
      try {
        await options.beforeAttempt();
      } catch (error) {
        throw error;
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const response = await fetch(url, { headers: { Accept: "application/json" }, signal: controller.signal });
      const text = await response.text();
      if (response.status === 429 || response.status >= 500) {
        lastError = new MarketstackError(`Market prices returned ${response.status}.`, response.status);
        if (attempt === 3) throw lastError;
        await new Promise((resolve) => setTimeout(resolve, 400 * attempt * attempt));
        continue;
      }
      const body = JSON.parse(text) as Page<T> & { error?: { message?: string } };
      if (!response.ok || body.error) {
        throw new MarketstackError(redact(body.error?.message || `Market prices returned ${response.status}.`), response.status);
      }
      if (!body.pagination || !Array.isArray(body.data)) throw new MarketstackError("Market prices returned an unexpected response.", 502);
      options.onRecords?.(body.data.length);
      return body;
    } catch (error) {
      if (error instanceof Error && (error.name === "MarketstackBudgetError" || /budget is exhausted|quota/i.test(error.message))) {
        throw error;
      }
      if (error instanceof MarketstackError && error.status < 500 && error.status !== 429) throw error;
      lastError = error instanceof Error ? error : new MarketstackError("Market prices could not be reached.", 503);
      if (attempt === 3) throw new MarketstackError(redact(lastError.message), 503);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new MarketstackError("Market prices could not be reached.", 503);
}
