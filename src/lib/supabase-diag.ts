import { timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabaseAdmin } from "@/lib/supabase/admin";

export const SUPABASE_DIAG_HEADER = "x-assetscore-diag-token";
export const SUPABASE_DIAG_SYMBOL = "AAPL";
export const SUPABASE_DIAG_TABLE = "latest_prices";

export type SupabaseDiagBody = {
  status: "ok" | "error";
  admin_client_initialized: boolean;
  database_read: boolean;
  table: typeof SUPABASE_DIAG_TABLE;
  symbol: typeof SUPABASE_DIAG_SYMBOL;
  code?: "unauthorized" | "admin-unavailable" | "not-found" | "query-failed";
};

export type SupabaseDiagResult = {
  status: number;
  body: SupabaseDiagBody;
};

function expectedToken(raw: string | undefined = process.env.ASSETSCORE_DIAG_TOKEN): string | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  return value.length > 0 ? value : undefined;
}

/** Constant-time compare; rejects missing/mismatched tokens without leaking length details in the response. */
export function diagTokenAuthorized(
  provided: string | null | undefined,
  expected: string | undefined = expectedToken(),
): boolean {
  if (!provided || !expected) return false;
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

type DiagStore = {
  readAaplLatest(): Promise<"ok" | "not-found" | "query-failed">;
};

function createDiagStore(client: SupabaseClient): DiagStore {
  return {
    async readAaplLatest() {
      const { data, error } = await client
        .from(SUPABASE_DIAG_TABLE)
        .select("ticker")
        .eq("ticker", SUPABASE_DIAG_SYMBOL)
        .maybeSingle();
      if (error) return "query-failed";
      if (!data || data.ticker !== SUPABASE_DIAG_SYMBOL) return "not-found";
      return "ok";
    },
  };
}

/**
 * Temporary Production diagnostic: authorize via header token, then perform one
 * read-only latest_prices lookup for AAPL through createSupabaseAdmin().
 * Never returns secrets, prices, or database error details.
 */
export async function runSupabaseAdminDiag(
  providedToken: string | null | undefined,
  options?: {
    expectedToken?: string | undefined;
    createAdmin?: () => SupabaseClient | null;
  },
): Promise<SupabaseDiagResult> {
  const base = {
    table: SUPABASE_DIAG_TABLE,
    symbol: SUPABASE_DIAG_SYMBOL,
  } as const;

  if (!diagTokenAuthorized(providedToken, options?.expectedToken ?? expectedToken())) {
    return {
      status: 401,
      body: {
        status: "error",
        admin_client_initialized: false,
        database_read: false,
        ...base,
        code: "unauthorized",
      },
    };
  }

  const createAdmin = options?.createAdmin ?? createSupabaseAdmin;
  const admin = createAdmin();
  if (!admin) {
    return {
      status: 503,
      body: {
        status: "error",
        admin_client_initialized: false,
        database_read: false,
        ...base,
        code: "admin-unavailable",
      },
    };
  }

  let outcome: "ok" | "not-found" | "query-failed";
  try {
    outcome = await createDiagStore(admin).readAaplLatest();
  } catch {
    outcome = "query-failed";
  }

  if (outcome === "ok") {
    return {
      status: 200,
      body: {
        status: "ok",
        admin_client_initialized: true,
        database_read: true,
        ...base,
      },
    };
  }

  return {
    status: outcome === "not-found" ? 404 : 503,
    body: {
      status: "error",
      admin_client_initialized: true,
      database_read: false,
      ...base,
      code: outcome,
    },
  };
}
