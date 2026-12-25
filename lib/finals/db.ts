import { study } from "@/db";
import { env } from "cloudflare:workers";
import { getAccount } from "@/app/account";
import { meteredBucket } from "@/lib/subrequest-budget";

export const config = env as typeof env & {
  OU_LITELLM_API_KEY?: string;
  FINALS_GUEST_SIGNING_KEY?: string;
  FINALS_RATE_LIMIT_KEY?: string;
  FINALS_AI_ANON_PER_MINUTE?: string;
  FINALS_AI_ANON_IP_PER_MINUTE?: string;
  FINALS_AI_ANON_GLOBAL_PER_MINUTE?: string;
  FINALS_AI_USER_PER_MINUTE?: string;
  FINALS_AI_IP_PER_MINUTE?: string;
  FINALS_AI_GLOBAL_PER_MINUTE?: string;
  FINALS_AI_ANON_CONCURRENT?: string;
  FINALS_AI_ANON_IP_CONCURRENT?: string;
  FINALS_AI_ANON_GLOBAL_CONCURRENT?: string;
  FINALS_AI_USER_CONCURRENT?: string;
  FINALS_AI_IP_CONCURRENT?: string;
  FINALS_AI_GLOBAL_CONCURRENT?: string;
  FINALS_GUEST_CHAT_WRITES_USER_PER_MINUTE?: string;
  FINALS_GUEST_CHAT_WRITES_IP_PER_MINUTE?: string;
  FINALS_GUEST_CHAT_WRITES_GLOBAL_PER_MINUTE?: string;
  FINALS_GUEST_CHAT_MAX_GLOBAL_THREADS?: string;
  FINALS_GUEST_CHAT_MAX_GLOBAL_SKILLS?: string;
  FINALS_GUEST_CHAT_MAX_GLOBAL_BYTES?: string;
  FINALS_GUEST_CHAT_MAX_GLOBAL_CHUNKS?: string;
  FINALS_GUEST_CHAT_MAX_GLOBAL_CHUNK_CHARS?: string;
  FINALS_GUEST_CHAT_MAX_GLOBAL_MESSAGES?: string;
  FINALS_GUEST_CHAT_MAX_GLOBAL_MESSAGE_CHARS?: string;
  FINALS_TUTOR_CHAT_WRITES_USER_PER_MINUTE?: string;
  FINALS_TUTOR_CHAT_WRITES_IP_PER_MINUTE?: string;
  FINALS_TUTOR_CHAT_WRITES_GLOBAL_PER_MINUTE?: string;
  FINALS_TUTOR_CHAT_MAX_THREADS?: string;
  FINALS_TUTOR_CHAT_MAX_GLOBAL_THREADS?: string;
  FINALS_TUTOR_CHAT_MAX_SKILLS?: string;
  FINALS_TUTOR_CHAT_MAX_GLOBAL_SKILLS?: string;
  FINALS_TUTOR_CHAT_MAX_FILES?: string;
  FINALS_TUTOR_CHAT_MAX_GLOBAL_FILES?: string;
  FINALS_TUTOR_CHAT_MAX_FILE_BYTES?: string;
  FINALS_TUTOR_CHAT_MAX_OWNER_BYTES?: string;
  FINALS_TUTOR_CHAT_MAX_GLOBAL_BYTES?: string;
  FINALS_TUTOR_CHAT_MAX_EXTRACT_PAGES?: string;
  FINALS_TUTOR_CHAT_MAX_ATTACHMENT_CHUNKS?: string;
  FINALS_TUTOR_CHAT_MAX_CHUNKS?: string;
  FINALS_TUTOR_CHAT_MAX_CHUNK_CHARS?: string;
  FINALS_TUTOR_CHAT_MAX_GLOBAL_CHUNKS?: string;
  FINALS_TUTOR_CHAT_MAX_GLOBAL_CHUNK_CHARS?: string;
  FINALS_TUTOR_CHAT_MAX_MESSAGE_CHARS?: string;
  FINALS_TUTOR_CHAT_MAX_STUDY_CONTEXT_CHARS?: string;
  FINALS_TUTOR_CHAT_MAX_MESSAGES?: string;
  FINALS_TUTOR_CHAT_MAX_TRANSCRIPT_CHARS?: string;
  FINALS_TUTOR_CHAT_MAX_GLOBAL_MESSAGES?: string;
  FINALS_TUTOR_CHAT_MAX_GLOBAL_MESSAGE_CHARS?: string;
  FINALS_TUTOR_CHAT_MAX_ANSWER_CHARS?: string;
  FINALS_TUTOR_CHAT_MAX_REASONING_CHARS?: string;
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
  FINALS_STORAGE_GC_DRY_RUN?: string;
  FINALS_GUEST_REPORT_IP_PER_DAY?: string;
  FINALS_GUEST_REPORT_GLOBAL_PER_DAY?: string;
};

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
