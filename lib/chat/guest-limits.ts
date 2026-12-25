import { config, db } from "@/lib/finals/db";

export type ChatQuotaTier = "guest" | "tutor-account" | "private-chat";

export const GUEST_OWNER_LIKE = "tutor:%:guest:%";
export const TUTOR_ACCOUNT_OWNER_LIKE = "tutor:%:account:%";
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

export function tutorAccountMaxThreads() {
  return configuredLimit(config.FINALS_TUTOR_CHAT_MAX_THREADS, 25);
}

export function tutorAccountMaxGlobalThreads() {
  return configuredLimit(config.FINALS_TUTOR_CHAT_MAX_GLOBAL_THREADS, 10_000);
}

export function tutorAccountMaxSkills() {
  return configuredLimit(config.FINALS_TUTOR_CHAT_MAX_SKILLS, 25);
}

export function tutorAccountMaxGlobalSkills() {
  return configuredLimit(config.FINALS_TUTOR_CHAT_MAX_GLOBAL_SKILLS, 10_000);
}

export function tutorAccountMaxFiles() {
  return configuredLimit(config.FINALS_TUTOR_CHAT_MAX_FILES, 25);
}

export function tutorAccountMaxGlobalFiles() {
  return configuredLimit(config.FINALS_TUTOR_CHAT_MAX_GLOBAL_FILES, 10_000);
}

export function tutorAccountMaxFileBytes() {
  return configuredLimit(
    config.FINALS_TUTOR_CHAT_MAX_FILE_BYTES,
    25 * 1024 * 1024,
  );
}

export function tutorAccountMaxOwnerBytes() {
  return configuredLimit(
    config.FINALS_TUTOR_CHAT_MAX_OWNER_BYTES,
    100 * 1024 * 1024,
  );
}

export function tutorAccountMaxGlobalBytes() {
  return configuredLimit(
    config.FINALS_TUTOR_CHAT_MAX_GLOBAL_BYTES,
    2 * 1024 * 1024 * 1024,
  );
}

export function tutorAccountMaxExtractPages() {
  return configuredLimit(config.FINALS_TUTOR_CHAT_MAX_EXTRACT_PAGES, 100);
}

export function tutorAccountMaxAttachmentChunks() {
  return configuredLimit(config.FINALS_TUTOR_CHAT_MAX_ATTACHMENT_CHUNKS, 1_000);
}

export function tutorAccountMaxChunks() {
  return configuredLimit(config.FINALS_TUTOR_CHAT_MAX_CHUNKS, 2_500);
}

export function tutorAccountMaxChunkChars() {
  return configuredLimit(
    config.FINALS_TUTOR_CHAT_MAX_CHUNK_CHARS,
    10_000_000,
  );
}

export function tutorAccountMaxGlobalChunks() {
  return configuredLimit(config.FINALS_TUTOR_CHAT_MAX_GLOBAL_CHUNKS, 500_000);
}

export function tutorAccountMaxGlobalChunkChars() {
  return configuredLimit(
    config.FINALS_TUTOR_CHAT_MAX_GLOBAL_CHUNK_CHARS,
    200_000_000,
  );
}

export function tutorAccountMaxMessageChars() {
  return configuredLimit(config.FINALS_TUTOR_CHAT_MAX_MESSAGE_CHARS, 32_000);
}

export function tutorAccountMaxStudyContextChars() {
  return configuredLimit(
    config.FINALS_TUTOR_CHAT_MAX_STUDY_CONTEXT_CHARS,
    16_000,
  );
}

export function tutorAccountMaxMessages() {
  return configuredLimit(config.FINALS_TUTOR_CHAT_MAX_MESSAGES, 2_000);
}

export function tutorAccountMaxTranscriptChars() {
  return configuredLimit(
    config.FINALS_TUTOR_CHAT_MAX_TRANSCRIPT_CHARS,
    12_000_000,
  );
}

export function tutorAccountMaxGlobalMessages() {
  return configuredLimit(config.FINALS_TUTOR_CHAT_MAX_GLOBAL_MESSAGES, 200_000);
}

