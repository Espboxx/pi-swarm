/**
 * URL normalization helpers for internal Swarm Hub RPCs.
 * Ensures query strings (e.g. `?conversationId=...` from the browser board URL)
 * never break `/internal/*` endpoint resolution.
 */

export function normalizeHubOrigin(url: string): string {
  const trimmed = String(url || "").trim();
  if (!trimmed) return "";
  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed.split(/[?#]/)[0].replace(/\/+$/, "");
  }
}

export function resolveHubEndpoint(rawHubUrl: string, endpoint: string): string {
  const trimmed = String(rawHubUrl || "").trim();
  const cleanPath = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
  if (!trimmed) return "";
  try {
    return new URL(cleanPath, trimmed).toString();
  } catch {
    const base = trimmed.split(/[?#]/)[0].replace(/\/+$/, "");
    return `${base}${cleanPath}`;
  }
}
