import { headlineScore, type IndustryGroup } from "../../src/lib/score";
import { growthPillar, healthPillar, qualityPillar, type MetricResult } from "./metrics";
import type { PublishedRow } from "./select";

export type CompanyComparison = {
  symbol: string;
  bucket: string;
  industryGroup: IndustryGroup;
  reliable: boolean;
  reasons: string[];
  storedScore: number;
  shadowScore: number | null;
  headlineEffect: number | null;
  metrics: MetricResult[];
};

function omitted(group: IndustryGroup, pillar: "value" | "growth" | "quality" | "health") {
  if (group === "reit" && (pillar === "value" || pillar === "quality" || pillar === "health")) return true;
  if ((group === "bank" || group === "insurance") && (pillar === "quality" || pillar === "health")) return true;
  return false;
}

function headline(values: Array<number | null>) {
  return headlineScore(values);
}

export function compareCompany(row: PublishedRow, bucket: string, group: IndustryGroup, metrics: MetricResult[]): CompanyComparison {
  const byName = new Map(metrics.map((metric) => [metric.metric, metric]));
  const growth = byName.get("revenue_growth");
  const margin = byName.get("net_margin");
  const revenue = byName.get("annual_revenue");
  const operating = byName.get("operating_income");
  const current = byName.get("current_ratio");
  const debt = byName.get("debt_to_equity");
  const equity = byName.get("shareholders_equity");
  const reasons: string[] = [];

  const secGrowth = growth?.reliable ? growthPillar(growth.accepted) : null;
  const secQuality = margin?.reliable ? qualityPillar(margin.accepted, revenue?.accepted ?? null, operating?.reliable ? operating.accepted : null) : null;
  const secHealth = current?.reliable || debt?.reliable
    ? healthPillar(current?.reliable ? current.accepted : null, debt?.reliable ? debt.accepted : null, equity?.accepted ?? null)
    : null;

  const check = (name: "growth" | "quality" | "health", published: number | null, sec: number | null, metric: MetricResult | undefined) => {
    if (omitted(group, name)) return;
    if (published == null && sec == null) return;
    if (published != null && sec == null) {
      reasons.push(`${name} missing: ${metric?.reason ?? "not calculated"}`);
      return;
    }
    if (published == null && sec != null) {
      reasons.push(`${name} calculated from the filing but the published pillar is empty`);
      return;
    }
    const delta = (sec ?? 0) - (published ?? 0);
    if (Math.abs(delta) > 2) reasons.push(`${name} pillar differs by ${delta}`);
  };
  const debtMissing = debt?.reliable !== true && !debt?.reason?.includes("negative equity");
  const healthAccepted = !omitted(group, "health") && debtMissing && row.health != null ? null : secHealth;
  check("growth", row.growth, secGrowth, growth);
  check("quality", row.quality, secQuality, margin);
  check("health", row.health, healthAccepted, debt ?? current);

  const shadowScore = headline([
    omitted(group, "value") ? null : row.value,
    omitted(group, "growth") ? null : secGrowth,
    omitted(group, "quality") ? null : secQuality,
    omitted(group, "health") ? null : healthAccepted,
    row.momentum,
  ]);
  const headlineEffect = shadowScore == null ? null : shadowScore - row.score;
  if (headlineEffect != null && Math.abs(headlineEffect) > 2 && reasons.length === 0) {
    reasons.push(`headline differs by ${headlineEffect} while each statement pillar is within 2 points`);
  }
  return {
    symbol: row.symbol,
    bucket,
    industryGroup: group,
    reliable: reasons.length === 0,
    reasons: reasons.length ? reasons : ["match"],
    storedScore: row.score,
    shadowScore,
    headlineEffect,
    metrics,
  };
}

export type PriorRow = {
  symbol: string;
  bucket: string;
  industryGroup?: string;
  scoreDelta: number | null;
  valueDelta: number | null;
  growthDelta: number | null;
  qualityDelta: number | null;
  healthDelta: number | null;
  valueLost: boolean;
  revenueTag: string | null;
};

export function reconcilePrior(rows: PriorRow[]) {
  const headlineWithin2 = rows.filter((row) => row.scoreDelta != null && Math.abs(row.scoreDelta) <= 2);
  const headlineOffBy5 = rows.filter((row) => row.scoreDelta != null && Math.abs(row.scoreDelta) >= 5);
  const headlineShiftOf3Or4 = rows.filter((row) => row.scoreDelta != null && Math.abs(row.scoreDelta) >= 3 && Math.abs(row.scoreDelta) <= 4);
  const pillarPass = rows.filter((row) => {
    const deltas = [row.valueDelta, row.growthDelta, row.qualityDelta, row.healthDelta];
    return !row.valueLost && row.scoreDelta != null && Math.abs(row.scoreDelta) <= 2 && deltas.every((delta) => delta == null || Math.abs(delta) <= 2);
  });
  const companies = rows.map((row) => {
    const reasons: string[] = [];
    if (row.valueLost) reasons.push("value pillar would disappear");
    for (const [delta, name] of [
      [row.valueDelta, "value"],
      [row.growthDelta, "growth"],
      [row.qualityDelta, "quality"],
      [row.healthDelta, "health"],
    ] as const) {
      if (delta != null && Math.abs(delta) > 2) reasons.push(`${name} pillar differs by ${delta}`);
    }
    if (row.scoreDelta != null && Math.abs(row.scoreDelta) > 2) reasons.push(`headline differs by ${row.scoreDelta}`);
    const pillarOk = !row.valueLost && [row.valueDelta, row.growthDelta, row.qualityDelta, row.healthDelta].every((delta) => delta == null || Math.abs(delta) <= 2) && row.scoreDelta != null && Math.abs(row.scoreDelta) <= 2;
    return {
      symbol: row.symbol,
      bucket: row.bucket,
      headlineWithin2: row.scoreDelta != null && Math.abs(row.scoreDelta) <= 2,
      headlineOffBy5OrMore: row.scoreDelta != null && Math.abs(row.scoreDelta) >= 5,
      pillarPass: pillarOk,
      scoreDelta: row.scoreDelta,
      reason: reasons.length ? reasons.join("; ") : "all compared pillars stay within 2 points and the headline stays within 2 points",
    };
  });
  return {
    companies: rows.length,
    headlineWithin2: headlineWithin2.length,
    headlineOffBy5OrMore: headlineOffBy5.length,
    headlineShiftOf3Or4: headlineShiftOf3Or4.length,
    pillarPass: pillarPass.length,
    unchangedHeadline: rows.filter((row) => row.scoreDelta === 0).length,
    additionCheck: `${headlineWithin2.length}+${headlineShiftOf3Or4.length}+${headlineOffBy5.length}=${headlineWithin2.length + headlineShiftOf3Or4.length + headlineOffBy5.length}`,
    companiesDetail: companies,
  };
}
