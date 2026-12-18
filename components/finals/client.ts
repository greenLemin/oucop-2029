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

export function isTransientRequestError(error: unknown) {
  return error instanceof TypeError || Boolean(error && typeof error === "object" &&
    "retryable" in error && (error as { retryable?: boolean }).retryable);
}

export async function getData<T>(course: string, values: Record<string, string>, signal?: AbortSignal): Promise<T> {
  const response = await fetch(courseApi(course) + "?" + new URLSearchParams(values), { cache: "no-store", signal });
  return readData(response);
}

export async function postData<T>(course: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const response = await fetch(courseApi(course), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  });
  return readData(response);
}

export async function readData<T>(response: Response): Promise<T> {
  let value: unknown;
  try { value = await response.json(); }
  catch {
    const retryable = response.status >= 500 || [408, 429].includes(response.status) ||
      !response.headers.get("content-type")?.toLowerCase().includes("application/json");
    throw requestError(response.ok ? "The Site returned an unreadable response. Try again." : "Sign in or reload the Site to continue.",
      response.status, retryable);
  }
  if (!response.ok) {
    const detail = value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : "";
    throw requestError(detail || "This request couldn’t be completed. Try again.",
      response.status, response.status >= 500 || [408, 429].includes(response.status));
  }
  return value as T;
}

export function messageFrom(error: unknown) {
  return error instanceof Error ? error.message : "This request couldn’t be completed. Try again.";
}

export function attemptLink(course: string, id: string) {
  return courseLink(course) + "?attempt=" + encodeURIComponent(id);
}

export function dateLabel(time: number) {
  return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

export function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, Math.max(0, Math.min(ms, 2_147_000_000)));
    signal?.addEventListener("abort", finish, { once: true });
  });
}
