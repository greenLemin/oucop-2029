import { config, db } from "@/lib/finals/db";

export const GUEST_OWNER_LIKE = "tutor:%:guest:%";
export const GUEST_CHAT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const GUEST_UPLOAD_RESERVATION_TTL_MS = 60 * 60 * 1000;

export const GUEST_MAX_THREADS = 3;
export const GUEST_MAX_SKILLS = 3;
export const GUEST_MAX_FILES = 5;
export const GUEST_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const GUEST_MAX_OWNER_BYTES = 15 * 1024 * 1024;
export const GUEST_MAX_EXTRACT_OFFSET = 499;
export const GUEST_MAX_EXTRACT_PAGES = 50;
export const GUEST_MAX_CHUNKS = 500;
export const GUEST_MAX_CHUNK_CHARS = 2_000_000;
export const GUEST_MAX_MESSAGE_CHARS = 12_000;
export const GUEST_MAX_STUDY_CONTEXT_CHARS = 8_000;
export const GUEST_MAX_MESSAGES = 300;
export const GUEST_MAX_TRANSCRIPT_CHARS = 2_000_000;
export const GUEST_MAX_ANSWER_CHARS = 24_000;
export const GUEST_MAX_REASONING_CHARS = 24_000;
export const GUEST_EMPTY_MESSAGE_PAYLOAD_CHARS = 2;

