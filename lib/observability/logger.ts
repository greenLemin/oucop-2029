import type { StorageGcLogger } from "../storage-gc";
import { getCronTelemetry, getRequestTelemetry } from "../worker-context";

export type LogLevel = "info" | "warn" | "error";

export type LogFields = Record<string, unknown>;

const REDACTED = "[REDACTED]";
const MAX_SANITIZE_DEPTH = 6;
const MAX_STRING_LENGTH = 1024;

// Normalized exact key names and sensitive key suffixes/tokens that must never
// be logged. Token-based matching avoids false positives on benign metric keys
// like `chatUploadSessionsDeleted`.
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
  "authheader",
  "apikey",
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
]);

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi;
const COOKIE_PAIR_RE = /\boucop_(?:access|refresh)=[^;\s]+/gi;

function isSensitiveKey(key: string): boolean {
  const normalized = key.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  if (SENSITIVE_KEY_EXACT.has(normalized)) return true;

  // Split camelCase / snake_case / kebab-case into lowercase tokens.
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

function sanitizeString(value: string): string {
  let out = value
    .replace(JWT_RE, REDACTED)
    .replace(BEARER_RE, `Bearer ${REDACTED}`)
    .replace(COOKIE_PAIR_RE, REDACTED)
    .replace(EMAIL_RE, REDACTED);
  if (out.length > MAX_STRING_LENGTH) {
    out = `${out.slice(0, MAX_STRING_LENGTH)}...[truncated]`;
  }
  return out;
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
  if (value instanceof Error) {
    return { errorName: value.name || "Error" };
  }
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

export function getErrorName(error: unknown): string {
  if (error instanceof Error && error.name) return error.name;
  if (
    error &&
    typeof error === "object" &&
    "name" in error &&
    typeof (error as { name?: unknown }).name === "string" &&
    (error as { name: string }).name
  ) {
    return (error as { name: string }).name;
  }
  return "Unknown";
}

export function buildLogRecord(
  level: LogLevel,
  event: string,
  fields?: LogFields,
): Record<string, unknown> {
  const record: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    event,
  };

  const requestTelemetry = getRequestTelemetry();
  if (requestTelemetry) {
    record.requestId = requestTelemetry.requestId;
    if (requestTelemetry.cfRay !== undefined) {
      record.cfRay = requestTelemetry.cfRay;
    }
    record.method = requestTelemetry.method;
    record.route = requestTelemetry.route;
  }

  const cronTelemetry = getCronTelemetry();
  if (cronTelemetry) {
    record.runId = cronTelemetry.runId;
    record.cron = cronTelemetry.cron;
  }

  if (fields) {
    const sanitizedFields = sanitizeValue(fields) as Record<string, unknown>;
    for (const [key, value] of Object.entries(sanitizedFields)) {
      if (value === undefined) continue;
      if (key === "ts" || key === "level" || key === "event") continue;
      record[key] = value;
    }
  }

  return record;
}

export function formatLogLine(
  level: LogLevel,
  event: string,
  fields?: LogFields,
): string {
  const record = buildLogRecord(level, event, fields);
  return JSON.stringify(record).replace(/[\r\n]+/g, " ");
}

export function logEvent(
  level: LogLevel,
  event: string,
  fields?: LogFields,
): void {
  const line = formatLogLine(level, event, fields);
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function logInfo(event: string, fields?: LogFields): void {
  logEvent("info", event, fields);
}

export function logWarn(event: string, fields?: LogFields): void {
  logEvent("warn", event, fields);
}

export function logError(event: string, fields?: LogFields): void {
  logEvent("error", event, fields);
}

function adaptStorageGcArgs(args: unknown[]): { event: string; fields?: LogFields } {
  if (args.length === 0) {
    return { event: "storage_gc_log" };
  }
  const [first, second, ...rest] = args;
  const event =
    typeof first === "string" && first.trim().length > 0
      ? first.trim()
      : "storage_gc_log";

  if (
    second &&
    typeof second === "object" &&
    !Array.isArray(second) &&
    !(second instanceof Error)
  ) {
    const fields: LogFields = { ...(second as Record<string, unknown>) };
    if (rest.length > 0) {
      fields.extra = rest;
    }
    return { event, fields };
  }

  const remaining = typeof first === "string" ? [second, ...rest] : args;
  const filtered = remaining.filter((item) => item !== undefined);
  if (filtered.length === 0) {
    return { event };
  }
  return { event, fields: { args: filtered } };
}

export function createStorageGcLogger(): StorageGcLogger {
  return {
    log: (...args: unknown[]) => {
      const { event, fields } = adaptStorageGcArgs(args);
      logInfo(event, fields);
    },
    warn: (...args: unknown[]) => {
      const { event, fields } = adaptStorageGcArgs(args);
      logWarn(event, fields);
    },
    error: (...args: unknown[]) => {
      const { event, fields } = adaptStorageGcArgs(args);
      logError(event, fields);
    },
  };
}
