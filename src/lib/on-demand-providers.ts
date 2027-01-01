import { accountedMarketstackPage } from "./marketstack-accounted";
import { normalizeBars, planAdjustments, type RawBar, type SplitEvent } from "./corporate-actions";
import type { IsolatedMarketStore, PriceBar } from "./isolated-market-store";
import type { CompanyIdentity, SecProvider } from "./on-demand-sec";
import type { PriceProvider } from "./on-demand-prices";
import { getRuntimeMarketstackLedger, type MarketstackBudgetLedger } from "./marketstack-budget";
import { CompanyfactsPayloadCache } from "./companyfacts-snapshot";
import { createSecRequestPolicy } from "./sec-request-policy";
import { normalizeCik } from "./security-identity";

const SEC_USER_AGENT = "AssetScore research contact@assetscore.net";

function takeNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

let tickerMap: Map<string, { cik: string; name: string }> | null = null;

const productionSecPolicy = createSecRequestPolicy({
  userAgent: SEC_USER_AGENT,
  timeoutMs: 20_000,
});

export function getProductionSecPolicy() {
  return productionSecPolicy;
}

async function secJson<T>(url: string): Promise<T> {
  return productionSecPolicy.json<T>(url);
}

async function companyMap() {
  if (tickerMap) return tickerMap;
  const data = await secJson<Record<string, { cik_str: number; ticker: string; title?: string }>>(
    "https://www.sec.gov/files/company_tickers.json",
  );
  tickerMap = new Map();
  for (const row of Object.values(data)) {
    const cik = normalizeCik(row.cik_str);
    if (!cik) continue;
    tickerMap.set(row.ticker.toUpperCase(), {
      cik,
      name: row.title ?? row.ticker,
    });
  }
  return tickerMap;
}

export function createProductionSecProvider(deps: {
  json?: <T>(url: string) => Promise<T>;
  cache?: CompanyfactsPayloadCache;
} = {}): SecProvider {
  const companyfacts = deps.cache ?? new CompanyfactsPayloadCache();
  const request = deps.json ?? secJson;
  return {
    async resolveIdentity(ticker: string): Promise<CompanyIdentity | null> {
      const mapped = (await companyMap()).get(ticker.toUpperCase());
      if (!mapped) return null;
      return {
        ticker,
        cik: mapped.cik,
        name: mapped.name,
        sector: null,
        industry: null,
        eligibleUs: true,
      };
    },
    async fetchCompanyFacts(cik: string) {
      const loaded = await companyfacts.load(cik, (normalized) =>
        request(`https://data.sec.gov/api/xbrl/companyfacts/CIK${normalized}.json`),
      );
      return loaded.payload;
    },
    async fetchLatestFiling(cik: string) {
      const loaded = await companyfacts.load(cik, (normalized) =>
        request(`https://data.sec.gov/api/xbrl/companyfacts/CIK${normalized}.json`),
      );
      const facts = loaded.payload as {
        facts?: Record<string, Record<string, { units?: Record<string, Array<{ filed?: string; accn?: string }>> }>>;
      };
      let latest: { accession: string; filed: string } | null = null;
      for (const taxonomy of Object.values(facts.facts ?? {})) {
        for (const concept of Object.values(taxonomy ?? {})) {
          for (const units of Object.values(concept.units ?? {})) {
            for (const row of units) {
              const filed = typeof row.filed === "string" ? row.filed.slice(0, 10) : "";
              if (!filed) continue;
              if (!latest || filed > latest.filed) {
                latest = { accession: row.accn ?? "", filed };
              }
            }
          }
        }
      }
      return latest;
    },
  };
}

export function createProductionPriceProvider(
  ledger: MarketstackBudgetLedger = getRuntimeMarketstackLedger(),
): PriceProvider & { accountsRequests: true } {
  return {
    accountsRequests: true,
    async fetchLatest(ticker: string) {
      const page = await accountedMarketstackPage<Record<string, unknown>>(
        "on_demand",
        "/v2/eod/latest",
        { symbols: ticker },
        ledger,
      );
      const row = page.data[0];
      const close = takeNumber(row?.close);
      const date = typeof row?.date === "string" ? row.date.slice(0, 10) : "";
      if (!row || close == null || close <= 0 || !date) throw new Error("Marketstack latest price is unavailable.");
      return {
        trading_date: date,
        close,
        exchange: typeof row.exchange_code === "string" ? row.exchange_code : null,
      };
    },
    async fetchHistory(ticker: string, fromDate: string) {
      const bars: RawBar[] = [];
      let offset = 0;
      let total = 0;
      do {
        const page = await accountedMarketstackPage<Record<string, unknown>>(
          "on_demand",
          "/v2/eod",
          { symbols: ticker, date_from: fromDate, sort: "ASC", limit: 1000, offset },
          ledger,
        );
        total = page.pagination.total;
        if (!page.data.length) break;
        for (const row of page.data) {
          const close = takeNumber(row.close);
          const date = typeof row.date === "string" ? row.date.slice(0, 10) : "";
          if (!date || close == null || close <= 0) continue;
          bars.push({
            date,
            open: takeNumber(row.open),
            high: takeNumber(row.high),
            low: takeNumber(row.low),
            close,
            volume: takeNumber(row.volume),
          });
        }
        offset += page.pagination.count;
        if (!page.pagination.count) break;
      } while (offset < total && offset < 5000);

      const events: SplitEvent[] = [];
      const splits = await accountedMarketstackPage<Record<string, unknown>>(
        "on_demand",
        "/v2/splits",
        { symbols: ticker, date_from: fromDate, sort: "ASC", limit: 1000, offset: 0 },
        ledger,
      );
      for (const row of splits.data) {
        const factor = takeNumber(row.split_factor);
        const date = typeof row.date === "string" ? row.date.slice(0, 10) : "";
        if (factor == null || !date) continue;
        events.push({ symbol: ticker, date, factor });
      }
      const decisions = planAdjustments(bars, events);
      return normalizeBars(bars, decisions).map(
        (bar): PriceBar => ({
          ticker,
          trading_date: bar.date,
          high: bar.high,
          low: bar.low,
          close: bar.close,
        }),
      );
    },
  };
}

export async function seedStoreFromSnapshot(
  store: IsolatedMarketStore,
  ticker: string,
  latest: { trading_date: string; close: number; exchange: string | null } | null,
  bars: Array<{ trading_date: string; high: number | null; low: number | null; close: number }>,
) {
  if (latest) {
    store.upsertLatest({
      ticker,
      trading_date: latest.trading_date,
      close: latest.close,
      currency: "USD",
      exchange: latest.exchange,
      validation_status: "valid",
    });
  }
  if (bars.length) {
    store.upsertBars(
      ticker,
      bars.map((bar) => ({ ticker, ...bar })),
    );
  }
}
