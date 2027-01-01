import { createHash } from "node:crypto";
import { parseDocument, DomUtils } from "htmlparser2";
import type { ChildNode, Document, Element } from "domhandler";
import { classFactCompatibility, isClassDependentConcept, type SecurityIdentity } from "./security-identity";
import { XBRL_PARSER_VERSION, type FilingObservation, type ObservationPeriodKind, type ParseIssue, type ParsedFiling } from "./xbrl-observation";

const STANDARD_PREFIXES = new Set(["us-gaap", "dei", "ifrs-full", "srt", "country", "currency", "exch", "stpr", "invest", "ecd"]);
const DAY_MS = 86_400_000;

export type ParseFilingOptions = {
  html: string;
  cik?: string | null;
  ticker?: string | null;
  identity?: SecurityIdentity | null;
  accession?: string | null;
  form?: string | null;
  filingDate?: string | null;
  reportDate?: string | null;
  filingUrl?: string | null;
  sourceDocument?: string | null;
  extractedAt?: string;
};

type ContextRecord = {
  id: string;
  periodStart: string | null;
  periodEnd: string | null;
  instant: string | null;
  entityIdentifier: string | null;
  explicitDimensions: Array<{ dimension: string; member: string }>;
  typedDimensions: Array<{ dimension: string; raw: string }>;
  raw: string;
};

type UnitRecord = {
  id: string;
  original: string;
  normalized: string | null;
};

function isElement(node: ChildNode): node is Element {
  return node.type === "tag" || node.type === "script" || node.type === "style";
}

function localName(name: string) {
  const parts = name.toLowerCase().split(":");
  return parts[parts.length - 1] ?? name.toLowerCase();
}

function walk(nodes: ChildNode[], visit: (element: Element) => void) {
  for (const node of nodes) {
    if (!isElement(node)) continue;
    visit(node);
    if (node.children?.length) walk(node.children, visit);
  }
}

function attr(element: Element, name: string) {
  const value = element.attribs?.[name] ?? element.attribs?.[name.toLowerCase()];
  return value == null || value === "" ? null : value;
}

function textOf(element: Element) {
  return DomUtils.getText(element).replace(/\u00a0/g, " ").trim();
}

function innerRaw(element: Element) {
  return element.children.map((child) => DomUtils.getOuterHTML(child)).join("");
}

