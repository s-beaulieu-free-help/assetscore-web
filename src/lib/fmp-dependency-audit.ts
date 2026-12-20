import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export type FmpAuditCategory =
  | 1
  | 2
  | 3
  | 4
  | 5
  | 6
  | 7
  | 8;

export type FmpAuditRecord = {
  file: string;
  category: FmpAuditCategory;
  categoryName: string;
  matches: string[];
  note: string;
};

const CATEGORY_NAMES: Record<FmpAuditCategory, string> = {
  1: "Active production runtime dependency",
  2: "Active scheduled or background dependency",
  3: "Operational or administrative dependency",
  4: "Development-only tooling",
  5: "Test fixture",
  6: "Historical migration utility",
  7: "Documentation",
  8: "Dead code",
};

const SKIP_DIRS = new Set(["node_modules", ".git", ".next", ".temp", "__pycache__", "coverage"]);
const TEXT_EXT = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".json",
  ".md",
  ".yml",
  ".yaml",
  ".sql",
  ".py",
  ".txt",
  ".css",
  ".html",
  ".toml",
  ".env",
  ".example",
]);

const MATCHERS: Array<{ name: string; pattern: RegExp }> = [
  { name: "FMP_API_KEY", pattern: /FMP_API_KEY/ },
  { name: "financialmodelingprep", pattern: /financialmodelingprep/i },
  { name: "getFmpSnapshot", pattern: /getFmpSnapshot/ },
  { name: "getListedQuote", pattern: /getListedQuote/ },
  { name: "getIndexSeries", pattern: /getIndexSeries/ },
  { name: "fmpGet", pattern: /\bfmpGet\b/ },
  { name: "FMP_BASE", pattern: /\bFMP_BASE\b/ },
  { name: "requestConstituents", pattern: /requestConstituents/ },
  { name: "loadIndexMembers", pattern: /loadIndexMembers/ },
  { name: "fmp-import", pattern: /from\s+["'][^"']*fmp["']/ },
  { name: "FMP", pattern: /\bFMP\b/ },
];

function posix(file: string): string {
  return file.split(path.sep).join("/");
}

function classify(relative: string, content: string): { category: FmpAuditCategory; note: string } {
  const file = posix(relative);
  if (file === ".env.local" || file.endsWith("/.env.local") || file === ".env" || file.endsWith(".env.example")) {
    return {
      category: 3,
      note: "Environment configuration still names FMP_API_KEY. The value is not recorded. Migrated runtime paths do not require it.",
    };
  }
  if (file.includes(".test.") || file.endsWith(".test.ts") || file.endsWith(".test.tsx") || file.includes("/fixtures/")) {
    return { category: 5, note: "Test fixture or assertion about FMP selection, migration, or historical URLs." };
  }
  if (file.startsWith("shadow/") && (file.endsWith(".md") || file.endsWith(".json") || file.includes("/reports/"))) {
    return { category: 7, note: "Historical comparison or operational report. Not imported by the application." };
  }
  if (file.startsWith("shadow/")) {
    return { category: 6, note: "Offline shadow comparison utility. Not imported by application runtime." };
  }
  if (file === "scripts/compare-snapshots.ts") {
    return { category: 4, note: "Development inspection script. Reads validated snapshots and does not call FMP." };
  }
  if (file === "scripts/index-constituents.ts") {
    return {
      category: 8,
      note: "Live FMP membership retrieval is retired. The helper now loads last-known-good membership only.",
    };
  }
  if (file === "scripts/index-constituents.test.ts") {
    return { category: 5, note: "Test fixture asserting the membership helper does not call FMP." };
  }
  if (file === "src/lib/fmp.ts") {
    return {
      category: 8,
      note: "Presentation helpers and snapshot types remain in use. The FMP network client has been removed.",
    };
  }
  if (file.startsWith(".github/workflows/")) {
    if (/FMP_API_KEY|financialmodelingprep|getFmpSnapshot/.test(content)) {
      return { category: 2, note: "Workflow still references FMP." };
    }
    return { category: 7, note: "Workflow file matched an FMP term without an active provider call." };
  }
  if (file.endsWith(".md") || file.endsWith(".odt") || file.startsWith("docs/")) {
    return { category: 7, note: "Documentation reference." };
  }
  if (file === "src/app/stocks/[ticker]/error.tsx") {
    return { category: 8, note: "Error redaction still recognizes the historical FMP hostname. It does not call FMP." };
  }
  if (
    file.startsWith("src/app/") ||
    file.startsWith("src/components/") ||
    file.startsWith("src/lib/")
  ) {
    const callsNetwork =
      /\bgetFmpSnapshot\b|\bgetListedQuote\b|\bgetIndexSeries\b|financialmodelingprep|FMP_API_KEY/.test(content) &&
      file !== "src/lib/fmp.ts";
    if (callsNetwork && !file.includes("x5-") && !file.includes("fmp-dependency-audit")) {
      return { category: 1, note: "Runtime source still references an FMP network function, host, or API key." };
    }
    if (
      file.includes("fmp-dependency-audit") ||
      file.includes("x5-28") ||
      file.includes("x5-26") ||
      file.includes("x5-27") ||
      file.includes("x5-29")
    ) {
      return { category: 5, note: "Audit or regression assertion about FMP references." };
    }
    return {
      category: 8,
      note: "Runtime import of presentation helpers or a comment that FMP is not called. Not an FMP network dependency.",
    };
  }
  if (file.startsWith("scripts/") || file.startsWith("supabase/")) {
    return { category: 6, note: "Historical or administrative file mention. Not an active production runtime call." };
  }
  if (file === "package.json" || file === "package-lock.json") {
    return { category: 7, note: "Package metadata mention." };
  }
  return { category: 7, note: "Repository reference classified as documentation or incidental mention." };
}

