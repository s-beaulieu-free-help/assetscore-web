/**
 * Canonical security identity and listed-class mapping.
 * This is a security-mapping layer. It is not a scoring-exception list.
 */

export type IdentityValidationStatus = "verified" | "unverified" | "ambiguous" | "conflicting";
export type ClassScope = "single_class" | "multi_class" | "unknown";
export type SecurityType = "common_stock" | "preferred_stock" | "unknown";

export type IdentityEvidence = {
  source: string;
  detail: string;
};

export type SecurityIdentity = {
  ticker: string;
  cik: string;
  exchange: string | null;
  reportingCurrency: string | null;
  listedSecurityClass: string | null;
  shareClassIdentifier: string | null;
  securityType: SecurityType;
  universeEligible: boolean | null;
  classScope: ClassScope;
  evidence: IdentityEvidence[];
  validationStatus: IdentityValidationStatus;
};

export type ClassFactCandidate = {
  concept: string;
  dimensions?: string[] | null;
  shareClassIdentifier?: string | null;
  undimensioned?: boolean;
};

const CLASS_DEPENDENT_CONCEPTS = new Set([
  "EarningsPerShareDiluted",
  "EarningsPerShareBasic",
  "ttm_diluted_eps",
  "shares_outstanding",
  "CommonStockSharesOutstanding",
  "EntityCommonStockSharesOutstanding",
  "WeightedAverageNumberOfDilutedSharesOutstanding",
  "diluted_weighted_average_shares",
]);

export function normalizeCik(value: string | number | null | undefined): string | null {
  if (value == null) return null;
  const digits = String(value).trim().replace(/^CIK/i, "").replace(/\D/g, "");
  if (!digits || digits.length > 10) return null;
  return digits.padStart(10, "0");
}

export function normalizeAssetScoreTicker(value: string): string {
  return value.trim().toUpperCase().replace(/\./g, "-");
}

function evidence(source: string, detail: string): IdentityEvidence {
  return { source, detail };
}

/**
 * Diagnostic identity records. Every field is taken from Phase 4.1 filing or
 * submissions fixtures. Class is not inferred from ticker spelling.
 */
