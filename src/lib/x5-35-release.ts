/** X5.35 release constants. Production writes stay closed until separately authorized. */

import { createHash } from "node:crypto";
import { canonicalJson } from "./sec-ticker-manifest";

export const X535_METRIC_TICKERS = ["MRNA", "DD", "CPT"] as const;
export const X535_COVERAGE_TICKERS = ["GS", "VMRK"] as const;
export const X535_SCORE_TICKERS = ["MRNA", "DD", "CPT", "GS", "VMRK"] as const;
export const X535_UNSUPPORTED_TICKERS = ["APA", "XOM", "HONA", "SYF", "VYLR", "SPCX"] as const;

export const X535_CIK: Record<(typeof X535_METRIC_TICKERS)[number], string> = {
  MRNA: "0001682852",
  DD: "0001666700",
  CPT: "0000906345",
};

export type X535ApprovedMetric = {
  ticker: (typeof X535_METRIC_TICKERS)[number];
  concept: string;
  period_end: string;
  method: string;
  value: number;
  accession: string;
  filed: string;
  validation_status: "valid";
};

function approved(
  ticker: X535ApprovedMetric["ticker"],
  metric: string,
  period_end: string,
  method: string,
  value: number,
  accession: string,
  filed: string,
): X535ApprovedMetric {
  return { ticker, concept: `metric:${metric}`, period_end, method, value, accession, filed, validation_status: "valid" };
}

/** The 23 approved inserts, as listed in supabase/manual/x535_metric_reconciliation.sql. */
export const X535_APPROVED_METRICS: readonly X535ApprovedMetric[] = [
  approved("MRNA", "annual_revenue", "2025-12-31", "annual_duration", 1944000000, "0001682852-26-000033", "2026-02-20"),
  approved("MRNA", "annual_revenue_prior", "2024-12-31", "annual_duration", 3236000000, "0001682852-26-000033", "2026-02-20"),
  approved("MRNA", "revenue_growth", "2025-12-31", "latest_annual_over_prior_annual_same_concept", -0.3992583436341162, "0001682852-26-000033", "2026-02-20"),
  approved("MRNA", "quarterly_revenue", "2026-09-30", "reported_quarter", 1313000000, "0001682852-26-000197", "2026-11-06"),
  approved("MRNA", "quarterly_revenue_growth", "2026-09-30", "discrete_quarter_versus_year_ago_quarter", 0.29232283464566927, "0001682852-26-000197", "2026-11-06"),
  approved("MRNA", "net_income", "2025-12-31", "same_period_as_revenue", -2822000000, "0001682852-26-000033", "2026-02-20"),
  approved("MRNA", "net_margin", "2025-12-31", "net_income_over_revenue", -1.4516460905349795, "0001682852-26-000033", "2026-02-20"),
  approved("MRNA", "operating_income", "2025-12-31", "same_period_as_revenue", -3074000000, "0001682852-26-000033", "2026-02-20"),
  approved("MRNA", "operating_margin", "2025-12-31", "operating_income_over_revenue", -1.581275720164609, "0001682852-26-000033", "2026-02-20"),
  approved("DD", "annual_revenue", "2025-12-31", "annual_duration", 6849000000, "0001666700-26-000013", "2026-02-17"),
  approved("DD", "annual_revenue_prior", "2024-12-31", "annual_duration", 6719000000, "0001666700-26-000013", "2026-02-17"),
  approved("DD", "revenue_growth", "2025-12-31", "latest_annual_over_prior_annual_same_concept", 0.019348117279357046, "0001666700-26-000013", "2026-02-17"),
  approved("DD", "quarterly_revenue", "2026-09-30", "reported_quarter", 1868000000, "0001666700-26-000060", "2026-11-03"),
  approved("DD", "quarterly_revenue_growth", "2026-09-30", "discrete_quarter_versus_year_ago_quarter", 0.040668523676880224, "0001666700-26-000060", "2026-11-03"),
  approved("DD", "net_income", "2025-12-31", "same_period_as_revenue", -779000000, "0001666700-26-000013", "2026-02-17"),
  approved("DD", "net_margin", "2025-12-31", "net_income_over_revenue", -0.11373923200467222, "0001666700-26-000013", "2026-02-17"),
  approved("CPT", "annual_revenue", "2025-12-31", "annual_duration", 1573544000, "0001628280-26-007697", "2026-02-12"),
  approved("CPT", "annual_revenue_prior", "2024-12-31", "annual_duration", 1543842000, "0001628280-26-007697", "2026-02-12"),
  approved("CPT", "revenue_growth", "2025-12-31", "latest_annual_over_prior_annual_same_concept", 0.019239015391471406, "0001628280-26-007697", "2026-02-12"),
  approved("CPT", "quarterly_revenue", "2026-09-30", "reported_quarter", 381061000, "0001628280-26-071470", "2026-11-06"),
  approved("CPT", "quarterly_revenue_growth", "2026-09-30", "discrete_quarter_versus_year_ago_quarter", -0.03693678666383607, "0001628280-26-071470", "2026-11-06"),
  approved("CPT", "net_income", "2025-12-31", "same_period_as_revenue", 384462000, "0001628280-26-007697", "2026-02-12"),
  approved("CPT", "net_margin", "2025-12-31", "net_income_over_revenue", 0.2443287254757414, "0001628280-26-007697", "2026-02-12"),
];

/** A metric row as sent to upsert_sec_ticker_metrics. Unit and form come from the SEC mapper. */
export type X535MetricCandidate = X535ApprovedMetric & { unit: string | null; form: string | null };

