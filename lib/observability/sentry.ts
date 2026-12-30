import {
  captureCheckIn,
  setTags,
  type Breadcrumb,
  type CloudflareOptions,
  type ErrorEvent,
} from "@sentry/cloudflare";
import { getCronTelemetry, getRequestTelemetry } from "../worker-context";

export const STORAGE_GC_HOURLY_CRON = "0 * * * *";
export const STORAGE_GC_HOURLY_MONITOR_SLUG = "storage-gc-hourly";

const REDACTED = "[REDACTED]";
const MAX_SANITIZE_DEPTH = 6;
const MAX_STRING_LENGTH = 1024;

export type SentryWorkerEnv = Pick<
  Cloudflare.Env,
  "SENTRY_DSN" | "SENTRY_ENVIRONMENT" | "SENTRY_RELEASE" | "CF_VERSION_METADATA"
>;

// Exact normalized keys (alphanumeric lowercase) that must never be transmitted
// to Sentry. Extends lib/observability/logger.ts with study/exam/chat/course
// content keys and IP/identity fields per the integration-sentry policy.
const SENSITIVE_KEY_EXACT = new Set([
  "password",
  "passwd",
  "secret",
  "secrets",
  "token",
  "tokens",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "sessiontoken",
  "cookie",
  "cookies",
  "setcookie",
  "authorization",
  "proxyauthorization",
  "authheader",
  "apikey",
  "xapikey",
  "supabasekey",
  "servicekey",
  "email",
  "useremail",
  "body",
  "rawbody",
  "requestbody",
  "responsebody",
  "credentials",
  "credential",
  "jwt",
  "bearer",
  "privatekey",
  "xsupabaseapikey",
  "cfconnectingip",
  "xforwardedfor",
  "trueclientip",
  "xrealip",
  "ip",
  "ipaddress",
  "userid",
  "studentid",
  "signedurl",
  "presignedurl",
  "answer",
  "answers",
  "selectedoption",
  "selectedoptions",
  "studentanswer",
  "useranswer",
  "prompt",
  "messages",
  "chat",
  "chattext",
  "privatechat",
  "coursetext",
  "passage",
  "passages",
  "chunk",
  "chunks",
  "excerpt",
  "quote",
  "rationale",
  "explanation",
  "studycontext",
  "questiontext",
  "stem",
  "choices",
  "notes",
  "mistakenote",
  "transcript",
]);

const SENSITIVE_TOKEN_PARTS = new Set([
  "password",
  "passwd",
  "secret",
  "token",
  "cookie",
  "cookies",
  "authorization",
  "apikey",
  "email",
  "jwt",
  "bearer",
  "credential",
  "credentials",
  "signedurl",
  "presignedurl",
]);

const SENSITIVE_HEADER_KEYS = new Set([
  "cookie",
  "set-cookie",
  "authorization",
  "proxy-authorization",
  "apikey",
  "x-api-key",
  "x-supabase-api-key",
  "cf-connecting-ip",
  "x-forwarded-for",
  "true-client-ip",
  "x-real-ip",
]);

