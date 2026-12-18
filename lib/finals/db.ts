import { study } from "@/db";
import { env } from "cloudflare:workers";
import { getAccount } from "@/app/account";

export const config = env as typeof env & {
  OU_LITELLM_API_KEY?: string;
  STUDY_AI_API_KEY?: string;
  FINALS_GUEST_SIGNING_KEY?: string;
  FINALS_RATE_LIMIT_KEY?: string;
  FINALS_AI_ANON_PER_MINUTE?: string;
  FINALS_AI_ANON_UNSEEDED_PER_MINUTE?: string;
  FINALS_AI_USER_PER_MINUTE?: string;
  FINALS_AI_IP_PER_MINUTE?: string;
  FINALS_AI_GLOBAL_PER_MINUTE?: string;
  FINALS_AI_ANON_CONCURRENT?: string;
  FINALS_AI_ANON_UNSEEDED_CONCURRENT?: string;
  FINALS_AI_USER_CONCURRENT?: string;
  FINALS_AI_IP_CONCURRENT?: string;
  FINALS_AI_GLOBAL_CONCURRENT?: string;
  FINALS_GUEST_THREAD_USER_PER_MINUTE?: string;
  FINALS_GUEST_THREAD_IP_PER_MINUTE?: string;
  FINALS_GUEST_THREAD_GLOBAL_PER_MINUTE?: string;
  FINALS_GUEST_MAX_THREADS_PER_OWNER?: string;
  FINALS_GUEST_MAX_THREADS_GLOBAL?: string;
  FINALS_EMBEDDING_ENDPOINT?: string;
  FINALS_EMBEDDING_MODEL?: string;
  FINALS_EMBEDDING_DIMENSIONS?: string;
  GUIDED_LEARNING_TEXT_MODEL?: string;
  GUIDED_LEARNING_TEXT_PROFILE?: string;
  GUIDED_LEARNING_TEXT_ALTERNATE?: string;
  GUIDED_LEARNING_TEXT_ALTERNATE_PROFILE?: string;
  FINALS_AI_ALTERNATE_ENABLED?: string;
  FINALS_LIVE_AI?: string;
  FINALS_PRIVATE_CHAT?: string;
  FINALS_CHAT_MODEL_ALIASES?: string;
  FINALS_CHAT_EMBEDDING_MODEL?: string;
  FINALS_CHAT_EMBEDDING_FALLBACK?: string;
  FINALS_MAINTENANCE?: string;
  FINALS_QUESTION_REPORT_AUTO?: string;
};

export function db() { return study; }
export function bucket() { return env.COURSE_PDFS; }

const SIMPLE_FORM_CONTENT_TYPES = [
  "application/x-www-form-urlencoded",
  "multipart/form-data",
  "text/plain",
];

function isBrowserOrFormPost(request: Request) {
  if (
    request.headers.get("Referer") !== null ||
    request.headers.get("Sec-Fetch-Mode") !== null ||
    request.headers.get("Sec-Fetch-Dest") !== null ||
    request.headers.get("Sec-CH-UA") !== null
  ) {
    return true;
  }
  const userAgent = request.headers.get("User-Agent") ?? "";
  if (/\b(Mozilla|Chrome|Safari|Firefox|Edg)\b/i.test(userAgent)) return true;
  const contentType = (request.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
  return SIMPLE_FORM_CONTENT_TYPES.includes(contentType);
}

export function requireSameOrigin(
  request: Request,
  options: { rejectMissingBrowserOrigin?: boolean } = {},
) {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD") return;
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (origin !== null && origin.trim() !== url.origin)
    throw new FinalsError("Open this action from P2 Finals Launcher.", 403);
  if (fetchSite !== null && fetchSite.trim().toLowerCase() !== "same-origin")
    throw new FinalsError("Open this action from P2 Finals Launcher.", 403);
  if (options.rejectMissingBrowserOrigin && origin === null && fetchSite === null && isBrowserOrFormPost(request))
    throw new FinalsError("Open this action from P2 Finals Launcher.", 403);
}

export async function requireApiUser(request?: Request) {
  if (request) requireSameOrigin(request);
  const user = await getAccount();
  if (!user) throw new FinalsError("Sign in to continue.", 401);
  return user;
}

export function isOwner(user: { admin?: boolean }) { return user.admin === true; }

export async function ownerAskEnabled(userId: string | undefined, admin?: boolean) {
  if (typeof admin === "boolean") return Boolean(userId && admin);
  const user = await getAccount();
  return Boolean(user && user.userId === userId && user.admin);
}

export async function requireOwner(request?: Request) {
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
