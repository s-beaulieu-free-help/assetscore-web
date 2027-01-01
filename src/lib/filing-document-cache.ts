import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { normalizeCik } from "./security-identity";
import type { SecRequestPolicy } from "./sec-request-policy";
import { filingDocumentUrl, isFilingIndexDocument } from "./filing-selection";

export type FilingRetrievalError = {
  cik: string;
  accession: string;
  document: string;
  error: string;
};

export class FilingDocumentCache {
  private readonly memory = new Map<string, string>();
  private readonly inflight = new Map<string, Promise<string>>();
  private downloads = 0;
  private cacheHits = 0;
  readonly errors: FilingRetrievalError[] = [];

  constructor(
    private readonly root: string,
    private readonly policy: SecRequestPolicy,
  ) {}

  get downloadCount() {
    return this.downloads;
  }

  get cacheHitCount() {
    return this.cacheHits;
  }

  private key(cik: string, accession: string, document: string) {
    return `${cik}|${accession}|${document}`;
  }

  private filePath(cik: string, accession: string, document: string) {
    return path.join(this.root, cik, accession.replace(/-/g, ""), document.replace(/[\\/]/g, "_"));
  }

  async get(cikInput: string, accession: string, document: string): Promise<string> {
    const cik = normalizeCik(cikInput);
    if (!cik) throw new Error("Filing cache requires a normalized CIK.");
    const key = this.key(cik, accession, document);
    const cached = this.memory.get(key);
    if (cached) {
      this.cacheHits += 1;
      return cached;
    }
    const pending = this.inflight.get(key);
    if (pending) {
      this.cacheHits += 1;
      return pending;
    }
    const request = this.load(cik, accession, document, key).finally(() => {
      this.inflight.delete(key);
    });
    this.inflight.set(key, request);
    return request;
  }

  private async load(cik: string, accession: string, document: string, key: string) {
    const file = this.filePath(cik, accession, document);
    try {
      const stored = await readFile(file, "utf8");
      this.memory.set(key, stored);
      this.cacheHits += 1;
      return stored;
    } catch {
      // A missing cache entry is retrieved below.
    }
    const url = filingDocumentUrl(cik, accession, document);
    try {
      this.downloads += 1;
      const body = await this.policy.text(url);
      if (isFilingIndexDocument(body, document)) {
        throw new Error("filing index response is not a financial-statement document");
      }
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, body);
      this.memory.set(key, body);
      return body;
    } catch (error) {
      const message = error instanceof Error ? error.message : "filing retrieval failed";
      this.errors.push({ cik, accession, document, error: message });
      throw error;
    }
  }
}
