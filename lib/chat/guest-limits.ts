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

// study_batch serializes batches containing this marker with the existing
// pg_advisory_xact_lock(290010) used by finals_ai_admissions. The no-op insert
// lets guest quota check+write batches run serially in one transaction without
// requiring a schema migration.
export function guestQuotaLock() {
  return db()
    .prepare(
      "INSERT INTO finals_ai_admissions(call_id,scope_key,window_start,expires_at) SELECT ?,?,?,? WHERE FALSE",
    )
    .bind("guest-quota-lock", "guest-quota-lock", 0, 0);
}

// Stale upload reservations (abandoned direct uploads or multipart sessions
// older than the one-hour lease) do not count against guest quotas.
export function activeGuestAttachmentSql(alias = "a") {
  return `(${alias}.status != 'uploading' OR EXISTS (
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

function transcriptCharsSql(
  op: "=" | "LIKE",
  ownerValue: string,
  threadCutoff: number,
  excludeMessageId: string | undefined,
  args: unknown[],
) {
  const exclude = excludeMessageId ? " AND m.id<>?" : "";
  const messages =
    `(SELECT COALESCE(SUM(length(m.text)+length(m.payload)+length(COALESCE(m.citations,''))+length(COALESCE(m.usage,''))),0) FROM chat_messages m ` +
    `JOIN chat_threads t ON t.id=m.thread_id WHERE t.owner_id ${op} ? AND t.updated_at>=?${exclude})`;
  args.push(ownerValue, threadCutoff);
  if (excludeMessageId) args.push(excludeMessageId);
  const reasoning =
    `(SELECT COALESCE(SUM(length(r.content)+length(r.summary)),0) ` +
    `FROM chat_message_reasoning r JOIN chat_messages m ON m.id=r.message_id ` +
    `JOIN chat_threads t ON t.id=m.thread_id WHERE t.owner_id ${op} ? AND t.updated_at>=?${exclude})`;
  args.push(ownerValue, threadCutoff);
  if (excludeMessageId) args.push(excludeMessageId);
  const runs =
    `(SELECT COALESCE(SUM(length(cr.payload)),0) FROM chat_runs cr ` +
    `JOIN chat_threads t ON t.id=cr.thread_id WHERE t.owner_id ${op} ? AND t.updated_at>=?)`;
  args.push(ownerValue, threadCutoff);
  const quizzes =
    `(SELECT COALESCE(SUM(length(q.payload)),0) FROM chat_quizzes q ` +
    `JOIN chat_threads t ON t.id=q.thread_id WHERE t.owner_id ${op} ? AND t.updated_at>=?)`;
  args.push(ownerValue, threadCutoff);
  return `(${messages}+${reasoning}+${runs}+${quizzes})`;
}

export function guestBeginRunQuotaSql(
  owner: string,
  incomingMessages: number,
  incomingChars: number,
  now = Date.now(),
): QuotaSql {
  const threadCutoff = now - GUEST_CHAT_TTL_MS;
  const args: unknown[] = [];
  const clauses: string[] = [];
  clauses.push(
    "(SELECT COUNT(*) FROM chat_messages m JOIN chat_threads t ON t.id=m.thread_id WHERE t.owner_id=? AND t.updated_at>=?)+?<=?",
  );
  args.push(owner, threadCutoff, incomingMessages, GUEST_MAX_MESSAGES);
  clauses.push(
    `(${transcriptCharsSql("=", owner, threadCutoff, undefined, args)})+?<=?`,
  );
  args.push(incomingChars, GUEST_MAX_TRANSCRIPT_CHARS);
  clauses.push(
    "(SELECT COUNT(*) FROM chat_messages m JOIN chat_threads t ON t.id=m.thread_id WHERE t.owner_id LIKE ? AND t.updated_at>=?)+?<=?",
  );
  args.push(GUEST_OWNER_LIKE, threadCutoff, incomingMessages, guestMaxGlobalMessages());
  clauses.push(
    `(${transcriptCharsSql("LIKE", GUEST_OWNER_LIKE, threadCutoff, undefined, args)})+?<=?`,
  );
  args.push(incomingChars, guestMaxGlobalTranscriptChars());
  return { sql: clauses.join(" AND "), args };
}

export function guestSaveRunQuotaSql(
  owner: string,
  incomingChars: number,
  excludeMessageId: string,
  now = Date.now(),
): QuotaSql {
  const threadCutoff = now - GUEST_CHAT_TTL_MS;
  const args: unknown[] = [];
  const clauses: string[] = [];
  clauses.push(
    `(${transcriptCharsSql("=", owner, threadCutoff, excludeMessageId, args)})+?<=?`,
  );
  args.push(incomingChars, GUEST_MAX_TRANSCRIPT_CHARS);
  clauses.push(
    `(${transcriptCharsSql("LIKE", GUEST_OWNER_LIKE, threadCutoff, excludeMessageId, args)})+?<=?`,
  );
  args.push(incomingChars, guestMaxGlobalTranscriptChars());
  return { sql: clauses.join(" AND "), args };
}