export function tutorAccountMaxGlobalTranscriptChars() {
  return configuredLimit(
    config.FINALS_TUTOR_CHAT_MAX_GLOBAL_MESSAGE_CHARS,
    200_000_000,
  );
}

export function tutorAccountMaxAnswerChars() {
  return configuredLimit(config.FINALS_TUTOR_CHAT_MAX_ANSWER_CHARS, 64_000);
}

export function tutorAccountMaxReasoningChars() {
  return configuredLimit(config.FINALS_TUTOR_CHAT_MAX_REASONING_CHARS, 64_000);
}

function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, "\\$&");
}

// Match all course-scoped tutor principals belonging to one signed-in account.
export function tutorAccountOwnerLike(ownerOrUserId: string) {
  const marker = ":account:";
  const idx = ownerOrUserId.indexOf(marker);
  const userId = idx >= 0 ? ownerOrUserId.slice(idx + marker.length) : ownerOrUserId;
  return "tutor:%:account:" + escapeLike(userId);
}

export type OwnerMatcher = {
  sql: string;
  value: string;
};

export function ownerMatcherForTier(
  tier: "guest" | "tutor-account",
  owner: string,
  column: string,
): OwnerMatcher {
  if (tier === "tutor-account") {
    return {
      sql: `${column} LIKE ? ESCAPE '\\'`,
      value: tutorAccountOwnerLike(owner),
    };
  }
  return { sql: `${column} = ?`, value: owner };
}

export type TierQuotaPolicy = {
  tier: "guest" | "tutor-account";
  r2Prefix: "guest-chat" | "tutor-chat";
  globalOwnerLike: string;
  maxThreads: number;
  maxGlobalThreads: number;
  maxSkills: number;
  maxGlobalSkills: number;
  maxFiles: number;
  maxGlobalFiles: number | null;
  maxFileBytes: number;
  maxOwnerBytes: number;
  maxGlobalBytes: number;
  maxExtractOffset: number;
  maxExtractPages: number;
  maxAttachmentChunks: number;
  maxChunks: number;
  maxChunkChars: number;
  maxGlobalChunks: number;
  maxGlobalChunkChars: number;
  maxMessageChars: number;
  maxStudyContextChars: number;
  maxMessages: number;
  maxTranscriptChars: number;
  maxGlobalMessages: number;
  maxGlobalTranscriptChars: number;
  maxAnswerChars: number;
  maxReasoningChars: number;
};