export const DIAGNOSTIC_SECURITY_IDENTITIES: readonly SecurityIdentity[] = [
  {
    ticker: "V",
    cik: "0001403161",
    exchange: "NYSE",
    reportingCurrency: "USD",
    listedSecurityClass: "Class A Common Stock",
    shareClassIdentifier: "us-gaap:CommonClassAMember",
    securityType: "common_stock",
    universeEligible: true,
    classScope: "multi_class",
    evidence: [
      evidence("visa-submissions.json", "CIK 0001403161, ticker V, exchange NYSE"),
      evidence("visa-10k-2026-09-30.htm", "dei:TradingSymbol V; dei:Security12bTitle Class A Common Stock; CommonClassAMember present"),
    ],
    validationStatus: "verified",
  },
  {
    ticker: "STZ",
    cik: "0000016918",
    exchange: "NYSE",
    reportingCurrency: "USD",
    listedSecurityClass: "Class A Common Stock",
    shareClassIdentifier: "us-gaap:CommonClassAMember",
    securityType: "common_stock",
    universeEligible: true,
    classScope: "multi_class",
    evidence: [
      evidence("STZ-submissions.json", "CIK 0000016918, ticker STZ, exchange NYSE"),
      evidence("STZ-2026-02-28.htm", "dei:TradingSymbol STZ; dei:Security12bTitle Class A Common Stock; Class A 172172544 and Class 1 Common Stock 25923 outstanding as of 2026-04-17; Class B elimination disclosed"),
    ],
    validationStatus: "verified",
  },
  {
    ticker: "KKR",
    cik: "0001404912",
    exchange: "NYSE",
    reportingCurrency: "USD",
    listedSecurityClass: "Common Stock",
    shareClassIdentifier: "us-gaap:CommonStockMember",
    securityType: "common_stock",
    universeEligible: true,
    classScope: "multi_class",
    evidence: [
      evidence("KKR-submissions.json", "CIK 0001404912 lists common ticker KKR and preferred tickers KKR-PD, KKRS, KKRT"),
      evidence("KKR-2025-12-31.htm", "dei:TradingSymbol KKR; dei:Security12bTitle Common Stock"),
    ],
    validationStatus: "verified",
  },
  {
    ticker: "ABNB",
    cik: "0001559720",
    exchange: "Nasdaq",
    reportingCurrency: "USD",
    listedSecurityClass: "Class A common stock",
    shareClassIdentifier: "us-gaap:CommonClassAMember",
    securityType: "common_stock",
    universeEligible: true,
    classScope: "multi_class",
    evidence: [
      evidence("ABNB-submissions.json", "CIK 0001559720, ticker ABNB, exchange Nasdaq"),
      evidence("ABNB-2025-12-31.htm", "dei:TradingSymbol ABNB; dei:Security12bTitle Class A common stock; Class B and Class C members present"),
    ],
    validationStatus: "verified",
  },
  {
    ticker: "ARES",
    cik: "0001176948",
    exchange: "NYSE",
    reportingCurrency: "USD",
    listedSecurityClass: "Class A common stock",
    shareClassIdentifier: "us-gaap:CommonClassAMember",
    securityType: "common_stock",
    universeEligible: true,
    classScope: "multi_class",
    evidence: [
      evidence("ARES-submissions.json", "CIK 0001176948 lists common ticker ARES and preferred ticker ARES-PB"),
      evidence("ARES-2025-12-31.htm", "dei:TradingSymbol ARES; dei:Security12bTitle Class A common stock"),
    ],
    validationStatus: "verified",
  },
  {
    ticker: "BRK-B",
    cik: "0001067983",
    exchange: "NYSE",
    reportingCurrency: "USD",
    listedSecurityClass: "Class B Common Stock",
    shareClassIdentifier: "us-gaap:CommonClassBMember",
    securityType: "common_stock",
    universeEligible: true,
    classScope: "multi_class",
    evidence: [
      evidence("BRK-B-submissions.json", "CIK 0001067983 lists BRK-B and BRK-A"),
      evidence("BRK-B-2025-12-31.htm", "dei:TradingSymbol BRK.B paired with Class B Common Stock; BRK.A paired with Class A Common Stock"),
    ],
    validationStatus: "verified",
  },
  {
    ticker: "XOM",
    cik: "0002115436",
    exchange: "NYSE",
    reportingCurrency: "USD",
    listedSecurityClass: "Common Stock",
    shareClassIdentifier: null,
    securityType: "common_stock",
    universeEligible: true,
    classScope: "unknown",
    evidence: [
      evidence("company_tickers.json", "ticker XOM maps to CIK 2115436, title ExxonMobil Holdings Corp"),
      evidence("submissions-0002115436.json", "CIK 0002115436, name ExxonMobil Holdings Corp, ticker XOM, exchange NYSE, EIN 414104094"),
      evidence("otherlisted.txt", "XOM|ExxonMobil Holdings Corporation Common Stock|N|XOM"),
      evidence("submissions-0002115436.json", "8-K12B accession 0001193125-26-291990 filed 2026-07-01; successor filing history is distinct from predecessor CIK 0000034088"),
      evidence("XOM-2025-12-31.htm", "FY2025 10-K entity CIK 0000034088 is a different registrant and is not current XOM class evidence"),
    ],
    validationStatus: "verified",
  },
  {
    ticker: "BKR",
    cik: "0001701605",
    exchange: "The Nasdaq Stock Market LLC",
    reportingCurrency: "USD",
    listedSecurityClass: "Class A Common Stock",
    shareClassIdentifier: "us-gaap:CommonClassAMember",
    securityType: "common_stock",
    universeEligible: true,
    classScope: "single_class",
    evidence: [
      evidence("BKR-2025-12-31.htm", "dei:EntityCentralIndexKey 0001701605; dei:TradingSymbol BKR; dei:Security12bTitle Class A Common Stock; dei:SecurityExchangeName The Nasdaq Stock Market LLC; CommonClassAMember only"),
      evidence("companyfacts/0001701605.json", "Companyfacts CIK 1701605, entity Baker Hughes Company"),
    ],
    validationStatus: "verified",
  },
  {
    ticker: "ERIE",
    cik: "0000922621",
    exchange: "Nasdaq",
    reportingCurrency: "USD",
    listedSecurityClass: "Class A common stock",
    shareClassIdentifier: "us-gaap:CommonClassAMember",
    securityType: "common_stock",
    universeEligible: true,
    classScope: "multi_class",
    evidence: [
      evidence("ERIE-submissions.json", "CIK 0000922621, ticker ERIE, exchange Nasdaq"),
      evidence("ERIE-2025-12-31.htm", "dei:TradingSymbol ERIE; dei:Security12bTitle Class A common stock; Class B member present"),
    ],
    validationStatus: "verified",
  },
];

