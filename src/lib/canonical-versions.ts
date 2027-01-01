import { XBRL_PARSER_VERSION } from "./xbrl-observation";

export const CANONICAL_METHODOLOGY_VERSION = "5";
export const CANONICAL_RECONCILIATION_VERSION = "m5-phase11-reconciliation-1";
export const CANONICAL_IDENTITY_MAP_VERSION = "m5-phase11-local-identity-1";
export const CANONICAL_UNIVERSE_VERSION = "published-518-v1";
export const CANONICAL_PARSER_VERSION = XBRL_PARSER_VERSION;
export const COMPANYFACTS_PARSER_VERSION = "m5-phase11-companyfacts-1";

export const REQUIRED_RECONCILED_METRICS = [
  "annual_revenue",
  "net_income",
  "shares_outstanding",
  "annual_diluted_eps",
] as const;
