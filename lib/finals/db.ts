import { study } from "@/db";
import { env } from "cloudflare:workers";
import { getAccountStatus, type Account } from "@/app/account";
import { meteredBucket } from "@/lib/subrequest-budget";
import { getErrorName, logError, logWarn } from "@/lib/observability/logger";
import { getRequestId, REQUEST_ID_HEADER } from "@/lib/worker-context";
import { FinalsError, isFinalsError } from "./errors";

export { FinalsError, isFinalsError };

export const AUTH_OUTAGE_RETRY_AFTER_SECONDS = "5";
export const AUTH_OUTAGE_ERROR_MESSAGE =
  "Sign-in verification is temporarily unavailable. Your work is safe—please try again in a moment.";

export function authOutageError() {
  return new FinalsError(AUTH_OUTAGE_ERROR_MESSAGE, 503, {
    "Retry-After": AUTH_OUTAGE_RETRY_AFTER_SECONDS,
  });
}

export async function getApiAccount(): Promise<Account | null> {
  const { user, authUnavailable } = await getAccountStatus();
  if (authUnavailable) throw authOutageError();
  return user;
}

export const config = env;

export function db() { return study; }
export function bucket() {
  const value = env.COURSE_PDFS;
  return value ? meteredBucket(value) : value;
}

export function assertSameOrigin(request: Request) {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD") return;
  const origin = request.headers.get("Origin");
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  const expectedOrigin = new URL(request.url).origin;
  if (
    (origin !== null && origin !== expectedOrigin) ||
    (fetchSite !== null && fetchSite !== "same-origin") ||
    (origin === null && fetchSite === null)
  ) {
    throw new FinalsError("Open this action from P2 Finals Launcher.", 403);
  }
}

export async function requireApiUser(request: Request) {
  assertSameOrigin(request);
  const user = await getApiAccount();
  if (!user) throw new FinalsError("Sign in to continue.", 401);
  return user;
}

export function isOwner(user: { admin?: boolean }) { return user.admin === true; }

export async function requireOwner(request: Request) {
  const user = await requireApiUser(request);
  if (!isOwner(user))
    throw new FinalsError("This action is only available to the owner.", 403);
  return user;
}

export function json<T>(value: T, status = 200) {
  const headers: Record<string, string> = { "Cache-Control": "private, no-store" };
  const requestId = getRequestId();
  if (requestId) {
    headers[REQUEST_ID_HEADER] = requestId;
  }
  return Response.json(value, { status, headers });
}

export function errorResponse(error: unknown) {
  if (isFinalsError(error)) {
    const log = error.status >= 500 ? logError : logWarn;
    log("finals_request_error", {
      status: error.status,
      errorName: getErrorName(error),
      errorKind: "finals_error",
    });
    const response = json({ error: error.message }, error.status);
    for (const [name, value] of Object.entries(error.headers ?? {})) response.headers.set(name, value);
    return response;
  }
  logError("finals_request_error", {
    status: 503,
    errorName: getErrorName(error),
    errorKind: "unexpected_error",
  });
  return json({ error: "This request couldn’t be completed. Please try again." }, 503);
}
