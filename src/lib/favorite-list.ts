import { gicsSector, type GicsSectorSlug } from "@/lib/sectors";

export type FavoritePoint = { date: string; price: number };

export type FavoriteRow = {
  id: string;
  ticker: string;
  name: string;
  addedAt: string;
  score: number | null;
  health: number | null;
  marketCap: number | null;
  exchange: string | null;
  sector: string | null;
  daily: number | null;
  weekly: number | null;
  monthly: number | null;
  threeMonth: number | null;
  yearly: number | null;
};

export const CAP_CATEGORIES = [
  { id: "mega", label: "Mega-cap", min: 200_000_000_000 },
  { id: "large", label: "Large-cap", min: 10_000_000_000 },
  { id: "mid", label: "Mid-cap", min: 2_000_000_000 },
  { id: "small", label: "Small-cap", min: 300_000_000 },
  { id: "micro", label: "Micro-cap", min: 0 },
] as const;

export type CapCategoryId = (typeof CAP_CATEGORIES)[number]["id"];

export const FAVORITE_SORTS = [
  { id: "score-desc", label: "AssetScore, highest" },
  { id: "score-asc", label: "AssetScore, lowest" },
  { id: "daily-desc", label: "Daily change, highest" },
  { id: "daily-asc", label: "Daily change, lowest" },
  { id: "weekly-desc", label: "Weekly performance, highest" },
  { id: "weekly-asc", label: "Weekly performance, lowest" },
  { id: "monthly-desc", label: "Monthly performance, highest" },
  { id: "monthly-asc", label: "Monthly performance, lowest" },
  { id: "threeMonth-desc", label: "3-month performance, highest" },
  { id: "threeMonth-asc", label: "3-month performance, lowest" },
  { id: "yearly-desc", label: "Yearly performance, highest" },
  { id: "yearly-asc", label: "Yearly performance, lowest" },
  { id: "cap-desc", label: "Market cap, largest" },
  { id: "cap-asc", label: "Market cap, smallest" },
  { id: "name-asc", label: "Alphabetical, A–Z" },
  { id: "name-desc", label: "Alphabetical, Z–A" },
  { id: "added-desc", label: "Recently added" },
  { id: "added-asc", label: "Oldest added" },
] as const;

export type FavoriteSort = (typeof FAVORITE_SORTS)[number]["id"];

export type PerformancePeriod = "daily" | "weekly" | "monthly" | "threeMonth" | "yearly";

export type FavoriteFilters = {
  sector: GicsSectorSlug | null;
  scoreMin: number | null;
  scoreMax: number | null;
  cap: CapCategoryId | null;
  exchange: string | null;
  healthMin: number | null;
  healthMax: number | null;
  performancePeriod: PerformancePeriod | null;
  performanceDirection: "positive" | "negative" | null;
};

export const EMPTY_FAVORITE_FILTERS: FavoriteFilters = {
  sector: null,
  scoreMin: null,
  scoreMax: null,
  cap: null,
  exchange: null,
  healthMin: null,
  healthMax: null,
  performancePeriod: null,
  performanceDirection: null,
};

function ordered(points: FavoritePoint[]) {
  return points.filter((point) => point.date && point.price > 0).sort((left, right) => left.date.localeCompare(right.date));
}

function shift(day: string, unit: "day" | "month" | "year", amount: number) {
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;
  if (unit === "day") date.setUTCDate(date.getUTCDate() + amount);
  if (unit === "month") date.setUTCMonth(date.getUTCMonth() + amount);
  if (unit === "year") date.setUTCFullYear(date.getUTCFullYear() + amount);
  return date.toISOString().slice(0, 10);
}

function closeOnOrBefore(points: FavoritePoint[], day: string) {
  let found: FavoritePoint | null = null;
  for (const point of points) {
    if (point.date <= day) found = point;
  }
  return found;
}

function percentChange(latest: number, prior: number) {
  if (!(prior > 0) || !Number.isFinite(latest)) return null;
  return ((latest - prior) / prior) * 100;
}

export function sessionReturn(points: FavoritePoint[]) {
  const rows = ordered(points);
  const latest = rows.at(-1);
  const prior = rows.at(-2);
  if (!latest || !prior) return null;
  const gap = (Date.parse(`${latest.date}T00:00:00Z`) - Date.parse(`${prior.date}T00:00:00Z`)) / 86_400_000;
  if (!Number.isFinite(gap) || gap <= 0 || gap > 5) return null;
  return percentChange(latest.price, prior.price);
}

