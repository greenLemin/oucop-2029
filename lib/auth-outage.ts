export const AUTH_OUTAGE_HEADER = "x-oucop-auth-outage";
export const AUTH_OUTAGE_RETRY_AFTER_SECONDS = "5";
export const AUTH_OUTAGE_ERROR_MESSAGE =
  "Account verification is temporarily unavailable. Please try again.";

const UPSTREAM_HTTP_5XX_CODE_RE = /^upstream_http_(5\d{2})$/;

export function resolveAuthErrorStatus(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const candidate = error as { status?: unknown; code?: unknown };
  if (typeof candidate.code === "string") {
    const match = UPSTREAM_HTTP_5XX_CODE_RE.exec(candidate.code);
    if (match) {
      return Number(match[1]);
    }
  }
  return typeof candidate.status === "number" && Number.isFinite(candidate.status)
    ? candidate.status
    : null;
}

export function isAuthOutageError(error: unknown): boolean {
  if (!error || typeof error !== "object") return true;
  const candidate = error as { status?: unknown; name?: unknown };
  if (candidate.name === "AuthRetryableFetchError") return true;
  if (typeof candidate.status !== "number" || !Number.isFinite(candidate.status)) {
    return true;
  }
  return (
    candidate.status === 0 ||
    candidate.status === 408 ||
    candidate.status === 429 ||
    candidate.status >= 500
  );
}

export function readAuthCookie(
  cookieHeader: string | null | undefined,
  name: string,
): string | undefined {
  if (!cookieHeader || !name) return undefined;
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = cookieHeader.match(
    new RegExp(`(?:^|;\\s*)${escapedName}=([^;]+)`),
  );
  return match?.[1].trim() || undefined;
}