export function quotaPolicyForTier(tier: ChatQuotaTier): TierQuotaPolicy | null {
  if (tier === "private-chat") return null;
  if (tier === "guest") {
    return {
      tier: "guest",
      r2Prefix: "guest-chat",
      globalOwnerLike: GUEST_OWNER_LIKE,
      maxThreads: GUEST_MAX_THREADS,
      maxGlobalThreads: guestMaxGlobalThreads(),
      maxSkills: GUEST_MAX_SKILLS,
      maxGlobalSkills: guestMaxGlobalSkills(),
      maxFiles: GUEST_MAX_FILES,
      maxGlobalFiles: null,
      maxFileBytes: GUEST_MAX_FILE_BYTES,
      maxOwnerBytes: GUEST_MAX_OWNER_BYTES,
      maxGlobalBytes: guestMaxGlobalBytes(),
      maxExtractOffset: GUEST_MAX_EXTRACT_OFFSET,
      maxExtractPages: GUEST_MAX_EXTRACT_PAGES,
      maxAttachmentChunks: GUEST_MAX_CHUNKS,
      maxChunks: GUEST_MAX_CHUNKS,
      maxChunkChars: GUEST_MAX_CHUNK_CHARS,
      maxGlobalChunks: guestMaxGlobalChunks(),
      maxGlobalChunkChars: guestMaxGlobalChunkChars(),
      maxMessageChars: GUEST_MAX_MESSAGE_CHARS,
      maxStudyContextChars: GUEST_MAX_STUDY_CONTEXT_CHARS,
      maxMessages: GUEST_MAX_MESSAGES,
      maxTranscriptChars: GUEST_MAX_TRANSCRIPT_CHARS,
      maxGlobalMessages: guestMaxGlobalMessages(),
      maxGlobalTranscriptChars: guestMaxGlobalTranscriptChars(),
      maxAnswerChars: GUEST_MAX_ANSWER_CHARS,
      maxReasoningChars: GUEST_MAX_REASONING_CHARS,
    };
  }
  const maxAttachmentChunks = tutorAccountMaxAttachmentChunks();
  return {
    tier: "tutor-account",
    r2Prefix: "tutor-chat",
    globalOwnerLike: TUTOR_ACCOUNT_OWNER_LIKE,
    maxThreads: tutorAccountMaxThreads(),
    maxGlobalThreads: tutorAccountMaxGlobalThreads(),
    maxSkills: tutorAccountMaxSkills(),
    maxGlobalSkills: tutorAccountMaxGlobalSkills(),
    maxFiles: tutorAccountMaxFiles(),
    maxGlobalFiles: tutorAccountMaxGlobalFiles(),
    maxFileBytes: tutorAccountMaxFileBytes(),
    maxOwnerBytes: tutorAccountMaxOwnerBytes(),
    maxGlobalBytes: tutorAccountMaxGlobalBytes(),
    maxExtractOffset: maxAttachmentChunks - 1,
    maxExtractPages: tutorAccountMaxExtractPages(),
    maxAttachmentChunks,
    maxChunks: tutorAccountMaxChunks(),
    maxChunkChars: tutorAccountMaxChunkChars(),
    maxGlobalChunks: tutorAccountMaxGlobalChunks(),
    maxGlobalChunkChars: tutorAccountMaxGlobalChunkChars(),
    maxMessageChars: tutorAccountMaxMessageChars(),
    maxStudyContextChars: tutorAccountMaxStudyContextChars(),
    maxMessages: tutorAccountMaxMessages(),
    maxTranscriptChars: tutorAccountMaxTranscriptChars(),
    maxGlobalMessages: tutorAccountMaxGlobalMessages(),
    maxGlobalTranscriptChars: tutorAccountMaxGlobalTranscriptChars(),
    maxAnswerChars: tutorAccountMaxAnswerChars(),
    maxReasoningChars: tutorAccountMaxReasoningChars(),
  };
}

// study_batch serializes batches containing this marker with the existing
// pg_advisory_xact_lock(290010) used by finals_ai_admissions. The no-op insert
// lets tutor quota check+write batches run serially in one transaction without
// requiring a schema migration.
export function guestQuotaLock() {
  return db()
    .prepare(
      "INSERT INTO finals_ai_admissions(call_id,scope_key,window_start,expires_at) SELECT ?,?,?,? WHERE FALSE",
    )
    .bind("guest-quota-lock", "guest-quota-lock", 0, 0);
}

// Stale upload reservations (abandoned direct uploads or multipart sessions
// older than the one-hour lease) do not count against tutor quotas.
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
  ownerPredicate: string,
  ownerValue: string,
  threadCutoff: number | undefined,
  excludeMessageId: string | undefined,
  args: unknown[],
) {
  const cutoffClause = threadCutoff !== undefined ? " AND t.updated_at>=?" : "";
  const pushOwnerAndCutoff = () => {
    args.push(ownerValue);
    if (threadCutoff !== undefined) args.push(threadCutoff);
  };
  const exclude = excludeMessageId ? " AND m.id<>?" : "";
  const messages =
    `(SELECT COALESCE(SUM(length(m.text)+length(m.payload)+length(COALESCE(m.citations,''))+length(COALESCE(m.usage,''))),0) FROM chat_messages m ` +
    `JOIN chat_threads t ON t.id=m.thread_id WHERE ${ownerPredicate}${cutoffClause}${exclude})`;
  pushOwnerAndCutoff();
  if (excludeMessageId) args.push(excludeMessageId);
  const reasoning =
    `(SELECT COALESCE(SUM(length(r.content)+length(r.summary)),0) ` +
    `FROM chat_message_reasoning r JOIN chat_messages m ON m.id=r.message_id ` +
    `JOIN chat_threads t ON t.id=m.thread_id WHERE ${ownerPredicate}${cutoffClause}${exclude})`;
  pushOwnerAndCutoff();
  if (excludeMessageId) args.push(excludeMessageId);
  const runs =
    `(SELECT COALESCE(SUM(length(cr.payload)),0) FROM chat_runs cr ` +
    `JOIN chat_threads t ON t.id=cr.thread_id WHERE ${ownerPredicate}${cutoffClause})`;
  pushOwnerAndCutoff();
  const quizzes =
    `(SELECT COALESCE(SUM(length(q.payload)),0) FROM chat_quizzes q ` +
    `JOIN chat_threads t ON t.id=q.thread_id WHERE ${ownerPredicate}${cutoffClause})`;
  pushOwnerAndCutoff();
  return `(${messages}+${reasoning}+${runs}+${quizzes})`;
}

