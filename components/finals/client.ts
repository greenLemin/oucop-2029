import type { LeaseOwner } from "@/lib/finals/custom-types";
import { courseApi, courseLink } from "@/lib/finals/links";

export type RetryableRequestError = Error & {
  status?: number;
  retryable?: boolean;
  retryAfterMs?: number;
  leaseOwner?: LeaseOwner;
};

export function requestError(
  message: string,
  status?: number,
  retryable = false,
  retryAfterMs?: number,
  leaseOwner?: LeaseOwner,
): RetryableRequestError {
  const error = new Error(message) as RetryableRequestError;
  error.status = status;
  error.retryable = retryable;
  error.retryAfterMs = retryAfterMs;
  error.leaseOwner = leaseOwner;
  return error;
}

export const DEFAULT_POST_TIMEOUT_MS = 20_000;

function errorName(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("name" in error)) return undefined;
  const name = (error as { name?: unknown }).name;
  return typeof name === "string" ? name : undefined;
}

export function isAbortError(error: unknown): boolean {
  return errorName(error) === "AbortError";
}

function hasTimeoutReason(error: unknown, depth: number): boolean {
  if (depth > 3 || !error || typeof error !== "object") return false;
  if (errorName(error) === "TimeoutError") return true;
  if (!("cause" in error)) return false;
  return hasTimeoutReason((error as { cause?: unknown }).cause, depth + 1);
}

export function isTimeoutError(error: unknown): boolean {
  return hasTimeoutReason(error, 0);
}

export function isTransientRequestError(error: unknown) {
  return error instanceof TypeError || isTimeoutError(error) || Boolean(error && typeof error === "object" &&
    "retryable" in error && (error as { retryable?: boolean }).retryable);
}

export async function getData<T>(course: string, values: Record<string, string>, signal?: AbortSignal): Promise<T> {
  const response = await fetch(courseApi(course) + "?" + new URLSearchParams(values), { cache: "no-store", signal });
  return readData(response);
}

export type PostDataOptions = {
  keepalive?: boolean;
};

export async function postData<T>(
  course: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
  options?: PostDataOptions,
): Promise<T> {
  const response = await fetch(courseApi(course), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: signal ?? (options?.keepalive ? undefined : AbortSignal.timeout(DEFAULT_POST_TIMEOUT_MS)),
    ...(options?.keepalive ? { keepalive: true } : {}),
  });
  return readData(response);
}

export type ReadDataMessages = {
  unreadable?: string;
  nonJsonError?: string;
  fallback?: string;
};

export async function readData<T>(response: Response, messages?: ReadDataMessages): Promise<T> {
  let value: unknown;
  try { value = await response.json(); }
  catch {
    const retryable = response.status >= 500 || [408, 429].includes(response.status) ||
      !response.headers.get("content-type")?.toLowerCase().includes("application/json");
    throw requestError(
      response.ok
        ? (messages?.unreadable ?? "The app returned an unreadable response. Try again.")
        : (messages?.nonJsonError ?? "Sign in or reload the page to continue."),
      response.status,
      retryable,
    );
  }
  if (!response.ok) {
    const detail = value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : "";
    throw requestError(
      detail || (messages?.fallback ?? "This request couldn’t be completed. Try again."),
      response.status,
      response.status >= 500 || [408, 429].includes(response.status),
    );
  }
  return value as T;
}

export function messageFrom(error: unknown) {
  if (isTimeoutError(error)) {
    return "The request timed out. Check your connection and try again.";
  }
  if (isAbortError(error)) {
    return "The request was cancelled.";
  }
  return error instanceof Error ? error.message : "This request couldn’t be completed. Try again.";
}

export function attemptLink(course: string, id: string, options?: { review?: boolean }) {
  return courseLink(course) + (options?.review ? "?view=review&attempt=" : "?attempt=") + encodeURIComponent(id);
}

export function dateLabel(time: number) {
  return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}
