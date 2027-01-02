export const CANONICAL_RUNTIME_IDENTITY_CHECK_PATH = "/api/internal/canonical-identity-check";

export type CanonicalRuntimeIdentityGateResult = {
  authorized: boolean;
};

function hostnameFromHostHeader(value: string | null) {
  const host = (value ?? "").trim().toLowerCase();
  if (!host) return "";
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end >= 0 ? host.slice(0, end + 1) : host;
  }
  return host.split(":")[0] ?? "";
}

export function authorizeCanonicalRuntimeIdentityCheck(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): CanonicalRuntimeIdentityGateResult {
  if (request.method !== "POST") return { authorized: false };
  if (env.VERCEL_ENV !== "production") return { authorized: false };

  const expectedHost = (env.VERCEL_URL ?? "").trim().toLowerCase();
  if (!expectedHost) return { authorized: false };

  let requestHostname = "";
  try {
    requestHostname = new URL(request.url).hostname.trim().toLowerCase();
  } catch {
    return { authorized: false };
  }

  const headerHostname = hostnameFromHostHeader(request.headers.get("host"));
  if (requestHostname !== expectedHost || headerHostname !== expectedHost) {
    return { authorized: false };
  }
  if (requestHostname === "assetscore.net" || headerHostname === "assetscore.net") {
    return { authorized: false };
  }
  if ((env.ASSETSCORE_MARKET_DATA_ADAPTER ?? "").trim()) {
    return { authorized: false };
  }
  if ((env.ASSETSCORE_EVIDENCE_ADAPTER ?? "").trim() !== "database") {
    return { authorized: false };
  }
  return { authorized: true };
}