export function x535CandidateRows(ticker: X535ApprovedMetric["ticker"], candidates: readonly X535MetricCandidate[]) {
  return candidates
    .filter((row) => row.ticker === ticker)
    .map((row) => ({
      ticker: row.ticker,
      concept: row.concept,
      period_end: row.period_end,
      method: row.method,
      value: row.value,
      unit: row.unit,
      form: row.form,
      accession: row.accession,
      filed: row.filed,
      validation_status: row.validation_status,
    }))
    .sort((left, right) => metricKey(left).localeCompare(metricKey(right)));
}

/** sha256 of the canonical JSON of one ticker's candidate rows. */
export function x535ManifestHash(ticker: X535ApprovedMetric["ticker"], candidates: readonly X535MetricCandidate[]) {
  return createHash("sha256").update(canonicalJson(x535CandidateRows(ticker, candidates))).digest("hex");
}

function sqlText(value: string | null) {
  return value == null ? "null" : `'${value.replace(/'/g, "''")}'`;
}

/** Owner-run SQL that records the approved keys and one disabled authorization per ticker. */
export function x535AuthorizationSql(candidates: readonly X535MetricCandidate[]) {
  const lines = [
    "-- X5.35 metric write authorization. Generated by scripts/insert-x535-metrics.ts from X535_APPROVED_METRICS.",
    "-- Run once in the SQL editor as postgres. Every authorization is inserted disabled.",
    "-- Plain inserts: a rerun fails on the primary keys instead of changing approved evidence.",
    "",
    "insert into public.sec_ticker_metric_authz (ticker, cik, filing_cutoff, period_min, period_max, manifest_hash, enabled) values",
  ];
  lines.push(
    X535_METRIC_TICKERS.map((ticker) => {
      const rows = candidates.filter((row) => row.ticker === ticker);
      const periods = rows.map((row) => row.period_end).sort();
      const filed = rows.map((row) => row.filed).sort();
      return `  ('${ticker}', '${X535_CIK[ticker]}', date '${filed.at(-1)}', date '${periods[0]}', date '${periods.at(-1)}', '${x535ManifestHash(ticker, candidates)}', false)`;
    }).join(",\n") + ";",
  );
  lines.push("");
  lines.push("insert into public.sec_ticker_metric_keys (ticker, concept, period_end, method, value, unit, form, accession, filed, validation_status) values");
  lines.push(
    X535_METRIC_TICKERS.flatMap((ticker) => x535CandidateRows(ticker, candidates))
      .map((row) => `  ('${row.ticker}', '${row.concept}', date '${row.period_end}', '${row.method}', ${row.value}, ${sqlText(row.unit)}, ${sqlText(row.form)}, '${row.accession}', date '${row.filed}', '${row.validation_status}')`)
      .join(",\n") + ";",
  );
  lines.push("");
  lines.push("select 'authz' as item, pg_catalog.count(*)::text as detail from public.sec_ticker_metric_authz");
  lines.push("union all select 'authz enabled', pg_catalog.count(*)::text from public.sec_ticker_metric_authz where enabled");
  lines.push("union all select 'keys ' || ticker, pg_catalog.count(*)::text from public.sec_ticker_metric_keys group by ticker");
  lines.push("order by 1;");
  return `${lines.join("\n")}\n`;
}

export const X535_ON_DEMAND_TICKERS = [
  "ACCH", "ACGP", "AETR", "ALCE", "AMBR", "AMLX", "APVO", "AQMS", "ASTI", "ATCX", "AVTX", "BBT", "BCDA", "BESS", "BIOF", "BNBX",
  "BNTC", "CATX", "CDR-PB", "CLDX", "CLRO", "CNET", "CRBP", "CRCW", "CRSP", "CXT", "DARE", "DCOY", "DLNG", "DTIL", "EHVVF", "FABC",
  "FGC", "FIEE", "FOSL", "GCTK", "GEG", "GERN", "GIGM", "GITS", "GMER", "GNLN", "GRPN", "HCMC", "HCWB", "HTCR", "INO", "INVE",
  "IONQ", "IPDN", "IXHL", "IZM", "JF", "JYNT", "KITT", "LBTYA", "LFCR", "LIVG", "LOOP", "MAGE", "MED", "MGTI", "MSN", "NERV",
  "NIHK", "NKTR", "NPKI", "NTGR", "NWL", "OAK-PB", "OMCC", "OTLK", "PALI", "PAVM", "PFSI", "PGEN", "PHUN", "POLA", "PRPH", "PRSU",
  "QCLS", "QIND", "QURT", "RIME", "SCNX", "SEGG", "SINT", "SKAS", "SNTG", "SSGC", "STRZ", "TCRT", "TLPH", "TOUR", "UTSI", "VISN",
  "VIVC", "VIVS", "VTVT", "VYST", "VYX", "WNHK", "WYTC", "XELB",
] as const;

export const X535_WRITE_FLAGS = ["--write", "--execute", "--authorize-production", "--invalidate", "--publish"] as const;

export function assertX535WritesClosed(argv: string[], action: string) {
  if (X535_WRITE_FLAGS.some((flag) => argv.includes(flag))) {
    throw new Error(`${action} is not authorized`);
  }
}

export function metricKey(row: { ticker: string; concept: string; period_end: string; method: string }) {
  return `${row.ticker}|${row.concept}|${String(row.period_end).slice(0, 10)}|${row.method}`;
}