const SENSITIVE_QUERY_KEYS = new Set([
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
  "x-amz-algorithm",
  "x-amz-date",
  "x-amz-expires",
  "x-amz-signedheaders",
  "signature",
  "sig",
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "token_hash",
  "code",
  "apikey",
  "api_key",
  "key",
  "auth",
  "authorization",
  "email",
  "password",
  "secret",
  "jwt",
]);

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi;
const COOKIE_PAIR_RE = /\boucop_(?:access|refresh|signin_email)=[^;\s]+/gi;
const URL_WITH_QUERY_RE = /\bhttps?:\/\/[^\s"'<>]+\?[^\s"'<>]+/gi;
const SIGNED_QUERY_PARAM_RE =
  /([?&])(X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|Signature|sig|token|access_token|refresh_token|id_token|token_hash|code|apikey|api_key|key|auth|email|password|secret|jwt)=([^&#\s]+)/gi;

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveSentryDsn(env?: SentryWorkerEnv | null): string | undefined {
  return readNonEmptyString(env?.SENTRY_DSN);
}

export function isSentryEnabled(env?: SentryWorkerEnv | null): boolean {
  return resolveSentryDsn(env) !== undefined;
}

export function resolveSentryRelease(env?: SentryWorkerEnv | null): string | undefined {
  return (
    readNonEmptyString(env?.SENTRY_RELEASE) ??
    readNonEmptyString(env?.CF_VERSION_METADATA?.id)
  );
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  if (SENSITIVE_KEY_EXACT.has(normalized)) return true;

  const parts = key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .split(/[^A-Za-z0-9]+/)
    .map((part) => part.toLowerCase())
    .filter(Boolean);
  for (const part of parts) {
    if (SENSITIVE_TOKEN_PARTS.has(part)) return true;
  }
  return false;
}

export function scrubUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.search) return rawUrl;
    const scrubbedParams = new URLSearchParams();
    let hasSensitive = false;
    for (const [key, value] of parsed.searchParams.entries()) {
      const lowerKey = key.toLowerCase();
      if (SENSITIVE_QUERY_KEYS.has(lowerKey) || isSensitiveKey(key)) {
        hasSensitive = true;
        scrubbedParams.append(key, REDACTED);
      } else {
        scrubbedParams.append(key, sanitizeString(value));
      }
    }
    if (hasSensitive) {
      parsed.search = scrubbedParams.toString();
      return parsed.toString();
    }
    parsed.search = scrubbedParams.toString();
    return parsed.toString();
  } catch {
    return rawUrl.replace(SIGNED_QUERY_PARAM_RE, `$1$2=${REDACTED}`);
  }
}

function sanitizeString(value: string): string {
  let out = value
    .replace(URL_WITH_QUERY_RE, (matched) => scrubUrl(matched))
    .replace(SIGNED_QUERY_PARAM_RE, `$1$2=${REDACTED}`)
    .replace(JWT_RE, REDACTED)
    .replace(BEARER_RE, `Bearer ${REDACTED}`)
    .replace(COOKIE_PAIR_RE, REDACTED)
    .replace(EMAIL_RE, REDACTED);
  if (out.length > MAX_STRING_LENGTH) {
    out = `${out.slice(0, MAX_STRING_LENGTH)}...[truncated]`;
  }
  return out;
}

function sanitizeQueryString(
  query: string | Record<string, string> | Array<[string, string]> | undefined,
): string | Record<string, string> | Array<[string, string]> | undefined {
  if (query === undefined) return undefined;
  if (typeof query === "string") {
    const trimmed = query.startsWith("?") ? query.slice(1) : query;
    const params = new URLSearchParams(trimmed);
    const out = new URLSearchParams();
    for (const [key, value] of params.entries()) {
      const lowerKey = key.toLowerCase();
      if (SENSITIVE_QUERY_KEYS.has(lowerKey) || isSensitiveKey(key)) {
        out.append(key, REDACTED);
      } else {
        out.append(key, sanitizeString(value));
      }
    }
    return out.toString();
  }
  if (Array.isArray(query)) {
    return query.map(([key, value]) => {
      const lowerKey = key.toLowerCase();
      if (SENSITIVE_QUERY_KEYS.has(lowerKey) || isSensitiveKey(key)) {
        return [key, REDACTED] as [string, string];
      }
      return [key, sanitizeString(value)] as [string, string];
    });
  }
  const scrubbed: Record<string, string> = {};
  for (const [key, value] of Object.entries(query)) {
    const lowerKey = key.toLowerCase();
    scrubbed[key] =
      SENSITIVE_QUERY_KEYS.has(lowerKey) || isSensitiveKey(key)
        ? REDACTED
        : sanitizeString(value);
  }
  return scrubbed;
}

function sanitizeHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lowerKey = key.toLowerCase();
    if (SENSITIVE_HEADER_KEYS.has(lowerKey) || isSensitiveKey(key)) {
      continue;
    }
    sanitized[key] = sanitizeString(String(value));
  }
  return sanitized;
}