function configuredLimit(raw: string | undefined, fallback: number) {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export function guestMaxGlobalThreads() {
  return configuredLimit(config.FINALS_GUEST_CHAT_MAX_GLOBAL_THREADS, 1_000);
}

export function guestMaxGlobalSkills() {
  return configuredLimit(config.FINALS_GUEST_CHAT_MAX_GLOBAL_SKILLS, 1_000);
}

export function guestMaxGlobalBytes() {
  return configuredLimit(
    config.FINALS_GUEST_CHAT_MAX_GLOBAL_BYTES,
    256 * 1024 * 1024,
  );
}

export function guestMaxGlobalChunkChars() {
  return configuredLimit(
    config.FINALS_GUEST_CHAT_MAX_GLOBAL_CHUNK_CHARS,
    16_000_000,
  );
}

export function guestMaxGlobalChunks() {
  return configuredLimit(config.FINALS_GUEST_CHAT_MAX_GLOBAL_CHUNKS, 100_000);
}

export function guestMaxGlobalMessages() {
  return configuredLimit(config.FINALS_GUEST_CHAT_MAX_GLOBAL_MESSAGES, 20_000);
}

export function guestMaxGlobalTranscriptChars() {
  return configuredLimit(
    config.FINALS_GUEST_CHAT_MAX_GLOBAL_MESSAGE_CHARS,
    16_000_000,
  );
}

export const GUEST_GLOBAL_USAGE_OWNER = "__global__";

export function isGuestOwner(owner: string) {
  return /^tutor:[^:]+:guest:.+$/.test(owner);
}

export function charLength(value: string) {
  return Array.from(value).length;
}

export function isGuestQuotaAbortError(error: unknown) {
  return error instanceof Error && /division by zero/i.test(error.message);
}

export function clampNonNegativeExpr(col: string, deltaExpr: string) {
  return `CASE WHEN ${col} + (${deltaExpr}) > 0 THEN ${col} + (${deltaExpr}) ELSE 0 END`;
}

// Ensures the per-owner and global counter rows exist and acquires a row lock
// on the guest owner's chat_guest_usage row. Concurrent writes for the same
// guest serialize here while different guests proceed in parallel.
export function guestUsageLockStatements(owner: string, now: number) {
  return [
    db()
      .prepare(
        "INSERT INTO chat_guest_usage(owner_id,updated_at) VALUES(?,?) ON CONFLICT(owner_id) DO NOTHING",
      )
      .bind(owner, now),
    db()
      .prepare(
        "INSERT INTO chat_guest_usage(owner_id,updated_at) VALUES(?,?) ON CONFLICT(owner_id) DO NOTHING",
      )
      .bind(GUEST_GLOBAL_USAGE_OWNER, now),
    db()
      .prepare(
        "UPDATE chat_guest_usage SET updated_at=updated_at WHERE owner_id=?",
      )
      .bind(owner),
  ];
}

// Predicate matching stale 'uploading' reservations (abandoned direct uploads
// or multipart sessions older than the one-hour lease). Uses the partial index
// chat_attachments_guest_uploading so stale exclusions stay O(stale uploads).
export function staleGuestUploadWhereSql(alias = "a") {
  return `${alias}.status = 'uploading' AND NOT (EXISTS (
    SELECT 1 FROM chat_upload_sessions s
    WHERE s.attachment_id = ${alias}.id
      AND ((s.state = 'open' AND s.created_at >= ?)
        OR (s.state IN ('part','completing','deleting') AND s.lease_at >= ?))
  ) OR (
    NOT EXISTS (SELECT 1 FROM chat_upload_sessions s WHERE s.attachment_id = ${alias}.id)
    AND ${alias}.created_at >= ?
  ))`;
}

export type QuotaSql = { sql: string; args: unknown[] };

export function guestAttachmentQuotaSql(
  owner: string,
  size: number,
  cutoff: number,
): QuotaSql {
  const stale = staleGuestUploadWhereSql("a");
  return {
    sql: [
      `(COALESCE((SELECT attachment_files FROM chat_guest_usage WHERE owner_id=?),0) - (SELECT COUNT(*) FROM chat_attachments a WHERE a.user_id=? AND ${stale})) < ?`,
      `(COALESCE((SELECT attachment_bytes FROM chat_guest_usage WHERE owner_id=?),0) - (SELECT COALESCE(SUM(a.size),0) FROM chat_attachments a WHERE a.user_id=? AND ${stale})) + ? <= ?`,
      `(COALESCE((SELECT attachment_bytes FROM chat_guest_usage WHERE owner_id=?),0) - (SELECT COALESCE(SUM(a.size),0) FROM chat_attachments a WHERE a.user_id LIKE ? AND ${stale})) + ? <= ?`,
    ].join(" AND "),
    args: [
      owner,
      owner,
      cutoff,
      cutoff,
      cutoff,
      GUEST_MAX_FILES,
      owner,
      owner,
      cutoff,
      cutoff,
      cutoff,
      size,
      GUEST_MAX_OWNER_BYTES,
      GUEST_GLOBAL_USAGE_OWNER,
      GUEST_OWNER_LIKE,
      cutoff,
      cutoff,
      cutoff,
      size,
      guestMaxGlobalBytes(),
    ],
  };
}

export function guestBeginRunQuotaSql(
  owner: string,
  incomingMessages: number,
  incomingChars: number,
): QuotaSql {
  return {
    sql: [
      "COALESCE((SELECT messages FROM chat_guest_usage WHERE owner_id=?),0)+?<=?",
      "COALESCE((SELECT transcript_chars FROM chat_guest_usage WHERE owner_id=?),0)+?<=?",
      "COALESCE((SELECT messages FROM chat_guest_usage WHERE owner_id=?),0)+?<=?",
      "COALESCE((SELECT transcript_chars FROM chat_guest_usage WHERE owner_id=?),0)+?<=?",
    ].join(" AND "),
    args: [
      owner,
      incomingMessages,
      GUEST_MAX_MESSAGES,
      owner,
      incomingChars,
      GUEST_MAX_TRANSCRIPT_CHARS,
      GUEST_GLOBAL_USAGE_OWNER,
      incomingMessages,
      guestMaxGlobalMessages(),
      GUEST_GLOBAL_USAGE_OWNER,
      incomingChars,
      guestMaxGlobalTranscriptChars(),
    ],
  };
}

export function existingAssistantCharsSql(
  assistantId: string,
  threadId: string,
  includeReasoning: boolean,
): QuotaSql {
  const messageSql =
    "COALESCE((SELECT length(m.text)+length(m.payload)+length(COALESCE(m.citations,''))+length(COALESCE(m.usage,'')) FROM chat_messages m WHERE m.id=? AND m.thread_id=?),0)";
  if (!includeReasoning) {
    return { sql: messageSql, args: [assistantId, threadId] };
  }
  const reasoningSql =
    "COALESCE((SELECT length(r.content)+length(r.summary) FROM chat_message_reasoning r WHERE r.message_id=?),0)";
  return {
    sql: `(${messageSql}+${reasoningSql})`,
    args: [assistantId, threadId, assistantId],
  };
}

export function guestSaveRunQuotaSql(
  owner: string,
  incomingChars: number,
  assistantId: string,
  threadId: string,
  includeReasoning = true,
): QuotaSql {
  const existing = existingAssistantCharsSql(
    assistantId,
    threadId,
    includeReasoning,
  );
  const deltaSql = `(? - ${existing.sql})`;
  return {
    sql: [
      `COALESCE((SELECT transcript_chars FROM chat_guest_usage WHERE owner_id=?),0)+${deltaSql}<=?`,
      `COALESCE((SELECT transcript_chars FROM chat_guest_usage WHERE owner_id=?),0)+${deltaSql}<=?`,
    ].join(" AND "),
    args: [
      owner,
      incomingChars,
      ...existing.args,
      GUEST_MAX_TRANSCRIPT_CHARS,
      GUEST_GLOBAL_USAGE_OWNER,
      incomingChars,
      ...existing.args,
      guestMaxGlobalTranscriptChars(),
    ],
  };
}

export function guestTranscriptDeltaQuotaSql(
  owner: string,
  deltaChars: number,
): QuotaSql {
  return {
    sql: [
      "COALESCE((SELECT transcript_chars FROM chat_guest_usage WHERE owner_id=?),0)+?<=?",
      "COALESCE((SELECT transcript_chars FROM chat_guest_usage WHERE owner_id=?),0)+?<=?",
    ].join(" AND "),
    args: [
      owner,
      deltaChars,
      GUEST_MAX_TRANSCRIPT_CHARS,
      GUEST_GLOBAL_USAGE_OWNER,
      deltaChars,
      guestMaxGlobalTranscriptChars(),
    ],
  };
}
