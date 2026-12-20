import type { DataPopulation } from "./universe-population";
import type { DataCategory } from "./data-freshness-policy";

export type JobState = "queued" | "running" | "succeeded" | "failed" | "expired" | "quarantined";

export type RefreshJob = {
  id: string;
  ticker: string;
  population: DataPopulation;
  category: DataCategory | "bundle";
  state: JobState;
  createdAt: string;
  updatedAt: string;
  lockExpiresAt: string | null;
  attempts: number;
  error: string | null;
};

export const JOB_LOCK_MS = 30_000;
export const JOB_MAX_ATTEMPTS = 2;

export function jobId(population: DataPopulation, ticker: string, category: DataCategory | "bundle" = "bundle"): string {
  return `${population}:${ticker}:${category}`;
}

export class RefreshJobRegistry {
  private jobs = new Map<string, RefreshJob>();
  private inflight = new Map<string, Promise<RefreshJob>>();
  private gate: Promise<void> = Promise.resolve();
  created = 0;
  joined = 0;

  get(id: string): RefreshJob | undefined {
    return this.jobs.get(id);
  }

  list(): RefreshJob[] {
    return [...this.jobs.values()];
  }

  recoverStale(now: Date = new Date()): RefreshJob[] {
    const recovered: RefreshJob[] = [];
    for (const job of this.jobs.values()) {
      if (job.state === "running" && job.lockExpiresAt && Date.parse(job.lockExpiresAt) <= now.getTime()) {
        job.state = "expired";
        job.lockExpiresAt = null;
        job.updatedAt = now.toISOString();
        job.error = "stale lock recovered";
        recovered.push({ ...job });
      }
    }
    return recovered;
  }

  async joinOrCreate(
    input: {
      ticker: string;
      population: DataPopulation;
      category?: DataCategory | "bundle";
    },
    worker: (job: RefreshJob) => Promise<void>,
    now: Date = new Date(),
  ): Promise<RefreshJob> {
    let release: () => void = () => undefined;
    const previous = this.gate;
    this.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    this.recoverStale(now);
    const id = jobId(input.population, input.ticker, input.category ?? "bundle");
    const existing = this.jobs.get(id);
    if (existing && (existing.state === "queued" || existing.state === "running")) {
      this.joined += 1;
      const pending = this.inflight.get(id);
      release();
      if (pending) return pending;
      return { ...existing };
    }
    if (existing && existing.state === "succeeded") {
      this.joined += 1;
      release();
      return { ...existing };
    }
    if (existing && existing.state === "failed" && existing.attempts >= JOB_MAX_ATTEMPTS) {
      this.joined += 1;
      release();
      return { ...existing };
    }
    if (existing && existing.state === "quarantined") {
      this.joined += 1;
      release();
      return { ...existing };
    }

    const job: RefreshJob = {
      id,
      ticker: input.ticker,
      population: input.population,
      category: input.category ?? "bundle",
      state: "queued",
      createdAt: existing?.createdAt ?? now.toISOString(),
      updatedAt: now.toISOString(),
      lockExpiresAt: null,
      attempts: existing?.attempts ?? 0,
      error: null,
    };
    this.jobs.set(id, job);
    this.created += 1;

    const pending = this.run(job, worker, now);
    this.inflight.set(id, pending);
    release();
    try {
      return await pending;
    } finally {
      this.inflight.delete(id);
    }
  }

  private async run(job: RefreshJob, worker: (job: RefreshJob) => Promise<void>, now: Date): Promise<RefreshJob> {
    job.state = "running";
    job.attempts += 1;
    job.lockExpiresAt = new Date(now.getTime() + JOB_LOCK_MS).toISOString();
    job.updatedAt = now.toISOString();
    try {
      await worker(job);
      job.state = "succeeded";
      job.error = null;
    } catch (error) {
      const message = error instanceof Error ? error.message : "refresh failed";
      job.error = message;
      job.state = /unsupported|malformed|missing cik/i.test(message) ? "quarantined" : "failed";
    } finally {
      job.lockExpiresAt = null;
      job.updatedAt = new Date().toISOString();
    }
    return { ...job };
  }
}
