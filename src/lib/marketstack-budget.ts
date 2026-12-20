import { loadMarketstackQuotaPolicy } from "./marketstack-quota";

export type BudgetLane = "curated" | "on_demand" | "reserved";

export type MarketstackBudgetConfig = {
  monthlyLimit: number | null;
  dailyLimit: number | null;
  curatedMonthly: number | null;
  onDemandMonthly: number | null;
  reservedMonthly: number | null;
  safetyMarginMonthly: number;
  productionExecutionEnabled: boolean;
  source: "configured" | "unverified" | "policy";
};

export type BudgetSnapshot = {
  month: string;
  day: string;
  monthlyUsed: number;
  dailyUsed: number;
  curatedUsed: number;
  onDemandUsed: number;
  reservedUsed: number;
};

export type EndpointUsage = {
  endpoint: string;
  estimated: number;
  actual: number;
  records: number;
  failures: number;
  ambiguous: number;
};

export type RequestOutcome = "success" | "failure" | "ambiguous";

export class MarketstackBudgetError extends Error {
  readonly code: "quota-exhausted" | "unverified-limit" | "lane-exhausted" | "invalid-config";

  constructor(code: MarketstackBudgetError["code"], message: string) {
    super(message);
    this.name = "MarketstackBudgetError";
    this.code = code;
  }
}

function parseLimit(raw: string | undefined): number | null {
  if (raw == null || raw.trim() === "") return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new MarketstackBudgetError("invalid-config", "Marketstack budget limits must be non-negative integers.");
  }
  return value;
}

/**
 * Default configuration is the explicit 100,000-request monthly policy.
 * Environment overrides remain available for tests and later operations.
 */
export function loadMarketstackBudgetConfig(env: NodeJS.ProcessEnv = process.env): MarketstackBudgetConfig {
  try {
    const policy = loadMarketstackQuotaPolicy(env);
    return {
      monthlyLimit: policy.monthlyContractLimit,
      dailyLimit: policy.dailyLimit,
      curatedMonthly: policy.curatedMonthly,
      onDemandMonthly: policy.onDemandMonthly,
      reservedMonthly: policy.operationalReserveMonthly,
      safetyMarginMonthly: policy.safetyMarginMonthly,
      productionExecutionEnabled: policy.productionExecutionEnabled,
      source: "policy",
    };
  } catch (error) {
    if (error instanceof MarketstackBudgetError) throw error;
    throw new MarketstackBudgetError("invalid-config", error instanceof Error ? error.message : "invalid Marketstack quota policy");
  }
}

export function fixtureBudgetConfig(overrides: Partial<MarketstackBudgetConfig> = {}): MarketstackBudgetConfig {
  return {
    monthlyLimit: 100,
    dailyLimit: 40,
    curatedMonthly: 60,
    onDemandMonthly: 25,
    reservedMonthly: 15,
    safetyMarginMonthly: 0,
    productionExecutionEnabled: false,
    source: "configured",
    ...overrides,
  };
}

function monthKey(now: Date): string {
  return now.toISOString().slice(0, 7);
}

