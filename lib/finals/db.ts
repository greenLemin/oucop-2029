import { study } from "@/db";
import { env } from "cloudflare:workers";
import { getAccount } from "@/app/account";
import { meteredBucket } from "@/lib/subrequest-budget";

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
  const user = await getAccount();
  if (!user) throw new FinalsError("Sign in to continue.", 401);
  return user;
}

export function isOwner(user: { admin?: boolean }) { return user.admin === true; }

export async function ownerAskEnabled(userId: string | undefined) {
  const user = await getAccount();
  return Boolean(user && user.userId === userId && user.admin);
}

export async function requireOwner(request: Request) {
  const user = await requireApiUser(request);
  if (!isOwner(user))
    throw new FinalsError("This action is only available to the Site owner.", 403);
  return user;
}

export class FinalsError extends Error {
  readonly isFinalsError = true;
  constructor(message: string, readonly status = 400, readonly headers?: Record<string, string>) {
    super(message);
  }
}

export function isFinalsError(error: unknown): error is FinalsError {
  return Boolean(error && typeof error === "object" && "isFinalsError" in error &&
    (error as { isFinalsError?: boolean }).isFinalsError && "status" in error);
}

export function json<T>(value: T, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "private, no-store" } });
}

export function errorResponse(error: unknown) {
  if (isFinalsError(error)) {
    const response = json({ error: error.message }, error.status);
    for (const [name, value] of Object.entries(error.headers ?? {})) response.headers.set(name, value);
    return response;
  }
  console.error("finals_request_error", { name: error instanceof Error ? error.name : "Unknown" });
  return json({ error: "This request couldn’t be completed. Please try again." }, 503);
}
