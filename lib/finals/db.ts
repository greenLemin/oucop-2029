import { env } from "cloudflare:workers";
import { getChatGPTUser } from "@/app/chatgpt-auth";

export const config = env as typeof env & {
  STUDY_AI_API_KEY?: string;
  FINALS_GUEST_SIGNING_KEY?: string;
  FINALS_RATE_LIMIT_KEY?: string;
  FINALS_AI_ANON_PER_MINUTE?: string;
  FINALS_AI_USER_PER_MINUTE?: string;
  FINALS_AI_IP_PER_MINUTE?: string;
  FINALS_AI_GLOBAL_PER_MINUTE?: string;
  FINALS_AI_ANON_CONCURRENT?: string;
  FINALS_AI_USER_CONCURRENT?: string;
  FINALS_AI_IP_CONCURRENT?: string;
  FINALS_AI_GLOBAL_CONCURRENT?: string;
  FINALS_EMBEDDING_ENDPOINT?: string;
  FINALS_EMBEDDING_MODEL?: string;
  FINALS_EMBEDDING_DIMENSIONS?: string;
  GUIDED_LEARNING_OWNER_ID?: string;
  GUIDED_LEARNING_OWNER_EMAIL?: string;
  GUIDED_LEARNING_TEXT_MODEL?: string;
  GUIDED_LEARNING_TEXT_PROFILE?: string;
  GUIDED_LEARNING_TEXT_ALTERNATE?: string;
  GUIDED_LEARNING_TEXT_ALTERNATE_PROFILE?: string;
  FINALS_AI_ALTERNATE_ENABLED?: string;
  FINALS_LIVE_AI?: string;
  FINALS_OWNER_ASK?: string;
  FINALS_PRIVATE_CHAT?: string;
  FINALS_CHAT_MODEL_ALIASES?: string;
  FINALS_CHAT_EMBEDDING_MODEL?: string;
  FINALS_CHAT_EMBEDDING_FALLBACK?: string;
  FINALS_MAINTENANCE?: string;
  FINALS_QUESTION_REPORT_AUTO?: string;
};

export function db() {
  if (!env.DB) throw new Error("Finals database is unavailable.");
  return env.DB;
}

export function bucket() {
  if (!env.BUCKET) throw new Error("Finals file storage is unavailable.");
  return env.BUCKET;
}

export async function requireApiUser(request?: Request) {
  if (request?.method === "POST" && request.headers.get("Sec-Fetch-Site") === "cross-site")
    throw new FinalsError("Open this action from P2 Finals Launcher.", 403);
  const user = await getChatGPTUser();
  if (!user) throw new FinalsError("Sign in to continue.", 401);
  return user;
}

export function isOwner(user: Pick<Awaited<ReturnType<typeof getChatGPTUser>> & object, "userId" | "email">) {
  const ownerEmail = user.email.trim().toLowerCase();
  const ownerEmails = new Set((config.GUIDED_LEARNING_OWNER_EMAIL ?? "")
    .split(/[,\s]+/).map((email) => email.trim().toLowerCase()).filter(Boolean));
  return user.userId === config.GUIDED_LEARNING_OWNER_ID ||
    ownerEmails.has(ownerEmail);
}

export function ownerAskEnabled(userId: string | undefined) {
  return config.FINALS_OWNER_ASK === "true" && Boolean(userId && userId === config.GUIDED_LEARNING_OWNER_ID);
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
