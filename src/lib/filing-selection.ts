import { normalizeCik } from "./security-identity";

export type SubmissionFiling = {
  accession: string;
  form: string;
  filed: string;
  reportDate: string | null;
  primaryDocument: string | null;
  inlineXbrl: boolean;
};

export type SelectedFilings = {
  annual: SubmissionFiling | null;
  quarterly: SubmissionFiling | null;
  proxy: SubmissionFiling | null;
  amendments: SubmissionFiling[];
};

type SubmissionsPayload = {
  cik?: string;
  filings?: {
    recent?: {
      accessionNumber?: string[];
      form?: string[];
      filingDate?: string[];
      reportDate?: string[];
      primaryDocument?: string[];
      isInlineXBRL?: Array<number | boolean>;
    };
  };
};

const ANNUAL = new Set(["10-K", "10-K/A", "20-F", "20-F/A", "40-F", "40-F/A"]);
const QUARTERLY = new Set(["10-Q", "10-Q/A"]);

export function listSubmissionFilings(submissions: SubmissionsPayload): SubmissionFiling[] {
  const recent = submissions.filings?.recent;
  if (!recent?.form || !recent.accessionNumber || !recent.filingDate) return [];
  const rows: SubmissionFiling[] = [];
  for (let index = 0; index < recent.form.length; index += 1) {
    rows.push({
      accession: recent.accessionNumber[index] ?? "",
      form: recent.form[index] ?? "",
      filed: recent.filingDate[index] ?? "",
      reportDate: recent.reportDate?.[index] ? recent.reportDate[index] : null,
      primaryDocument: recent.primaryDocument?.[index] ?? null,
      inlineXbrl: recent.isInlineXBRL?.[index] === 1 || recent.isInlineXBRL?.[index] === true,
    });
  }
  return rows;
}

/**
 * Selects the latest relevant annual and quarterly filings.
 * DEF 14A is recognized and retained as proxy identity. It is not promoted to the annual source.
 */
function latestFiled(rows: SubmissionFiling[]) {
  return [...rows].sort((left, right) => right.filed.localeCompare(left.filed) || right.accession.localeCompare(left.accession))[0] ?? null;
}

export function selectDiagnosticFilings(submissions: SubmissionsPayload): SelectedFilings {
  const rows = listSubmissionFilings(submissions);
  const annual = latestFiled(rows.filter((row) => ANNUAL.has(row.form)));
  const quarterly = latestFiled(rows.filter((row) => QUARTERLY.has(row.form)));
  const proxy = latestFiled(rows.filter((row) => row.form === "DEF 14A"));
  const amendments = rows.filter((row) => row.form.endsWith("/A") && (ANNUAL.has(row.form) || QUARTERLY.has(row.form)));
  return { annual, quarterly, proxy, amendments };
}

export function filingDocumentUrl(cik: string | number, accession: string, document: string) {
  const normalized = normalizeCik(cik);
  if (!normalized) throw new Error("Filing URL requires a normalized CIK.");
  const compact = accession.replace(/-/g, "");
  return `https://www.sec.gov/Archives/edgar/data/${Number(normalized)}/${compact}/${document}`;
}

export function isFilingIndexDocument(body: string, documentName: string | null) {
  if (documentName && /index\.html?$/i.test(documentName)) return true;
  return /<filing-index|<DOCUMENT>\s*<TYPE>|<SEC-HEADER>/i.test(body) && !/<ix:nonfraction|<ix:nonFraction/i.test(body);
}
