import { isTransientRequestError, type RetryableRequestError } from "./client";

export const POLL_BACKOFF_MS = [3000, 5000, 8000, 12000, 15000] as const;
export const MAX_POLL_ATTEMPTS = 8;
export const MAX_POLL_DURATION_MS = 60_000;

const PENDING_STATUSES = new Set(["pending", "reviewing"]);
const NON_RETRYABLE_STATUSES = new Set([401, 403, 404]);

export function isPendingReportStatus(status: string | undefined): boolean {
  return typeof status === "string" && PENDING_STATUSES.has(status);
}

export function nextPollDelayMs(
  attempt: number,
  elapsedMs: number,
): number | null {
  if (
    attempt < 0 ||
    attempt >= MAX_POLL_ATTEMPTS ||
    elapsedMs >= MAX_POLL_DURATION_MS
  ) {
    return null;
  }
  const delay = POLL_BACKOFF_MS[Math.min(attempt, POLL_BACKOFF_MS.length - 1)];
  if (elapsedMs + delay > MAX_POLL_DURATION_MS) {
    return null;
  }
  return delay;
}

export function isAbortError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "name" in error &&
    (error as { name?: string }).name === "AbortError",
  );
}

export function shouldStopPollingOnError(error: unknown): boolean {
  if (isAbortError(error)) return true;
  const status =
    error && typeof error === "object" && "status" in error
      ? (error as RetryableRequestError).status
      : undefined;
  if (typeof status === "number" && NON_RETRYABLE_STATUSES.has(status)) {
    return true;
  }
  return !isTransientRequestError(error);
}