function periodKind(start: string | null, end: string | null, instant: string | null): ObservationPeriodKind {
  if (instant) return "instant";
  if (!start || !end) return "unknown";
  const days = (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY_MS;
  if (days >= 350 && days <= 380) return "annual";
  if (days >= 70 && days <= 120) return "quarter";
  if (days > 120 && days < 350) return "year_to_date";
  return "duration";
}

function splitConcept(qualified: string) {
  const index = qualified.indexOf(":");
  if (index < 0) return { namespace: "", localName: qualified };
  return { namespace: qualified.slice(0, index), localName: qualified.slice(index + 1) };
}

function normalizeNumeric(raw: string, scaleText: string | null, signText: string | null): {
  numericValue: number | null;
  scale: number | null;
  error: string | null;
} {
  const compact = raw.replace(/,/g, "").replace(/\s+/g, "").replace(/^\((.*)\)$/, "-$1");
  if (scaleText != null && !/^-?\d+$/.test(scaleText)) {
    return { numericValue: null, scale: null, error: "scale is invalid" };
  }
  const scale = scaleText == null || scaleText === "" ? 0 : Number(scaleText);
  if (!compact || compact === "-" || compact === "—" || compact === "–") {
    return { numericValue: null, scale, error: "value is not numeric" };
  }
  const parsed = Number(compact);
  if (!Number.isFinite(parsed)) {
    return { numericValue: null, scale, error: "value is not numeric" };
  }
  let value = parsed * 10 ** scale;
  if (signText === "-") value = -Math.abs(value);
  if (signText != null && signText !== "" && signText !== "-") {
    return { numericValue: null, scale, error: "sign attribute is invalid" };
  }
  return { numericValue: value, scale, error: null };
}

function fractionRaw(element: Element) {
  let numerator: string | null = null;
  let denominator: string | null = null;
  walk(element.children, (child) => {
    const name = localName(child.name);
    if (name === "numerator") numerator = textOf(child);
    if (name === "denominator") denominator = textOf(child);
  });
  if (numerator != null && denominator != null) return `${numerator}/${denominator}`;
  return textOf(element);
}

function fractionNumber(raw: string) {
  const [left, right] = raw.split("/");
  if (left == null || right == null) return raw;
  const numerator = Number(left.replace(/,/g, ""));
  const denominator = Number(right.replace(/,/g, ""));
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return raw;
  return String(numerator / denominator);
}

function normalizeUnit(original: string | null, unit: UnitRecord | undefined): string | null {
  const source = (unit?.normalized ?? original ?? "").toLowerCase();
  if (!source) return null;
  if ((source.includes("usd") || source.includes("iso4217:usd")) && source.includes("share")) return "USD/shares";
  if (source === "usd" || source === "iso4217:usd" || source === "unitedstatesofamericadollars") return "USD";
  if (source === "shares" || source === "xbrli:shares" || source.endsWith(":shares")) return "shares";
  const currency = source.replace(/^iso4217:/, "");
  if (/^[a-z]{3}$/.test(currency)) return currency.toUpperCase();
  if (/^[a-z]{3}\/[a-z]+$/.test(currency)) return currency.toUpperCase();
  return unit?.normalized ?? original;
}

function collectContexts(root: Document): Map<string, ContextRecord> {
  const contexts = new Map<string, ContextRecord>();
  walk(root.children, (element) => {
    if (localName(element.name) !== "context") return;
    const id = attr(element, "id");
    if (!id) return;
    const record: ContextRecord = {
      id,
      periodStart: null,
      periodEnd: null,
      instant: null,
      entityIdentifier: null,
      explicitDimensions: [],
      typedDimensions: [],
      raw: DomUtils.getOuterHTML(element),
    };
    walk(element.children, (child) => {
      const name = localName(child.name);
      if (name === "startdate") record.periodStart = textOf(child);
      if (name === "enddate") record.periodEnd = textOf(child);
      if (name === "instant") record.instant = textOf(child);
      if (name === "identifier") record.entityIdentifier = textOf(child);
      if (name === "explicitmember") {
        record.explicitDimensions.push({
          dimension: attr(child, "dimension") ?? "",
          member: textOf(child),
        });
      }
      if (name === "typedmember") {
        record.typedDimensions.push({
          dimension: attr(child, "dimension") ?? "",
          raw: innerRaw(child) || textOf(child),
        });
      }
    });
    if (record.instant && !record.periodEnd) record.periodEnd = record.instant;
    contexts.set(id, record);
  });
  return contexts;
}

function collectUnits(root: Document): Map<string, UnitRecord> {
  const units = new Map<string, UnitRecord>();
  walk(root.children, (element) => {
    if (localName(element.name) !== "unit") return;
    const id = attr(element, "id");
    if (!id) return;
    const measures: string[] = [];
    const numerator: string[] = [];
    const denominator: string[] = [];
    let inDenominator = false;
    let divided = false;
    walk(element.children, (child) => {
      const name = localName(child.name);
      if (name === "divide") divided = true;
      if (name === "unitdenominator") inDenominator = true;
      if (name === "unitnumerator") inDenominator = false;
      if (name === "measure") {
        const measure = textOf(child);
        measures.push(measure);
        if (divided && inDenominator) denominator.push(measure);
        else numerator.push(measure);
      }
    });
    const original = measures.join(divided ? "/" : " ");
    const normalized = divided && numerator.length && denominator.length
      ? `${numerator.join("*")}/${denominator.join("*")}`
      : original || null;
    units.set(id, { id, original: original || id, normalized });
  });
  return units;
}

function accountingStatus(observation: Pick<FilingObservation, "localName" | "issuerExtension">): FilingObservation["accountingStatus"] {
  if (observation.issuerExtension) return "PENDING_ACCOUNTING_APPROVAL";
  if (isClassDependentConcept(observation.localName)) return "PENDING_ACCOUNTING_APPROVAL";
  if (observation.localName !== "EarningsPerShareDiluted" && /PerDilutedShare|Diluted$/.test(observation.localName)) {
    return "PENDING_ACCOUNTING_APPROVAL";
  }
  if (observation.localName === "EarningsPerShareBasic") return "PENDING_ACCOUNTING_APPROVAL";
  if (observation.localName === "NetIncomeLossAvailableToCommonStockholdersBasic" || observation.localName === "ProfitLoss") {
    return "PENDING_ACCOUNTING_APPROVAL";
  }
  return "EVIDENCE_ONLY";
}

function isInsideHidden(element: Element) {
  let current: Element["parent"] = element.parent;
  while (current) {
    if ("name" in current && localName(current.name) === "hidden") return true;
    current = "parent" in current ? current.parent : null;
  }
  return false;
}

/**
 * Parses an SEC inline XBRL HTML document into normalized observations.
 * Dimensions, contexts, and raw values are preserved. Scoring is not performed.
 */
export function parseInlineXbrlFiling(options: ParseFilingOptions): ParsedFiling {
  const extractedAt = options.extractedAt ?? new Date().toISOString();
  const document = parseDocument(options.html, {
    lowerCaseTags: true,
    lowerCaseAttributeNames: false,
    decodeEntities: true,
    recognizeSelfClosing: true,
  });
  const issues: ParseIssue[] = [];
  const contexts = collectContexts(document);
  const units = collectUnits(document);
  const observations: FilingObservation[] = [];

  walk(document.children, (element) => {
    const tag = localName(element.name);
    if (tag !== "nonfraction" && tag !== "fraction" && tag !== "nonnumeric") return;
    const qualified = attr(element, "name");
    if (!qualified) {
      issues.push({ code: "MISSING_CONCEPT", detail: "inline fact is missing a name attribute" });
      return;
    }
    const contextId = attr(element, "contextref") ?? attr(element, "contextRef") ?? "";
    const context = contexts.get(contextId);
    if (!context) {
      issues.push({ code: "MISSING_CONTEXT", detail: `context ${contextId || "(none)"} is not defined for ${qualified}` });
    }
    const unitRef = attr(element, "unitref") ?? attr(element, "unitRef");
    const unit = unitRef ? units.get(unitRef) : undefined;
    const rawValue = tag === "fraction" ? fractionRaw(element) : textOf(element);
    const numeric = tag === "nonnumeric"
      ? { numericValue: null, scale: null, error: null }
      : normalizeNumeric(tag === "fraction" ? fractionNumber(rawValue) : rawValue, attr(element, "scale"), attr(element, "sign"));
    const { namespace, localName: concept } = splitConcept(qualified);
    const identity = options.identity ?? null;
    const dimensions = context?.explicitDimensions.map((item) => item.member) ?? [];
    if (identity && isClassDependentConcept(concept)) {
      classFactCompatibility(identity, {
        concept,
        dimensions,
        undimensioned: dimensions.length === 0,
      });
    }
    const observation: FilingObservation = {
      cik: options.cik ?? identity?.cik ?? context?.entityIdentifier ?? null,
      ticker: options.ticker ?? identity?.ticker ?? null,
      listedSecurityClass: identity?.listedSecurityClass ?? null,
      shareClassIdentifier: identity?.shareClassIdentifier ?? null,
      accession: options.accession ?? null,
      namespace,
      localName: concept,
      qualifiedConcept: qualified,
      standardConcept: STANDARD_PREFIXES.has(namespace.toLowerCase()),
      issuerExtension: Boolean(namespace) && !STANDARD_PREFIXES.has(namespace.toLowerCase()),
      rawValue,
      numericValue: numeric.numericValue,
      normalizationError: numeric.error,
      originalUnit: unit?.original ?? unitRef,
      normalizedUnit: normalizeUnit(unitRef, unit),
      scale: numeric.scale,
      sign: attr(element, "sign"),
      decimals: attr(element, "decimals"),
      contextId,
      periodStart: context?.periodStart ?? null,
      periodEnd: context?.periodEnd ?? context?.instant ?? null,
      instant: context?.instant ?? null,
      periodKind: periodKind(context?.periodStart ?? null, context?.periodEnd ?? null, context?.instant ?? null),
      entityIdentifier: context?.entityIdentifier ?? null,
      explicitDimensions: context?.explicitDimensions ?? [],
      typedDimensions: context?.typedDimensions ?? [],
      memberValues: context?.explicitDimensions.map((item) => item.member) ?? [],
      rawContext: context?.raw ?? null,
      form: options.form ?? null,
      filingDate: options.filingDate ?? null,
      reportDate: options.reportDate ?? null,
      filingUrl: options.filingUrl ?? null,
      sourceDocument: options.sourceDocument ?? null,
      extractedAt,
      parserVersion: XBRL_PARSER_VERSION,
      hidden: isInsideHidden(element),
      duplicate: false,
      conflict: false,
      scoringEligible: false,
      accountingStatus: "EVIDENCE_ONLY",
    };
    observation.accountingStatus = accountingStatus(observation);
    observations.push(observation);
  });

  const groups = new Map<string, FilingObservation[]>();
  for (const observation of observations) {
    const key = [observation.qualifiedConcept, observation.contextId, observation.originalUnit ?? ""].join("|");
    const list = groups.get(key) ?? [];
    list.push(observation);
    groups.set(key, list);
  }
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const values = new Set(list.map((item) => `${item.rawValue}|${item.numericValue}`));
    for (const item of list) {
      item.duplicate = values.size === 1;
      item.conflict = values.size > 1;
    }
  }

  observations.sort((left, right) =>
    [left.qualifiedConcept, left.periodEnd ?? "", left.contextId, left.rawValue].join("|").localeCompare(
      [right.qualifiedConcept, right.periodEnd ?? "", right.contextId, right.rawValue].join("|"),
    ),
  );

  return {
    observations,
    issues,
    parserVersion: XBRL_PARSER_VERSION,
    contentHash: createHash("sha256").update(options.html).digest("hex"),
  };
}

export function parseFilingOnce(cache: Map<string, ParsedFiling>, options: ParseFilingOptions): ParsedFiling {
  const key = createHash("sha256").update(options.html).digest("hex");
  const cached = cache.get(key);
  if (cached) return cached;
  const parsed = parseInlineXbrlFiling(options);
  cache.set(key, parsed);
  return parsed;
}