function sanitizeValue(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return sanitizeString(value);
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== "object") {
    return sanitizeString(String(value));
  }
  if (depth >= MAX_SANITIZE_DEPTH) return "[Truncated]";
  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1, seen));
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === undefined) continue;
    if (isSensitiveKey(key)) {
      sanitized[key] = REDACTED;
      continue;
    }
    sanitized[key] = sanitizeValue(entry, depth + 1, seen);
  }
  return sanitized;
}

export function scrubSentryBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
  const next: Breadcrumb = { ...breadcrumb };

  if (typeof next.message === "string") {
    next.message = sanitizeString(next.message);
  }

  if (next.data && typeof next.data === "object") {
    const scrubbedData: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(next.data)) {
      if (value === undefined) continue;
      const lowerKey = key.toLowerCase();
      if (
        lowerKey === "body" ||
        lowerKey === "request_body" ||
        lowerKey === "response_body" ||
        lowerKey === "cookies" ||
        lowerKey === "cookie" ||
        lowerKey === "headers" ||
        isSensitiveKey(key)
      ) {
        scrubbedData[key] = REDACTED;
        continue;
      }
      if ((lowerKey === "url" || lowerKey === "from" || lowerKey === "to") && typeof value === "string") {
        scrubbedData[key] = scrubUrl(value);
        continue;
      }
      scrubbedData[key] = sanitizeValue(value);
    }
    next.data = scrubbedData;
  }

  return next;
}

export function scrubSentryEvent(event: ErrorEvent): ErrorEvent | null {
  const next: ErrorEvent = { ...event };

  // Never transmit user identity, emails, or IP addresses.
  delete next.user;

  if (typeof next.message === "string") {
    next.message = sanitizeString(next.message);
  }

  if (next.request) {
    const request = { ...next.request };
    delete request.data;
    delete request.cookies;
    if (typeof request.url === "string") {
      request.url = scrubUrl(request.url);
    }
    if (request.query_string !== undefined) {
      request.query_string = sanitizeQueryString(request.query_string);
    }
    if (request.headers) {
      request.headers = sanitizeHeaders(request.headers);
    }
    next.request = request;
  }

  if (next.exception?.values) {
    next.exception = {
      ...next.exception,
      values: next.exception.values.map((exceptionValue) => ({
        ...exceptionValue,
        value:
          typeof exceptionValue.value === "string"
            ? sanitizeString(exceptionValue.value)
            : exceptionValue.value,
      })),
    };
  }

  if (next.extra) {
    next.extra = sanitizeValue(next.extra) as Record<string, unknown>;
  }

  if (next.contexts) {
    const scrubbedContexts: Record<string, Record<string, unknown> | undefined> = {};
    for (const [contextKey, contextValue] of Object.entries(next.contexts)) {
      if (!contextValue || typeof contextValue !== "object") continue;
      scrubbedContexts[contextKey] = sanitizeValue(contextValue) as Record<string, unknown>;
    }
    next.contexts = scrubbedContexts;
  }

  if (next.breadcrumbs) {
    next.breadcrumbs = next.breadcrumbs
      .map((crumb) => scrubSentryBreadcrumb(crumb))
      .filter((crumb): crumb is Breadcrumb => crumb !== null);
  }

  const tags: Record<string, string | number | boolean | bigint | symbol | null | undefined> = {};
  if (next.tags) {
    for (const [key, value] of Object.entries(next.tags)) {
      if (isSensitiveKey(key)) continue;
      tags[key] = typeof value === "string" ? sanitizeString(value) : value;
    }
  }

  const requestTelemetry = getRequestTelemetry();
  if (requestTelemetry) {
    tags.requestId ??= requestTelemetry.requestId;
    if (requestTelemetry.cfRay !== undefined) {
      tags.cfRay ??= requestTelemetry.cfRay;
    }
    tags.method ??= requestTelemetry.method;
    tags.route ??= requestTelemetry.route;
  }

  const cronTelemetry = getCronTelemetry();
  if (cronTelemetry) {
    tags.cron ??= cronTelemetry.cron;
    tags.runId ??= cronTelemetry.runId;
  }

  if (Object.keys(tags).length > 0) {
    next.tags = tags;
  }

  return next;
}