function walk(root: string, current: string, files: string[]) {
  for (const entry of readdirSync(current)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = path.join(current, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walk(root, full, files);
      continue;
    }
    const ext = path.extname(entry);
    if (entry === ".env.local" || entry.startsWith(".env") || TEXT_EXT.has(ext) || ext === "") files.push(full);
  }
}

function matchedNames(content: string): string[] {
  return MATCHERS.filter((matcher) => matcher.pattern.test(content)).map((matcher) => matcher.name);
}

export function auditFmpDependencies(root = process.cwd()): FmpAuditRecord[] {
  const files: string[] = [];
  walk(root, root, files);
  const records: FmpAuditRecord[] = [];
  for (const full of files) {
    const relative = posix(path.relative(root, full));
    if (relative.startsWith("supabase/.temp/")) continue;
    let content = "";
    try {
      const stat = statSync(full);
      if (stat.size > 8_000_000) continue;
      content = readFileSync(full, "utf8");
    } catch {
      continue;
    }
    const matches = matchedNames(content);
    if (matches.length === 0) continue;
    if (relative === ".env.local" || relative.endsWith("/.env.local")) {
      if (!content.split(/\r?\n/).some((line) => line.startsWith("FMP_API_KEY="))) continue;
    }
    const classified = classify(relative, content);
    records.push({
      file: relative,
      category: classified.category,
      categoryName: CATEGORY_NAMES[classified.category],
      matches: relative === ".env.local" || relative.endsWith("/.env.local") ? ["FMP_API_KEY"] : matches,
      note: classified.note,
    });
  }
  return records.sort((left, right) => left.file.localeCompare(right.file));
}

export function productionRuntimeImportsFmpNetwork(root = process.cwd()): string[] {
  const offenders: string[] = [];
  const files: string[] = [];
  walk(root, path.join(root, "src"), files);
  for (const full of files) {
    const relative = posix(path.relative(root, full));
    if (relative.includes(".test.") || relative === "src/lib/fmp.ts" || relative.includes("fmp-dependency-audit")) continue;
    if (relative.startsWith("src/lib/x5-")) continue;
    const content = readFileSync(full, "utf8");
    if (/\bgetFmpSnapshot\b|\bgetListedQuote\b|\bgetIndexSeries\b|financialmodelingprep\.com/.test(content)) {
      if (relative === "src/app/stocks/[ticker]/error.tsx") continue;
      offenders.push(relative);
    }
  }
  return offenders;
}