export function beginRunQuotaSql(
  tier: "guest" | "tutor-account",
  owner: string,
  incomingMessages: number,
  incomingChars: number,
  now = Date.now(),
): QuotaSql {
  const policy = quotaPolicyForTier(tier)!;
  const ownerMatch = ownerMatcherForTier(tier, owner, "t.owner_id");
  const threadCutoff = tier === "guest" ? now - GUEST_CHAT_TTL_MS : undefined;
  const cutoffClause = threadCutoff !== undefined ? " AND t.updated_at>=?" : "";
  const args: unknown[] = [];
  const clauses: string[] = [];
  clauses.push(
    `(SELECT COUNT(*) FROM chat_messages m JOIN chat_threads t ON t.id=m.thread_id WHERE ${ownerMatch.sql}${cutoffClause})+?<=?`,
  );
  args.push(ownerMatch.value);
  if (threadCutoff !== undefined) args.push(threadCutoff);
  args.push(incomingMessages, policy.maxMessages);
  clauses.push(
    `(${transcriptCharsSql(ownerMatch.sql, ownerMatch.value, threadCutoff, undefined, args)})+?<=?`,
  );
  args.push(incomingChars, policy.maxTranscriptChars);
  clauses.push(
    `(SELECT COUNT(*) FROM chat_messages m JOIN chat_threads t ON t.id=m.thread_id WHERE t.owner_id LIKE ?${cutoffClause})+?<=?`,
  );
  args.push(policy.globalOwnerLike);
  if (threadCutoff !== undefined) args.push(threadCutoff);
  args.push(incomingMessages, policy.maxGlobalMessages);
  clauses.push(
    `(${transcriptCharsSql("t.owner_id LIKE ?", policy.globalOwnerLike, threadCutoff, undefined, args)})+?<=?`,
  );
  args.push(incomingChars, policy.maxGlobalTranscriptChars);
  return { sql: clauses.join(" AND "), args };
}

export function saveRunQuotaSql(
  tier: "guest" | "tutor-account",
  owner: string,
  incomingChars: number,
  excludeMessageId: string,
  now = Date.now(),
): QuotaSql {
  const policy = quotaPolicyForTier(tier)!;
  const ownerMatch = ownerMatcherForTier(tier, owner, "t.owner_id");
  const threadCutoff = tier === "guest" ? now - GUEST_CHAT_TTL_MS : undefined;
  const args: unknown[] = [];
  const clauses: string[] = [];
  clauses.push(
    `(${transcriptCharsSql(ownerMatch.sql, ownerMatch.value, threadCutoff, excludeMessageId, args)})+?<=?`,
  );
  args.push(incomingChars, policy.maxTranscriptChars);
  clauses.push(
    `(${transcriptCharsSql("t.owner_id LIKE ?", policy.globalOwnerLike, threadCutoff, excludeMessageId, args)})+?<=?`,
  );
  args.push(incomingChars, policy.maxGlobalTranscriptChars);
  return { sql: clauses.join(" AND "), args };
}

export function guestBeginRunQuotaSql(
  owner: string,
  incomingMessages: number,
  incomingChars: number,
  now = Date.now(),
): QuotaSql {
  return beginRunQuotaSql("guest", owner, incomingMessages, incomingChars, now);
}

export function guestSaveRunQuotaSql(
  owner: string,
  incomingChars: number,
  excludeMessageId: string,
  now = Date.now(),
): QuotaSql {
  return saveRunQuotaSql("guest", owner, incomingChars, excludeMessageId, now);
}