const IDENTITY_BY_TICKER = new Map(DIAGNOSTIC_SECURITY_IDENTITIES.map((row) => [row.ticker, row]));

export type RegistrantIdentity = SecurityIdentity & {
  registrantName: string;
  currentListedTicker: string | null;
};

/**
 * Registrant records are keyed by CIK. A historical filing symbol does not
 * replace the current listed-ticker mapping.
 */
export const REGISTRANT_IDENTITIES: readonly RegistrantIdentity[] = [
  {
    ticker: "",
    cik: "0000034088",
    exchange: "New York Stock Exchange",
    reportingCurrency: "USD",
    listedSecurityClass: "Common Stock, without par value",
    shareClassIdentifier: "us-gaap:CommonStockMember",
    securityType: "common_stock",
    universeEligible: null,
    classScope: "single_class",
    registrantName: "Exxon Mobil Corporation",
    currentListedTicker: null,
    evidence: [
      evidence("XOM-submissions.json", "CIK 0000034088, name EXXON MOBIL CORP, EIN 135409005, ticker list empty"),
      evidence("submissions-0000034088.json", "8-K accession 0001193125-26-291986 filed 2026-07-01; 25-NSE accession 0000876661-26-000593 filed 2026-07-02; predecessor remains a separate registrant"),
      evidence("XOM-2025-12-31.htm", "dei:EntityCentralIndexKey 0000034088; dei:EntityRegistrantName Exxon Mobil Corporation; dei:TradingSymbol XOM; dei:Security12bTitle Common Stock, without par value; CommonStockMember only"),
    ],
    validationStatus: "verified",
  },
  {
    ticker: "XOM",
    cik: "0002115436",
    exchange: "NYSE",
    reportingCurrency: "USD",
    listedSecurityClass: "Common Stock",
    shareClassIdentifier: null,
    securityType: "common_stock",
    universeEligible: true,
    classScope: "unknown",
    registrantName: "ExxonMobil Holdings Corp",
    currentListedTicker: "XOM",
    evidence: [
      evidence("submissions-0002115436.json", "CIK 0002115436, name ExxonMobil Holdings Corp, ticker XOM, exchange NYSE, EIN 414104094"),
      evidence("company_tickers.json", "ticker XOM maps to CIK 2115436"),
      evidence("submissions-0002115436.json", "distinct successor filing history includes 8-K12B 0001193125-26-291990 and 10-Q 0002115436-26-000020; predecessor facts are not merged"),
    ],
    validationStatus: "verified",
  },
];

const REGISTRANT_BY_CIK = new Map(REGISTRANT_IDENTITIES.map((row) => [row.cik, row]));

export function diagnosticIdentity(ticker: string): SecurityIdentity | null {
  return IDENTITY_BY_TICKER.get(normalizeAssetScoreTicker(ticker)) ?? null;
}

export function registrantIdentity(cik: string | number | null | undefined): RegistrantIdentity | null {
  const normalized = normalizeCik(cik);
  return normalized ? REGISTRANT_BY_CIK.get(normalized) ?? null : null;
}

export function companyfactsCikMatchesIssuer(companyfacts: unknown, issuerCik: string | number | null | undefined): boolean {
  const issuer = normalizeCik(issuerCik);
  if (!issuer) return true;
  if (!companyfacts || typeof companyfacts !== "object") return false;
  const factsCik = normalizeCik((companyfacts as { cik?: string | number }).cik);
  if (!factsCik) return false;
  return factsCik === issuer;
}

export function unverifiedIdentity(ticker: string, cik: string | number | null = null): SecurityIdentity {
  return {
    ticker: normalizeAssetScoreTicker(ticker),
    cik: normalizeCik(cik) ?? "",
    exchange: null,
    reportingCurrency: null,
    listedSecurityClass: null,
    shareClassIdentifier: null,
    securityType: "unknown",
    universeEligible: null,
    classScope: "unknown",
    evidence: [],
    validationStatus: "unverified",
  };
}

