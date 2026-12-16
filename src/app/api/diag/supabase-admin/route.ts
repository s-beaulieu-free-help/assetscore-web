import { NextResponse } from "next/server";
import { runSupabaseAdminDiag, SUPABASE_DIAG_HEADER } from "@/lib/supabase-diag";

export const dynamic = "force-dynamic";

/**
 * Temporary read-only Production diagnostic for Supabase admin-client access.
 * Protected by ASSETSCORE_DIAG_TOKEN via x-assetscore-diag-token.
 * Does not enable the validated data source.
 */
export async function GET(request: Request) {
  const token = request.headers.get(SUPABASE_DIAG_HEADER);
  const result = await runSupabaseAdminDiag(token);
  return NextResponse.json(result.body, { status: result.status });
}