function dayKey(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export class MarketstackBudgetLedger {
  private chain: Promise<void> = Promise.resolve();
  private snapshot: BudgetSnapshot;
  private endpoints = new Map<string, EndpointUsage>();

  constructor(
    readonly config: MarketstackBudgetConfig,
    now: Date = new Date(),
  ) {
    this.snapshot = {
      month: monthKey(now),
      day: dayKey(now),
      monthlyUsed: 0,
      dailyUsed: 0,
      curatedUsed: 0,
      onDemandUsed: 0,
      reservedUsed: 0,
    };
  }

  current(): BudgetSnapshot {
    return { ...this.snapshot };
  }

  endpointUsage(): EndpointUsage[] {
    return [...this.endpoints.values()].map((row) => ({ ...row }));
  }

  remaining(lane: BudgetLane, now: Date = new Date()): number {
    this.roll(now);
    const laneLimit = this.laneLimit(lane);
    const laneUsed = this.laneUsed(lane);
    const usableMonthly =
      this.config.monthlyLimit == null
        ? Number.POSITIVE_INFINITY
        : this.config.monthlyLimit - this.config.safetyMarginMonthly;
    const monthlyRemaining = usableMonthly - this.snapshot.monthlyUsed;
    const dailyRemaining =
      this.config.dailyLimit == null ? Number.POSITIVE_INFINITY : this.config.dailyLimit - this.snapshot.dailyUsed;
    const laneRemaining = laneLimit == null ? Number.POSITIVE_INFINITY : laneLimit - laneUsed;
    return Math.max(0, Math.min(monthlyRemaining, dailyRemaining, laneRemaining));
  }

  async consume(lane: BudgetLane, count = 1, now: Date = new Date()): Promise<BudgetSnapshot> {
    if (!Number.isInteger(count) || count <= 0) {
      throw new MarketstackBudgetError("invalid-config", "Budget consumption must be a positive integer.");
    }
    let result: BudgetSnapshot | undefined;
    const run = this.chain.then(() => {
      this.roll(now);
      if (!this.config.productionExecutionEnabled && this.config.source !== "configured") {
        throw new MarketstackBudgetError("unverified-limit", "Marketstack quota execution is disabled.");
      }
      if (this.config.monthlyLimit == null || this.laneLimit(lane) == null) {
        throw new MarketstackBudgetError(
          "unverified-limit",
          "Marketstack subscription limits are unverified. Production execution remains disabled.",
        );
      }
      if (this.remaining(lane, now) < count) {
        throw new MarketstackBudgetError("quota-exhausted", `Marketstack ${lane} budget is exhausted.`);
      }
      this.snapshot.monthlyUsed += count;
      this.snapshot.dailyUsed += count;
      if (lane === "curated") this.snapshot.curatedUsed += count;
      if (lane === "on_demand") this.snapshot.onDemandUsed += count;
      if (lane === "reserved") this.snapshot.reservedUsed += count;
      result = this.current();
    });
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    await run;
    if (!result) throw new MarketstackBudgetError("invalid-config", "Budget consumption did not complete.");
    return result;
  }

  recordEndpoint(endpoint: string, estimated: number, actual: number, records: number, outcome: RequestOutcome) {
    const current = this.endpoints.get(endpoint) ?? {
      endpoint,
      estimated: 0,
      actual: 0,
      records: 0,
      failures: 0,
      ambiguous: 0,
    };
    current.estimated += estimated;
    current.actual += actual;
    current.records += records;
    if (outcome === "failure") current.failures += 1;
    if (outcome === "ambiguous") current.ambiguous += 1;
    this.endpoints.set(endpoint, current);
  }

  private roll(now: Date) {
    const month = monthKey(now);
    const day = dayKey(now);
    if (this.snapshot.month !== month) {
      this.snapshot = {
        month,
        day,
        monthlyUsed: 0,
        dailyUsed: 0,
        curatedUsed: 0,
        onDemandUsed: 0,
        reservedUsed: 0,
      };
      this.endpoints.clear();
      return;
    }
    if (this.snapshot.day !== day) {
      this.snapshot.day = day;
      this.snapshot.dailyUsed = 0;
    }
  }

  private laneLimit(lane: BudgetLane): number | null {
    if (lane === "curated") return this.config.curatedMonthly;
    if (lane === "on_demand") return this.config.onDemandMonthly;
    return this.config.reservedMonthly;
  }

  private laneUsed(lane: BudgetLane): number {
    if (lane === "curated") return this.snapshot.curatedUsed;
    if (lane === "on_demand") return this.snapshot.onDemandUsed;
    return this.snapshot.reservedUsed;
  }
}

let runtimeLedger: MarketstackBudgetLedger | null = null;

export function getRuntimeMarketstackLedger(): MarketstackBudgetLedger {
  if (!runtimeLedger) runtimeLedger = new MarketstackBudgetLedger(loadMarketstackBudgetConfig());
  return runtimeLedger;
}

export function resetRuntimeMarketstackLedger(ledger?: MarketstackBudgetLedger) {
  runtimeLedger = ledger ?? null;
}

export const MARKETSTACK_REQUEST_TIMEOUT_MS = 20_000;
export const MARKETSTACK_MAX_ATTEMPTS = 3;
export const MARKETSTACK_SPACING_MS = 220;

// Keep parseLimit referenced for configuration validation helpers used by tests.
void parseLimit;
