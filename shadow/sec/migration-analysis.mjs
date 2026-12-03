import { readFileSync, writeFileSync } from "node:fs";

function parse(text) {
  const lines = text.trim().split(/\n/);
  const rows = [];
  for (const line of lines) {
    const cells = [];
    let current = "";
    let quoted = false;
    for (const char of line) {
      if (char === '"') quoted = !quoted;
      else if (char === "," && !quoted) {
        cells.push(current);
        current = "";
      } else current += char;
    }
    cells.push(current);
    rows.push(cells);
  }
  const header = rows[0];
  return rows.slice(1).map((cells) => Object.fromEntries(header.map((key, index) => [key, cells[index] ?? ""])));
}

function num(value) {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function rel(sec, published) {
  if (sec == null || published == null) return null;
  const gap = Math.abs(sec - published);
  const base = Math.max(Math.abs(published), 1e-9);
  return { gap, relative: gap / base };
}

const coverage = parse(readFileSync("shadow/sec/reports/universe-coverage.csv", "utf8"));
const classes = parse(readFileSync("shadow/sec/reports/universe-classification.csv", "utf8"));
const universe = JSON.parse(readFileSync("src/data/top-rated.json", "utf8")).universe;
const bySymbol = new Map(universe.map((row) => [row.symbol, row]));
const cover = new Map(coverage.map((row) => [row.symbol, row]));

const classA = classes.filter((row) => row.classification === "A");
const ordinaryA = classA.filter((row) => row.industry_group === "general");
console.log("class A", classA.length, "ordinary all-three", ordinaryA.length, "insurer", classA.filter((r) => r.industry_group === "insurance").length, "reit", classA.filter((r) => r.industry_group === "reit").length, "bank", classA.filter((r) => r.industry_group === "bank").length);

function tally(rows, keyFn) {
  const map = new Map();
  for (const row of rows) {
    const key = keyFn(row);
    const item = map.get(key) ?? { companies: 0, A: 0 };
    item.companies += 1;
    if (row.classification === "A") item.A += 1;
    map.set(key, item);
  }
  return [...map.entries()].map(([key, value]) => ({ key, ...value, rate: value.A / value.companies })).sort((a, b) => b.rate - a.rate || b.companies - a.companies);
}

const withSector = classes.map((row) => ({ ...row, sector: cover.get(row.ticker)?.sector ?? "", cap: bySymbol.get(row.ticker)?.marketCap ?? 0 }));
console.log("\nSECTOR");
for (const row of tally(withSector, (row) => row.sector)) console.log(`${row.key}\t${row.A}/${row.companies}\t${(row.rate * 100).toFixed(1)}`);
console.log("\nINDUSTRY GROUP already known");
console.log("\nINDUSTRY rate, min 8 companies");
for (const row of tally(withSector, (row) => row.industry).filter((row) => row.companies >= 8)) console.log(`${row.key}\t${row.A}/${row.companies}\t${(row.rate * 100).toFixed(1)}`);

const caps = withSector.map((row) => row.cap).filter((cap) => cap > 0).sort((a, b) => a - b);
const medianCap = caps[Math.floor(caps.length / 2)];
const aCaps = classA.map((row) => bySymbol.get(row.ticker)?.marketCap ?? 0).filter((cap) => cap > 0).sort((a, b) => a - b);
const aMedian = aCaps[Math.floor(aCaps.length / 2)];
console.log("\nmedian cap universe", medianCap, "class A", aMedian);
const large = withSector.filter((row) => row.cap >= 100e9);
console.log("large cap >=100b", large.length, "class A", large.filter((row) => row.classification === "A").length);
const outside = large.filter((row) => row.classification !== "A").sort((a, b) => b.cap - a.cap);
console.log("large outside A");
for (const row of outside.slice(0, 25)) console.log(`${row.ticker}\t${row.classification}\t${(row.cap / 1e9).toFixed(0)}b\t${row.industry}\t${row.explanation.slice(0, 120)}`);

function kindFor(row) {
  const facts = cover.get(row.ticker);
  const kinds = [];
  const growth = rel(num(facts.sec_growth), num(facts.published_growth));
  const margin = rel(num(facts.sec_margin), num(facts.published_margin));
  const current = rel(num(facts.sec_current), num(facts.published_current));
  const debt = rel(num(facts.sec_debt), num(facts.published_debt));
  const bits = [
    ["growth", growth, facts.growth_metric_match, facts.revenue_end, facts.latest_annual_period],
    ["margin", margin, facts.margin_metric_match, facts.revenue_end, facts.latest_annual_period],
    ["current", current, facts.current_ratio_metric_match, "", ""],
    ["debt", debt, facts.debt_metric_match, "", ""],
  ];
  if ((facts.currency && facts.currency !== "USD") || facts.taxonomy === "ifrs-full") kinds.push("currency or taxonomy");
  if (facts.revenue_end && facts.latest_annual_period && facts.revenue_end.slice(0, 7) !== facts.latest_annual_period.slice(0, 7)) kinds.push("period");
  if (row.debt_investigation.includes("another carrying amount") || row.debt_investigation.includes("= ") && row.debt_investigation.includes("This concept is not adopted")) kinds.push("other concept matches, not adopted");
  if (row.industry_group === "bank") kinds.push("bank revenue definition");
  let minor = false;
  let genuine = false;
  for (const [name, gap, match] of bits) {
    if (match !== "false" || !gap) continue;
    const small = gap.gap <= 0.02 || gap.relative <= 0.05;
    if (small) minor = true;
    else genuine = true;
    if (name === "debt" && !small) kinds.push("debt definition");
  }
  if (minor && !genuine && !kinds.includes("bank revenue definition") && !kinds.includes("other concept matches, not adopted")) kinds.push("minor presentation");
  if (genuine) kinds.push("genuine figure difference");
  if (!kinds.length) kinds.push("unclassified");
  return [...new Set(kinds)];
}

const bKinds = new Map();
for (const row of classes.filter((item) => item.classification === "B")) {
  const kinds = kindFor(row);
  const key = kinds.slice().sort().join(" + ");
  bKinds.set(key, (bKinds.get(key) ?? 0) + 1);
}
console.log("\nCLASS B COMBINATIONS");
for (const [key, count] of [...bKinds.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30)) console.log(`${count}\t${key}`);

const primary = new Map();
for (const row of classes.filter((item) => item.classification === "B")) {
  const kinds = kindFor(row);
  const label = kinds.includes("bank revenue definition") ? "accounting definition"
    : kinds.includes("other concept matches, not adopted") ? "equivalent concept not adopted"
    : kinds.includes("currency or taxonomy") ? "currency or taxonomy"
    : kinds.includes("period") ? "period"
    : kinds.includes("minor presentation") && !kinds.includes("genuine figure difference") ? "minor presentation"
    : kinds.includes("debt definition") ? "accounting definition"
    : "genuine figure difference";
  primary.set(label, (primary.get(label) ?? 0) + 1);
}
console.log("\nPRIMARY");
console.log([...primary.entries()].sort((a, b) => b[1] - a[1]));

function pillarStatus(row) {
  const facts = cover.get(row.ticker);
  const ordinary = row.industry_group === "general";
  const growth = facts.growth_metric_match === "true" ? "SAFE" : facts.growth_supportable === "true" ? "NOT SAFE" : "UNSUPPORTED";
  let quality = "UNSUPPORTED";
  let health = "UNSUPPORTED";
  if (ordinary) {
    quality = facts.margin_metric_match === "true" ? "SAFE" : facts.quality_supportable === "true" ? "NOT SAFE" : "UNSUPPORTED";
    const publishedDebt = num(facts.published_debt);
    const secDebt = num(facts.sec_debt);
    const debtOk = facts.debt_metric_match === "true" || (publishedDebt != null && publishedDebt < 0 && (secDebt == null || secDebt < 0));
    const currentOk = facts.published_current === "" || facts.current_ratio_metric_match === "true";
    if (facts.health_supportable !== "true") health = "UNSUPPORTED";
    else if (debtOk && currentOk) health = "SAFE";
    else health = "NOT SAFE";
  }
  return { growth, quality, health };
}

const matrix = [["ticker", "company_name", "industry_group", "sector", "classification", "growth", "quality", "health", "market_cap"]];
const counts = { growth: { SAFE: 0, "NOT SAFE": 0, UNSUPPORTED: 0 }, quality: { SAFE: 0, "NOT SAFE": 0, UNSUPPORTED: 0 }, health: { SAFE: 0, "NOT SAFE": 0, UNSUPPORTED: 0 } };
let allThree = 0;
let growthAndQuality = 0;
for (const row of classes) {
  const status = pillarStatus(row);
  if (status.growth === "SAFE" && status.quality === "SAFE" && status.health === "SAFE") allThree += 1;
  if (status.growth === "SAFE" && status.quality === "SAFE") growthAndQuality += 1;
  for (const pillar of ["growth", "quality", "health"]) counts[pillar][status[pillar]] += 1;
  const sector = cover.get(row.ticker)?.sector ?? "";
  matrix.push([row.ticker, row.company_name, row.industry_group, sector, row.classification, status.growth, status.quality, status.health, String(bySymbol.get(row.ticker)?.marketCap ?? "")]);
}
console.log("\nMATRIX", counts, "all three SAFE", allThree, "growth+quality SAFE", growthAndQuality);
writeFileSync("shadow/sec/reports/migration-matrix.csv", matrix.map((row) => row.map((cell) => /[",\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell).join(",")).join("\n") + "\n");

const debtBoth = coverage.filter((row) => row.group === "general" && row.published_debt !== "" && row.sec_debt !== "" && row.debt_metric_match === "false");
const debtNone = coverage.filter((row) => row.group === "general" && row.published_debt !== "" && row.sec_debt === "");
const buckets = new Map();
function debtBucket(row) {
  const text = classes.find((item) => item.ticker === row.symbol)?.debt_investigation ?? "";
  const published = num(row.published_debt);
  if (text.includes("negative equity") || (published != null && published < 0 && row.sec_debt === "")) return "negative-equity rule, ratio not used";
  if (text.includes("about zero")) return "published ratio near zero, no interest-bearing carrying amount";
  if (text.includes("This concept is not adopted")) return "other carrying amount matches, not adopted";
  if (text.startsWith("no interest-bearing") || text.includes("no interest-bearing carrying amount is on the equity date")) return "no carrying amount on the equity date";
  if (row.sec_debt === "") return "SEC ratio unavailable";
  return "definition differs or not reproducible";
}
for (const row of [...debtBoth, ...debtNone]) buckets.set(debtBucket(row), (buckets.get(debtBucket(row)) ?? 0) + 1);
const exclusive = new Map();
const minorExamples = [];
for (const row of classes.filter((item) => item.classification === "B")) {
  const facts = cover.get(row.ticker);
  const gaps = [
    ["growth", rel(num(facts.sec_growth), num(facts.published_growth)), facts.growth_metric_match],
    ["margin", rel(num(facts.sec_margin), num(facts.published_margin)), facts.margin_metric_match],
    ["current", rel(num(facts.sec_current), num(facts.published_current)), facts.current_ratio_metric_match],
    ["debt", rel(num(facts.sec_debt), num(facts.published_debt)), facts.debt_metric_match],
  ].filter((item) => item[2] === "false" && item[1]);
  const onlyMinor = gaps.length > 0 && gaps.every((item) => item[1].gap <= 0.01 && item[1].relative <= 0.03);
  const period = facts.revenue_end && facts.latest_annual_period && facts.revenue_end.slice(0, 7) !== facts.latest_annual_period.slice(0, 7);
  const otherConcept = (row.debt_investigation || "").includes("This concept is not adopted");
  const failed = gaps.map((item) => item[0]);
  let label = "genuine difference in the reported figures";
  if (row.industry_group === "bank") label = "accounting definition: bank revenue";
  else if ((facts.currency && facts.currency !== "USD") || facts.taxonomy === "ifrs-full") label = "currency or IFRS taxonomy";
  else if (period && failed.every((name) => name === "growth" || name === "margin")) label = "different fiscal period";
  else if (otherConcept && failed.includes("debt")) label = "different carrying-amount concept, not adopted";
  else if (onlyMinor) label = "just outside the 1.5 percent match tolerance";
  else if (failed.length === 1 && failed[0] === "debt") label = "published debt ratio not reproducible";
  else if (failed.includes("debt")) label = "debt ratio not reproducible, and another figure also differs";
  exclusive.set(label, (exclusive.get(label) ?? 0) + 1);
  if (onlyMinor) minorExamples.push(`${row.ticker} ${failed.map((name, index) => name).join("/")} ${gaps.map((item) => item[0] + " gap " + item[1].gap.toFixed(4) + " rel " + (item[1].relative * 100).toFixed(1) + "%").join("; ")}`);
}
console.log("\nEXCLUSIVE");
for (const [key, count] of [...exclusive.entries()].sort((a, b) => b[1] - a[1])) console.log(count, key);
console.log("minor examples", minorExamples.length);
console.log(minorExamples.slice(0, 12).join("\n"));
const split = { both: new Map(), none: new Map() };
for (const row of debtBoth) split.both.set(debtBucket(row), (split.both.get(debtBucket(row)) ?? 0) + 1);
for (const row of debtNone) split.none.set(debtBucket(row), (split.none.get(debtBucket(row)) ?? 0) + 1);
console.log("BOTH", [...split.both.entries()]);
console.log("NONE", [...split.none.entries()]);
