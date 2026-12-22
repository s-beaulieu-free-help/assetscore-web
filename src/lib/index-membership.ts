import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export const INDEX_MEMBERSHIP_LISTS = [
  { id: "sp500", name: "S&P 500", min: 450, max: 520 },
  { id: "nasdaq100", name: "Nasdaq 100", min: 90, max: 110 },
  { id: "dow", name: "Dow Jones", min: 25, max: 35 },
] as const;

export type IndexMembershipId = (typeof INDEX_MEMBERSHIP_LISTS)[number]["id"];

export type MembershipMember = {
  symbol: string;
  name: string;
  indexes: IndexMembershipId[];
  sector: string | null;
  industry: string | null;
};

export type MembershipRecord = {
  symbol: string;
  name: string;
  indexes: IndexMembershipId[];
  status: "scored" | "unavailable";
  reason: string | null;
  sector: string | null;
  industry: string | null;
};

type MembershipFile = {
  canonicalUniqueCount?: number;
  lists?: Partial<Record<IndexMembershipId, Array<{ symbol?: string; name?: string; sector?: string | null; industry?: string | null }>>>;
};

type PublishedMembership = {
  membership?: Array<{
    symbol?: string;
    name?: string;
    indexes?: string[];
    sector?: string | null;
    industry?: string | null;
  }>;
  universe?: Array<{
    symbol?: string;
    name?: string;
    indexes?: string[];
    sector?: string | null;
    industry?: string | null;
  }>;
};

const TICKER = /^[A-Z][A-Z0-9.-]{0,9}$/;
const CANONICAL_UNIQUE_COUNT = 518;

function asIndex(value: string | undefined): IndexMembershipId | null {
  if (value === "sp500" || value === "nasdaq100" || value === "dow") return value;
  return null;
}

function textOrNull(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function addMember(
  members: Map<string, MembershipMember>,
  symbolRaw: unknown,
  nameRaw: unknown,
  indexes: IndexMembershipId[],
  sector: unknown,
  industry: unknown,
) {
  const symbol = typeof symbolRaw === "string" ? symbolRaw.trim().toUpperCase() : "";
  const name = typeof nameRaw === "string" && nameRaw.trim() ? nameRaw.trim() : symbol;
  if (!TICKER.test(symbol) || indexes.length === 0) {
    throw new Error("The membership dataset contains an invalid constituent.");
  }
  const existing = members.get(symbol);
  if (!existing) {
    members.set(symbol, {
      symbol,
      name,
      indexes: [...indexes],
      sector: textOrNull(sector),
      industry: textOrNull(industry),
    });
    return;
  }
  for (const index of indexes) {
    if (!existing.indexes.includes(index)) existing.indexes.push(index);
  }
  if (!existing.sector) existing.sector = textOrNull(sector);
  if (!existing.industry) existing.industry = textOrNull(industry);
}

function validateMembership(members: MembershipMember[], expectedCount?: number) {
  if (members.length === 0) throw new Error("The membership dataset is empty.");
  for (const list of INDEX_MEMBERSHIP_LISTS) {
    const count = members.filter((member) => member.indexes.includes(list.id)).length;
    if (count < list.min || count > list.max) {
      throw new Error(`${list.name} has ${count} constituents, outside ${list.min}-${list.max}.`);
    }
  }
  if (expectedCount != null && members.length !== expectedCount) {
    throw new Error(`The membership dataset has ${members.length} constituents, expected ${expectedCount}.`);
  }
  return members.sort((left, right) => left.symbol.localeCompare(right.symbol));
}

export function membershipFromLists(file: MembershipFile): MembershipMember[] {
  const members = new Map<string, MembershipMember>();
  for (const list of INDEX_MEMBERSHIP_LISTS) {
    const rows = file.lists?.[list.id];
    if (!Array.isArray(rows)) throw new Error(`The membership dataset is missing ${list.name}.`);
    for (const row of rows) {
      addMember(members, row.symbol, row.name, [list.id], row.sector, row.industry);
    }
  }
  return validateMembership([...members.values()], file.canonicalUniqueCount ?? CANONICAL_UNIQUE_COUNT);
}

export function membershipFromPublished(published: PublishedMembership): MembershipMember[] | null {
  const source = Array.isArray(published.membership) && published.membership.length > 0 ? published.membership : published.universe;
  if (!Array.isArray(source) || source.length === 0) return null;
  const members = new Map<string, MembershipMember>();
  for (const row of source) {
    const indexes = (row.indexes ?? []).map((item) => asIndex(item)).filter((item): item is IndexMembershipId => item != null);
    addMember(members, row.symbol, row.name, indexes, row.sector, row.industry);
  }
  return validateMembership([...members.values()]);
}

export function loadIndexMembershipFile(cwd = process.cwd()): MembershipMember[] | null {
  const file = path.join(cwd, "src", "data", "index-membership.json");
  if (!existsSync(file)) return null;
  return membershipFromLists(JSON.parse(readFileSync(file, "utf8")) as MembershipFile);
}

export function loadLastKnownGoodMembership(cwd = process.cwd(), publishedRaw?: string | null): MembershipMember[] {
  const fromFile = loadIndexMembershipFile(cwd);
  if (fromFile) return fromFile;
  if (!publishedRaw) throw new Error("No last-known-good membership is stored.");
  const published = JSON.parse(publishedRaw) as PublishedMembership;
  const fromPublished = membershipFromPublished(published);
  if (!fromPublished) throw new Error("The stored dataset has no constituent membership.");
  return fromPublished;
}

export function uniqueMembershipSymbols(members: MembershipMember[]) {
  return [...new Set(members.map((member) => member.symbol))].sort();
}

export function membershipRecords(
  members: MembershipMember[],
  scoredSymbols: Set<string>,
  reasons: Map<string, string>,
): MembershipRecord[] {
  return members.map((member) => {
    const scored = scoredSymbols.has(member.symbol);
    return {
      symbol: member.symbol,
      name: member.name,
      indexes: member.indexes,
      status: scored ? "scored" : "unavailable",
      reason: scored ? null : reasons.get(member.symbol) ?? "missing-score",
      sector: member.sector,
      industry: member.industry,
    };
  });
}