export function periodReturn(points: FavoritePoint[], unit: "day" | "month" | "year", amount: number) {
  const rows = ordered(points);
  const latest = rows.at(-1);
  if (!latest) return null;
  const target = shift(latest.date, unit, -Math.abs(amount));
  if (!target) return null;
  const prior = closeOnOrBefore(rows.slice(0, -1), target);
  if (!prior) return null;
  const gapDays = (Date.parse(`${target}T00:00:00Z`) - Date.parse(`${prior.date}T00:00:00Z`)) / 86_400_000;
  const staleAfter = unit === "day" ? 4 : unit === "month" ? 7 : 10;
  if (!Number.isFinite(gapDays) || gapDays > staleAfter) return null;
  return percentChange(latest.price, prior.price);
}

export function favoriteReturns(points: FavoritePoint[]) {
  return {
    daily: sessionReturn(points),
    weekly: periodReturn(points, "day", 7),
    monthly: periodReturn(points, "month", 1),
    threeMonth: periodReturn(points, "month", 3),
    yearly: periodReturn(points, "year", 1),
  };
}

export function capCategory(marketCap: number | null): CapCategoryId | null {
  if (marketCap == null || !Number.isFinite(marketCap) || marketCap <= 0) return null;
  if (marketCap >= 200_000_000_000) return "mega";
  if (marketCap >= 10_000_000_000) return "large";
  if (marketCap >= 2_000_000_000) return "mid";
  if (marketCap >= 300_000_000) return "small";
  return "micro";
}

function inRange(value: number | null, min: number | null, max: number | null) {
  if (min == null && max == null) return true;
  if (value == null || !Number.isFinite(value)) return false;
  if (min != null && value < min) return false;
  if (max != null && value > max) return false;
  return true;
}

export function matchesFavorite(row: FavoriteRow, filters: FavoriteFilters) {
  if (filters.sector && gicsSector(row.sector)?.slug !== filters.sector) return false;
  if (!inRange(row.score, filters.scoreMin, filters.scoreMax)) return false;
  if (!inRange(row.health, filters.healthMin, filters.healthMax)) return false;
  if (filters.cap && capCategory(row.marketCap) !== filters.cap) return false;
  if (filters.exchange && row.exchange?.toLowerCase() !== filters.exchange.toLowerCase()) return false;
  if (filters.performanceDirection && filters.performancePeriod) {
    const value = row[filters.performancePeriod];
    if (value == null) return false;
    if (filters.performanceDirection === "positive" && !(value > 0)) return false;
    if (filters.performanceDirection === "negative" && !(value < 0)) return false;
  }
  return true;
}

function numericKey(sort: FavoriteSort, row: FavoriteRow): number | null {
  if (sort.startsWith("score")) return row.score;
  if (sort.startsWith("daily")) return row.daily;
  if (sort.startsWith("weekly")) return row.weekly;
  if (sort.startsWith("monthly")) return row.monthly;
  if (sort.startsWith("threeMonth")) return row.threeMonth;
  if (sort.startsWith("yearly")) return row.yearly;
  if (sort.startsWith("cap")) return row.marketCap;
  return null;
}

export function sortFavorites<T extends FavoriteRow>(rows: T[], sort: FavoriteSort) {
  const direction = sort.endsWith("-asc") ? "asc" : "desc";
  return [...rows].sort((left, right) => {
    if (sort.startsWith("name")) {
      const compared = left.name.localeCompare(right.name, "en", { sensitivity: "base" });
      return direction === "asc" ? compared : -compared;
    }
    if (sort.startsWith("added")) {
      const leftTime = Date.parse(left.addedAt);
      const rightTime = Date.parse(right.addedAt);
      const leftValid = Number.isFinite(leftTime);
      const rightValid = Number.isFinite(rightTime);
      if (!leftValid && !rightValid) return left.ticker.localeCompare(right.ticker);
      if (!leftValid) return 1;
      if (!rightValid) return -1;
      const compared = leftTime - rightTime;
      if (compared !== 0) return direction === "asc" ? compared : -compared;
      return left.ticker.localeCompare(right.ticker);
    }
    const leftValue = numericKey(sort, left);
    const rightValue = numericKey(sort, right);
    const leftMissing = leftValue == null || !Number.isFinite(leftValue);
    const rightMissing = rightValue == null || !Number.isFinite(rightValue);
    if (leftMissing && rightMissing) return left.ticker.localeCompare(right.ticker);
    if (leftMissing) return 1;
    if (rightMissing) return -1;
    const compared = (leftValue as number) - (rightValue as number);
    if (compared !== 0) return direction === "asc" ? compared : -compared;
    return left.ticker.localeCompare(right.ticker);
  });
}

export function applyFavorites<T extends FavoriteRow>(rows: T[], filters: FavoriteFilters, sort: FavoriteSort) {
  return sortFavorites(rows.filter((row) => matchesFavorite(row, filters)), sort);
}
