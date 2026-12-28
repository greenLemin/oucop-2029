import { database } from "@/db";
import { FinalsError } from "./db";

export const ADMIN_AUDIT_ACTIONS = [
  "import-corpus",
  "rollback-corpus",
  "embed-corpus",
  "upload-pdf",
  "regrade-php-q11",
  "approve-question-report",
  "reject-question-report",
  "rollback-question-report",
  "retry-question-report",
] as const;

export type AdminAuditAction = (typeof ADMIN_AUDIT_ACTIONS)[number];
export type AdminAuditStatus = "succeeded" | "failed";

export type AdminAuditMetadataValue = string | number | boolean | null;
export type AdminAuditMetadata = Record<string, AdminAuditMetadataValue>;

export type RecordAdminAuditInput = {
  actorId: string;
  action: AdminAuditAction;
  courseId?: string | null;
  targetId?: string | null;
  previousRevision?: string | null;
  newRevision?: string | null;
  status: AdminAuditStatus;
  metadata?: Record<string, unknown>;
};

export type AdminAuditEntry = {
  id: string;
  actorId: string;
  action: string;
  courseId: string | null;
  targetId: string | null;
  previousRevision: string | null;
  newRevision: string | null;
  status: string;
  metadata: AdminAuditMetadata;
  createdAt: string;
};

const DEFAULT_AUDIT_LIMIT = 20;
const MAX_AUDIT_LIMIT = 100;
const MAX_METADATA_KEYS = 24;
const MAX_METADATA_STRING_LENGTH = 200;
const SAFE_METADATA_KEY_RE = /^[a-z][a-zA-Z0-9_]{0,63}$/;
const FORBIDDEN_METADATA_KEY_RE =
  /(secret|token|password|cookie|authorization|email|name|phone|address|prompt|body|text)/i;
const FORBIDDEN_IP_KEY_RE = /(?:^|_)ip(?:$|_)|(?:^|[a-z])Ip(?=$|[A-Z_])/;

function isForbiddenMetadataKey(key: string): boolean {
  return FORBIDDEN_METADATA_KEY_RE.test(key) || FORBIDDEN_IP_KEY_RE.test(key);
}

export function sanitizeAuditMetadata(
  raw: Record<string, unknown> | undefined,
): AdminAuditMetadata {
  if (!raw || typeof raw !== "object") return {};
  const clean: AdminAuditMetadata = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= MAX_METADATA_KEYS) break;
    if (!SAFE_METADATA_KEY_RE.test(key) || isForbiddenMetadataKey(key)) continue;
    if (value === null || typeof value === "boolean") {
      clean[key] = value;
      count += 1;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      clean[key] = value;
      count += 1;
    } else if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        clean[key] = trimmed.slice(0, MAX_METADATA_STRING_LENGTH);
        count += 1;
      }
    }
  }
  return clean;
}

function normalizeOptionalId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 160) : null;
}

export async function recordAdminAuditEvent(input: RecordAdminAuditInput): Promise<void> {
  const actorId = input.actorId.trim();
  if (!actorId) throw new FinalsError("Admin actor identity is required.", 401);
  const { error } = await database().from("admin_content_audit_log").insert({
    actor_id: actorId.slice(0, 160),
    action: input.action,
    course_id: normalizeOptionalId(input.courseId),
    target_id: normalizeOptionalId(input.targetId),
    previous_revision: normalizeOptionalId(input.previousRevision),
    new_revision: normalizeOptionalId(input.newRevision),
    status: input.status,
    metadata: sanitizeAuditMetadata(input.metadata),
  });
  if (error) {
    throw new FinalsError("Could not record admin audit event.", 503);
  }
}

export async function listAdminAuditLog(options: {
  course?: string;
  limit?: number;
  signal?: AbortSignal;
} = {}): Promise<{ entries: AdminAuditEntry[] }> {
  const rawLimit = options.limit ?? DEFAULT_AUDIT_LIMIT;
  if (!Number.isInteger(rawLimit) || rawLimit < 1) {
    throw new FinalsError("Invalid audit log limit.", 400);
  }
  const limit = Math.min(MAX_AUDIT_LIMIT, rawLimit);

  const course = options.course?.trim();
  if (course && !/^[a-z0-9_-]{1,100}$/i.test(course)) {
    throw new FinalsError("Invalid course filter.", 400);
  }

  let query = database()
    .from("admin_content_audit_log")
    .select("id,actor_id,action,course_id,target_id,previous_revision,new_revision,status,metadata,created_at")
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit);
  if (course) {
    query = query.eq("course_id", course);
  }
  if (options.signal) {
    query = query.abortSignal(options.signal);
  }

  const { data, error } = await query;
  if (error || !Array.isArray(data)) {
    throw new FinalsError("Admin audit log is unavailable.", 503);
  }

  const entries: AdminAuditEntry[] = data.map((row) => {
    const record = row as Record<string, unknown>;
    return {
      id: String(record.id ?? ""),
      actorId: String(record.actor_id ?? ""),
      action: String(record.action ?? ""),
      courseId: typeof record.course_id === "string" ? record.course_id : null,
      targetId: typeof record.target_id === "string" ? record.target_id : null,
      previousRevision: typeof record.previous_revision === "string" ? record.previous_revision : null,
      newRevision: typeof record.new_revision === "string" ? record.new_revision : null,
      status: String(record.status ?? ""),
      metadata:
        record.metadata && typeof record.metadata === "object" && !Array.isArray(record.metadata)
          ? sanitizeAuditMetadata(record.metadata as Record<string, unknown>)
          : {},
      createdAt: String(record.created_at ?? ""),
    };
  });

  return { entries };
}
