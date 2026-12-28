import type { BatchGate, BatchLock, Statement } from "@/db";
import { config } from "@/lib/finals/db";

export type ChatQuotaTier = "guest" | "tutor-account" | "private-chat";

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
  return configuredLimit(config.FINALS_TUTOR_CHAT_MAX_GLOBAL_CHUNKS, 100_000);
}

export function tutorAccountMaxGlobalChunkChars() {
  return configuredLimit(
    config.FINALS_TUTOR_CHAT_MAX_GLOBAL_CHUNK_CHARS,
    64_000_000,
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
  return configuredLimit(config.FINALS_TUTOR_CHAT_MAX_GLOBAL_MESSAGES, 50_000);
}

export function tutorAccountMaxGlobalTranscriptChars() {
  return configuredLimit(
    config.FINALS_TUTOR_CHAT_MAX_GLOBAL_MESSAGE_CHARS,
    64_000_000,
  );
}

export function tutorAccountMaxAnswerChars() {
  return configuredLimit(config.FINALS_TUTOR_CHAT_MAX_ANSWER_CHARS, 64_000);
}

export function tutorAccountMaxReasoningChars() {
  return configuredLimit(config.FINALS_TUTOR_CHAT_MAX_REASONING_CHARS, 64_000);
}

// Derive the indexed quota_account value matching the generated column:
// - tutor-account: user ID across all courses (suffix after ":account:")
// - guest: full course-scoped guest principal
export function quotaAccountForTier(
  tier: "guest" | "tutor-account",
  ownerOrUserId: string,
): string {
  if (tier === "tutor-account") {
    const marker = ":account:";
    const idx = ownerOrUserId.indexOf(marker);
    return idx >= 0 ? ownerOrUserId.slice(idx + marker.length) : ownerOrUserId;
  }
  return ownerOrUserId;
}

export type OwnerMatcher = {
  sql: string;
  values: [string, string];
};

export function ownerMatcherForTier(
  tier: "guest" | "tutor-account",
  owner: string,
  alias = "",
): OwnerMatcher {
  const prefix = alias ? `${alias}.` : "";
  return {
    sql: `${prefix}quota_tier = ? AND ${prefix}quota_account = ?`,
    values: [tier, quotaAccountForTier(tier, owner)],
  };
}

export function tierMatcher(
  tier: "guest" | "tutor-account",
  alias = "",
): { sql: string; values: [string] } {
  const prefix = alias ? `${alias}.` : "";
  return {
    sql: `${prefix}quota_tier = ?`,
    values: [tier],
  };
}

export type TierQuotaPolicy = {
  tier: "guest" | "tutor-account";
  r2Prefix: "guest-chat" | "tutor-chat";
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

export type QuotaLockScope =
  | "quota:tutor-account"
  | "quota:guest-chat"
  | "quota:guest-steps";

export function quotaLockScopeForTier(
  tier: "guest" | "tutor-account",
): "quota:guest-chat" | "quota:tutor-account" {
  return tier === "guest" ? "quota:guest-chat" : "quota:tutor-account";
}

// study_batch acquires pg_advisory_xact_lock(hashtextextended(scopeKey, 0)) for
// each domain lock key in deterministic sorted order, serializing quota
// check+write batches only within their own domain.
export function guestQuotaLock(scopeKey: QuotaLockScope): BatchLock {
  return { lockKey: scopeKey };
}

export function quotaBatchGate(statement: Statement): BatchGate {
  return { gate: statement };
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

export function transcriptCharsSql(
  ownerPredicate: string,
  ownerValues: readonly unknown[],
  excludeMessageId: string | undefined,
  args: unknown[],
) {
  const predicate = `(${ownerPredicate})`;
  const exclude = excludeMessageId ? " AND m.id<>?" : "";
  const messages =
    `(SELECT COALESCE(SUM(length(m.text)+length(m.payload)+length(COALESCE(m.citations,''))+length(COALESCE(m.usage,''))),0) FROM chat_messages m ` +
    `JOIN chat_threads t ON t.id=m.thread_id WHERE ${predicate}${exclude})`;
  args.push(...ownerValues);
  if (excludeMessageId) args.push(excludeMessageId);
  const reasoning =
    `(SELECT COALESCE(SUM(length(r.content)+length(r.summary)),0) ` +
    `FROM chat_message_reasoning r JOIN chat_messages m ON m.id=r.message_id ` +
    `JOIN chat_threads t ON t.id=m.thread_id WHERE ${predicate}${exclude})`;
  args.push(...ownerValues);
  if (excludeMessageId) args.push(excludeMessageId);
  const runs =
    `(SELECT COALESCE(SUM(length(cr.payload)),0) FROM chat_runs cr ` +
    `JOIN chat_threads t ON t.id=cr.thread_id WHERE ${predicate})`;
  args.push(...ownerValues);
  const quizzes =
    `(SELECT COALESCE(SUM(length(q.payload)),0) FROM chat_quizzes q ` +
    `JOIN chat_threads t ON t.id=q.thread_id WHERE ${predicate})`;
  args.push(...ownerValues);
  const excludeVector = excludeMessageId ? " AND v.message_id<>?" : "";
  const vectors =
    `(SELECT COALESCE(SUM(COALESCE(octet_length(v.values_bin),1024)),0) ` +
    `FROM chat_history_vectors v JOIN chat_threads t ON t.id=v.thread_id WHERE ${predicate}${excludeVector})`;
  args.push(...ownerValues);
  if (excludeMessageId) args.push(excludeMessageId);
  return `(${messages}+${reasoning}+${runs}+${quizzes}+${vectors})`;
}

export function beginRunQuotaSql(
  tier: "guest" | "tutor-account",
  owner: string,
  incomingMessages: number,
  incomingChars: number,
): QuotaSql {
  const policy = quotaPolicyForTier(tier)!;
  const ownerMatch = ownerMatcherForTier(tier, owner, "t");
  const globalMatch = tierMatcher(tier, "t");
  const args: unknown[] = [];
  const clauses: string[] = [];
  clauses.push(
    `(SELECT COUNT(*) FROM chat_messages m JOIN chat_threads t ON t.id=m.thread_id WHERE ${ownerMatch.sql})+?<=?`,
  );
  args.push(...ownerMatch.values, incomingMessages, policy.maxMessages);
  clauses.push(
    `(${transcriptCharsSql(ownerMatch.sql, ownerMatch.values, undefined, args)})+?<=?`,
  );
  args.push(incomingChars, policy.maxTranscriptChars);
  clauses.push(
    `(SELECT COUNT(*) FROM chat_messages m JOIN chat_threads t ON t.id=m.thread_id WHERE ${globalMatch.sql})+?<=?`,
  );
  args.push(...globalMatch.values, incomingMessages, policy.maxGlobalMessages);
  clauses.push(
    `(${transcriptCharsSql(globalMatch.sql, globalMatch.values, undefined, args)})+?<=?`,
  );
  args.push(incomingChars, policy.maxGlobalTranscriptChars);
  return { sql: clauses.join(" AND "), args };
}

export function saveRunQuotaSql(
  tier: "guest" | "tutor-account",
  owner: string,
  incomingChars: number,
  excludeMessageId: string,
): QuotaSql {
  const policy = quotaPolicyForTier(tier)!;
  const ownerMatch = ownerMatcherForTier(tier, owner, "t");
  const globalMatch = tierMatcher(tier, "t");
  const args: unknown[] = [];
  const clauses: string[] = [];
  clauses.push(
    `(${transcriptCharsSql(ownerMatch.sql, ownerMatch.values, excludeMessageId, args)})+?<=?`,
  );
  args.push(incomingChars, policy.maxTranscriptChars);
  clauses.push(
    `(${transcriptCharsSql(globalMatch.sql, globalMatch.values, excludeMessageId, args)})+?<=?`,
  );
  args.push(incomingChars, policy.maxGlobalTranscriptChars);
  return { sql: clauses.join(" AND "), args };
}
