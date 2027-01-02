import { NextResponse } from "next/server";
import { authorizeCanonicalRuntimeIdentityCheck } from "@/lib/canonical-runtime-identity-gate";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function genericResult(ok: boolean, status: number) {
  return NextResponse.json({ ok }, { status });
}

function unauthorized() {
  return genericResult(false, 404);
}

async function handleAuthorizedPost() {
  try {
    const { runCanonicalRuntimeIdentityCheck } = await import("@/lib/canonical-runtime-identity-check");
    const result = await runCanonicalRuntimeIdentityCheck();
    if (result.limited) return unauthorized();
    return genericResult(result.ok, result.ok ? 200 : 500);
  } catch {
    return genericResult(false, 500);
  }
}

export async function POST(request: Request) {
  if (!authorizeCanonicalRuntimeIdentityCheck(request, process.env).authorized) {
    return unauthorized();
  }
  return handleAuthorizedPost();
}

export async function GET() {
  return unauthorized();
}

export async function PUT() {
  return unauthorized();
}

export async function PATCH() {
  return unauthorized();
}

export async function DELETE() {
  return unauthorized();
}

export async function HEAD() {
  return unauthorized();
}

export async function OPTIONS() {
  return unauthorized();
}
