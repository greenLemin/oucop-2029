export const AUTH_OUTAGE_HEADER = "x-oucop-auth-outage";
export const AUTH_OUTAGE_ERROR_MESSAGE =
  "Account verification is temporarily unavailable. Please try again.";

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