export function resolveSecurityIdentity(ticker: string, cik?: string | number | null): SecurityIdentity {
  const known = diagnosticIdentity(ticker);
  if (!known) return unverifiedIdentity(ticker, cik ?? null);
  const normalized = normalizeCik(cik);
  if (normalized && normalized !== known.cik) {
    return {
      ...known,
      cik: normalized,
      validationStatus: "conflicting",
      evidence: [...known.evidence, evidence("caller", `CIK ${normalized} conflicts with verified CIK ${known.cik}`)],
    };
  }
  return known;
}

export function filingEntityCik(observation: { entityIdentifier?: string | null; cik?: string | null }): string | null {
  return normalizeCik(observation.entityIdentifier) ?? null;
}

export function filingObservationMatchesIssuer(
  observation: { entityIdentifier?: string | null; cik?: string | null },
  issuerCik: string | number | null | undefined,
): boolean {
  const issuer = normalizeCik(issuerCik);
  const entity = filingEntityCik(observation);
  if (!issuer || !entity) return false;
  return entity === issuer;
}

export function identityAllowsFilingEvidence(identity: SecurityIdentity): boolean {
  return identity.validationStatus !== "conflicting" && identity.validationStatus !== "ambiguous";
}

export function isClassDependentConcept(concept: string): boolean {
  return CLASS_DEPENDENT_CONCEPTS.has(concept.replace(/^metric:/, ""));
}

export type ClassCompatibility =
  | { status: "compatible"; reason: string }
  | { status: "WRONG_CLASS"; reason: string }
  | { status: "WRONG_DIMENSION"; reason: string }
  | { status: "UNVERIFIED"; reason: string };

function factClassId(fact: ClassFactCandidate): string | null {
  if (fact.shareClassIdentifier) return fact.shareClassIdentifier;
  const dimensions = fact.dimensions ?? [];
  const member = dimensions.find((item) => /CommonClass[A-Z0-9]+Member|CommonStockMember/i.test(item));
  return member ?? null;
}

/**
 * Class-dependent facts are accepted only when listed-class compatibility is established.
 * An issuer-level undimensioned count is not applied to a multi-class listed security.
 */
export function classFactCompatibility(identity: SecurityIdentity, fact: ClassFactCandidate): ClassCompatibility {
  if (!isClassDependentConcept(fact.concept)) {
    return { status: "compatible", reason: "concept is not class-dependent" };
  }
  if (identity.validationStatus === "conflicting" || identity.validationStatus === "ambiguous") {
    return { status: "UNVERIFIED", reason: "identity evidence is conflicting or ambiguous" };
  }
  if (identity.validationStatus !== "verified" || identity.classScope === "unknown" || !identity.shareClassIdentifier) {
    return { status: "UNVERIFIED", reason: "listed-class identity is not established" };
  }
  const factClass = factClassId(fact);
  const undimensioned = fact.undimensioned === true || ((fact.dimensions ?? []).length === 0 && !fact.shareClassIdentifier);
  if (identity.classScope === "multi_class") {
    if (undimensioned || !factClass) {
      return { status: "WRONG_DIMENSION", reason: "issuer-level undimensioned fact is not applied to a multi-class listed security" };
    }
    if (factClass !== identity.shareClassIdentifier && !factClass.endsWith(identity.shareClassIdentifier.replace(/^us-gaap:/, ""))) {
      return { status: "WRONG_CLASS", reason: `fact class ${factClass} does not match listed class ${identity.shareClassIdentifier}` };
    }
    return { status: "compatible", reason: "fact class matches the listed security" };
  }
  if (factClass && factClass !== identity.shareClassIdentifier && !factClass.endsWith("CommonStockMember")) {
    return { status: "WRONG_CLASS", reason: `fact class ${factClass} does not match listed class ${identity.shareClassIdentifier}` };
  }
  return { status: "compatible", reason: "single-class issuer may use an undimensioned common-stock fact" };
}

export function classDependentMetricAllowed(ticker: string, concept: string, fact: ClassFactCandidate = { concept }): boolean {
  if (!isClassDependentConcept(concept)) return true;
  const identity = diagnosticIdentity(ticker);
  if (!identity) return true;
  return classFactCompatibility(identity, { ...fact, concept }).status === "compatible";
}
