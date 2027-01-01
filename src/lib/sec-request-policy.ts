export type SecTransportResponse = {
  status: number;
  body: string;
  headers?: Record<string, string>;
};

export type SecTransport = (url: string, init: { headers: Record<string, string>; timeoutMs: number }) => Promise<SecTransportResponse>;

export type SecRequestPolicyOptions = {
  userAgent: string;
  minIntervalMs?: number;
  timeoutMs?: number;
  maxAttempts?: number;
  transport?: SecTransport;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
};

const DEFAULT_INTERVAL_MS = 200;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_ATTEMPTS = 3;

function redact(text: string) {
  return text.replace(/authorization:[^\s]+/gi, "authorization:[redacted]");
}

async function defaultTransport(url: string, init: { headers: Record<string, string>; timeoutMs: number }): Promise<SecTransportResponse> {
  const response = await fetch(url, {
    headers: init.headers,
    signal: AbortSignal.timeout(init.timeoutMs),
  });
  return {
    status: response.status,
    body: await response.text(),
    headers: { "retry-after": response.headers.get("retry-after") ?? "" },
  };
}

export class SecRequestPolicy {
  private readonly userAgent: string;
  private readonly minIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly transport: SecTransport;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private nextRequestAt = 0;
  private readonly inflight = new Map<string, Promise<unknown>>();
  readonly log: string[] = [];

  constructor(options: SecRequestPolicyOptions) {
    this.userAgent = options.userAgent;
    this.minIntervalMs = options.minIntervalMs ?? DEFAULT_INTERVAL_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxAttempts = Math.min(Math.max(options.maxAttempts ?? DEFAULT_ATTEMPTS, 1), 3);
    this.transport = options.transport ?? defaultTransport;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
  }

  private async waitTurn() {
    const start = Math.max(this.now(), this.nextRequestAt);
    this.nextRequestAt = start + this.minIntervalMs;
    const wait = start - this.now();
    if (wait > 0) await this.sleep(wait);
  }

  private backoffMs(attempt: number, retryAfter: string | undefined) {
    const parsed = retryAfter ? Number(retryAfter) : NaN;
    if (Number.isFinite(parsed) && parsed >= 0) return parsed * 1000;
    const base = 400 * attempt * attempt;
    const jitter = Math.floor(this.random() * 100);
    return base + jitter;
  }

  async json<T>(url: string): Promise<T> {
    return this.deduped(url, async () => JSON.parse(await this.requestBody(url, "application/json")) as T);
  }

  async text(url: string, accept = "text/html,application/xhtml+xml,application/xml"): Promise<string> {
    return this.deduped(url, () => this.requestBody(url, accept));
  }

  private async deduped<T>(url: string, load: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(url);
    if (existing) return existing as Promise<T>;
    const pending = load().finally(() => {
      this.inflight.delete(url);
    });
    this.inflight.set(url, pending);
    return pending;
  }

  private async requestBody(url: string, accept: string): Promise<string> {
    let lastError = "SEC request failed";
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      await this.waitTurn();
      try {
        const response = await this.transport(url, {
          headers: { Accept: accept, "User-Agent": this.userAgent },
          timeoutMs: this.timeoutMs,
        });
        this.log.push(`${response.status} ${url}`);
        if (response.status === 429 || response.status >= 500) {
          lastError = `SEC request failed with ${response.status}`;
          if (attempt === this.maxAttempts) throw new Error(lastError);
          await this.sleep(this.backoffMs(attempt, response.headers?.["retry-after"]));
          continue;
        }
        if (response.status < 200 || response.status >= 300) {
          throw new Error(`SEC request failed with ${response.status}`);
        }
        return response.body;
      } catch (error) {
        lastError = redact(error instanceof Error ? error.message : "SEC request failed");
        if (attempt === this.maxAttempts) throw new Error(lastError);
        if (/failed with 4\d\d/.test(lastError) && !/429/.test(lastError)) throw new Error(lastError);
        await this.sleep(this.backoffMs(attempt, undefined));
      }
    }
    throw new Error(lastError);
  }
}

export function createSecRequestPolicy(options: SecRequestPolicyOptions) {
  return new SecRequestPolicy(options);
}
