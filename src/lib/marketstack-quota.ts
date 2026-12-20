/**
 * Explicit Marketstack quota policy.
 *
 * The contractual provider limit is 100,000 requests per month.
 * The values below are internal allocations, not provider-enforced limits.
 * They are kept in this module so quota configuration stays auditable.
 */

export const MARKETSTACK_MONTHLY_CONTRACT_LIMIT = 100_000;

export const MARKETSTACK_QUOTA_POLICY = {
  monthlyContractLimit: MARKETSTACK_MONTHLY_CONTRACT_LIMIT,
  curatedMonthly: 65_000,
  onDemandMonthly: 20_000,
  operationalReserveMonthly: 10_000,
  safetyMarginMonthly: 5_000,
} as const;

export type MarketstackQuotaPolicy = {
  monthlyContractLimit: number;
  curatedMonthly: number;
  onDemandMonthly: number;
  operationalReserveMonthly: number;
  safetyMarginMonthly: number;
  dailyLimit: number | null;
  productionExecutionEnabled: boolean;
};

function parseOptionalLimit(raw: string | undefined): number | null {
  if (raw == null || raw.trim() === "") return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error("Marketstack budget limits must be non-negative integers.");
  }
  return value;
}

export function loadMarketstackQuotaPolicy(env: NodeJS.ProcessEnv = process.env): MarketstackQuotaPolicy {
  const monthlyContractLimit = parseOptionalLimit(env.MARKETSTACK_MONTHLY_LIMIT) ?? MARKETSTACK_QUOTA_POLICY.monthlyContractLimit;
  const curatedMonthly = parseOptionalLimit(env.MARKETSTACK_CURATED_MONTHLY_LIMIT) ?? MARKETSTACK_QUOTA_POLICY.curatedMonthly;
  const onDemandMonthly = parseOptionalLimit(env.MARKETSTACK_ON_DEMAND_MONTHLY_LIMIT) ?? MARKETSTACK_QUOTA_POLICY.onDemandMonthly;
  const operationalReserveMonthly =
    parseOptionalLimit(env.MARKETSTACK_RESERVED_MONTHLY_LIMIT) ?? MARKETSTACK_QUOTA_POLICY.operationalReserveMonthly;
  const safetyMarginMonthly = parseOptionalLimit(env.MARKETSTACK_SAFETY_MARGIN) ?? MARKETSTACK_QUOTA_POLICY.safetyMarginMonthly;
  const dailyLimit = parseOptionalLimit(env.MARKETSTACK_DAILY_LIMIT);
  const allocated = curatedMonthly + onDemandMonthly + operationalReserveMonthly + safetyMarginMonthly;
  if (allocated > monthlyContractLimit) {
    throw new Error("Lane allocations and the safety margin exceed the configured monthly Marketstack limit.");
  }
  return {
    monthlyContractLimit,
    curatedMonthly,
    onDemandMonthly,
    operationalReserveMonthly,
    safetyMarginMonthly,
    dailyLimit,
    productionExecutionEnabled: env.MARKETSTACK_BUDGET_VERIFIED !== "0",
  };
}

/** Estimate provider requests. One ticker is not assumed to equal one request. */
export function estimateMarketstackRequests(options: {
  endpoint: string;
  symbolCount?: number;
  symbolsPerRequest?: number;
  pageCount?: number;
}): number {
  const batchLatest = options.endpoint.includes("/eod/latest");
  const symbolsPerRequest = options.symbolsPerRequest ?? (batchLatest ? 100 : 1);
  const symbolCount = options.symbolCount ?? 1;
  const pages = options.pageCount ?? 1;
  return Math.max(1, Math.ceil(symbolCount / symbolsPerRequest)) * Math.max(1, pages);
}

export function quotaPolicyAudit(policy: MarketstackQuotaPolicy = loadMarketstackQuotaPolicy()) {
  return {
    monthlyContractLimit: policy.monthlyContractLimit,
    curatedMonthly: policy.curatedMonthly,
    onDemandMonthly: policy.onDemandMonthly,
    operationalReserveMonthly: policy.operationalReserveMonthly,
    safetyMarginMonthly: policy.safetyMarginMonthly,
    allocated:
      policy.curatedMonthly + policy.onDemandMonthly + policy.operationalReserveMonthly + policy.safetyMarginMonthly,
    dailyLimit: policy.dailyLimit,
    productionExecutionEnabled: policy.productionExecutionEnabled,
  };
}