const STRICT_DATA_COLLECTION: NonNullable<CloudflareOptions["dataCollection"]> = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  genAI: { inputs: false, outputs: false },
  databaseQueryData: false,
};

export function createWorkerSentryOptions(env?: SentryWorkerEnv | null): CloudflareOptions {
  const dsn = resolveSentryDsn(env);
  if (!dsn) {
    return {
      enabled: false,
      dsn: undefined,
      dataCollection: STRICT_DATA_COLLECTION,
      tracesSampleRate: 0,
      enableOpenTelemetrySetup: false,
    };
  }

  return {
    enabled: true,
    dsn,
    environment: readNonEmptyString(env?.SENTRY_ENVIRONMENT),
    release: resolveSentryRelease(env),
    dataCollection: STRICT_DATA_COLLECTION,
    tracesSampleRate: 0,
    enableOpenTelemetrySetup: false,
    beforeSend: scrubSentryEvent,
    beforeBreadcrumb: scrubSentryBreadcrumb,
  };
}

export function attachSentryRequestContext(env?: SentryWorkerEnv | null): void {
  if (!isSentryEnabled(env)) return;
  const telemetry = getRequestTelemetry();
  if (!telemetry) return;
  try {
    const tags: Record<string, string> = {
      requestId: telemetry.requestId,
      method: telemetry.method,
      route: telemetry.route,
    };
    if (telemetry.cfRay !== undefined) {
      tags.cfRay = telemetry.cfRay;
    }
    setTags(tags);
  } catch {
    // Sentry tagging must never disrupt request handling.
  }
}

export function attachSentryCronContext(env?: SentryWorkerEnv | null): void {
  if (!isSentryEnabled(env)) return;
  const telemetry = getCronTelemetry();
  if (!telemetry) return;
  try {
    setTags({
      cron: telemetry.cron,
      runId: telemetry.runId,
    });
  } catch {
    // Sentry tagging must never disrupt scheduled execution.
  }
}

export type CaptureCheckInFn = typeof captureCheckIn;

export function shouldEmitStorageGcCheckIn(
  cron: string,
  env?: SentryWorkerEnv | null,
): boolean {
  return cron === STORAGE_GC_HOURLY_CRON && isSentryEnabled(env);
}

export async function withStorageGcCronCheckIn<T>(
  options: {
    cron: string;
    env?: SentryWorkerEnv | null;
    captureCheckInFn?: CaptureCheckInFn;
    now?: () => number;
    isOk?: (result: T) => boolean;
  },
  task: () => Promise<T>,
): Promise<T> {
  if (!shouldEmitStorageGcCheckIn(options.cron, options.env)) {
    return task();
  }

  const emitCheckIn = options.captureCheckInFn ?? captureCheckIn;
  const now = options.now ?? Date.now;
  const startedAtMs = now();
  let checkInId: string | undefined;

  try {
    checkInId = emitCheckIn(
      {
        monitorSlug: STORAGE_GC_HOURLY_MONITOR_SLUG,
        status: "in_progress",
      },
      {
        schedule: {
          type: "crontab",
          value: STORAGE_GC_HOURLY_CRON,
        },
        timezone: "UTC",
      },
    );
  } catch {
    // Check-in start failure must never block storage GC execution.
  }

  try {
    const result = await task();
    const ok = options.isOk ? options.isOk(result) : true;
    try {
      emitCheckIn({
        checkInId,
        monitorSlug: STORAGE_GC_HOURLY_MONITOR_SLUG,
        status: ok ? "ok" : "error",
        duration: Math.max(0, (now() - startedAtMs) / 1000),
      });
    } catch {
      // Check-in completion failure must never fail a completed GC run.
    }
    return result;
  } catch (error) {
    try {
      emitCheckIn({
        checkInId,
        monitorSlug: STORAGE_GC_HOURLY_MONITOR_SLUG,
        status: "error",
        duration: Math.max(0, (now() - startedAtMs) / 1000),
      });
    } catch {
      // Check-in error reporting failure must not mask the original error.
    }
    throw error;
  }
}
