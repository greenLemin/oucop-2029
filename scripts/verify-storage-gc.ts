import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { courses, findCourse } from "../lib/finals/catalog";
import courseStatus from "../lib/finals/course-status.json";
import {
  ACCOUNT_HISTORY_VECTOR_RETENTION_MS,
  activeFinalsSnapshotKey,
  aiCallsCutoffDay,
  ALL_R2_GC_PREFIXES,
  buildActiveFinalsPdfAllowlist,
  CATALOG_LOADER_SUBREQUESTS,
  CHAT_ATTACHMENT_R2_PREFIXES,
  CHAT_RUN_LEASE_MS,
  CHAT_UPLOAD_LEASE_MS,
  CORPUS_SNAPSHOT_RETENTION_GRACE_MS,
  COURSE_REVISION_LOADER_SUBREQUESTS,
  FINALS_R2_PREFIX,
  GUEST_CHAT_TTL_MS,
  GUEST_STEPS_R2_PREFIX,
  isCorpusSnapshotKey,
  DAILY_CRON,
  DEFAULT_STORAGE_GC_LIMITS,
  HOURLY_CRON,
  isDryRunEnabled,
  isInvalidCursorError,
  orderedChatPrefixes,
  SAFE_SUBREQUEST_BUDGET,
  STEP_SUBREQUEST_CAPS,
  reconcileChatAttachmentsR2,
  reconcileFinalsR2,
  reconcileGuestStepsR2,
  REPORT_RETENTION_GRACE_MS,
  UNREVIEWED_REPORT_RETENTION_MS,
  resolveGcMode,
  runStorageGc,
  StorageGcBudget,
  sweepAbandonedChatUploads,
  sweepExpiredGuestChats,
  sweepResolvedReportArtifacts,
  sweepStaleChatHistoryVectors,
  type CatalogDocumentLoader,
  type StorageGcBucket,
  type StorageGcBatchItem,
  type StorageGcBatchLock,
  type StorageGcCursorRow,
  type StorageGcDb,
  type StorageGcLogger,
  type StorageGcR2ListOptions,
  type StorageGcSummary,
  type StudyPreparedStatement,
  type StudyStatementResult,
  type SweepExpiredAiAdmissionsParams,
  type SweepExpiredAiAdmissionsRpcResult,
} from "../lib/storage-gc";
import {
  decodeUploadLeaseToken,
  encodeUploadLeaseToken,
  uploadLeaseObjectKey,
} from "../lib/chat/upload-lease";

type AiAdmissionRow = { call_id: string; scope_key: string; window_start: number; expires_at: number };
type AiActiveRow = { call_id: string; scope_key: string; expires_at: number };
type AiRateCounterRow = { scope_key: string; window_start: number; count: number; expires_at: number };
type AiActiveCounterRow = { scope_key: string; active_count: number; updated_at: number };
type AiCallRow = { id: string; user_id: string; day: string; pool: string };
type GuestStepRow = {
  session_hash: string;
  build_id: string;
  step_id: string;
  result_key: string | null;
  expires_at: number;
};
type ChatAttachmentRow = {
  id: string;
  thread_id: string;
  user_id: string;
  object_key: string | null;
  status: string;
  created_at: number;
};
type ChatAttachmentChunkRow = { id: string; attachment_id: string; ordinal: number; content: string };
type ChatUploadSessionRow = {
  attachment_id: string;
  upload_id: string;
  state: string;
  created_at: number;
  lease_token: string | null;
  lease_at: number | null;
};
type ChatUploadPartRow = { attachment_id: string; part_number: number; etag: string };
type ChatVectorShardRow = { attachment_id: string; model: string; ordinal: number; object_key: string };
type ChatThreadRow = {
  id: string;
  owner_id: string;
  updated_at: number;
  active_run_id: string | null;
  thread_skill_ids: string;
};
type ChatMessageRow = { id: string; thread_id: string; status: string };
type ChatRunRow = {
  id: string;
  thread_id: string;
  owner_id: string;
  assistant_id: string;
  status: string;
  updated_at: number;
};
type ChatMessageReasoningRow = { message_id: string };
type ChatQuizRow = { id: string; thread_id: string };
type ChatQuizAttemptRow = { id: string; quiz_id: string };
type ChatCheckpointRow = { id: string; thread_id: string };
type ChatHistoryVectorRow = { message_id: string; thread_id: string };
type ChatSkillRow = { id: string; owner_id: string; updated_at: number };
type QuestionReportRow = { id: string; status: string; updated_at: number; detail?: string | null };
type ReportSnapshotRow = { report_id: string; item: string };
type ReportProposalRow = { report_id: string; proposal: string; created_at: number };

const PROTECTED_TABLES = [
  "finals_attempts",
  "attempts",
  "guided_sessions",
  "finals_study_items",
  "finals_review_state",
  "finals_ai_calls",
  "finals_question_corrections",
  "public.courses",
  "public.pages",
  "public.chunks",
];

class FakeStatement implements StudyPreparedStatement {
  constructor(
    private readonly db: FakeStudyDb,
    readonly sql: string,
    readonly values: unknown[] = [],
  ) {}

  bind(...args: unknown[]): this {
    return new FakeStatement(this.db, this.sql, args) as this;
  }

  async all<T = Record<string, unknown>>(): Promise<StudyStatementResult<T>> {
    return (await this.db.batch<T>([this]))[0];
  }

  async run<T = Record<string, unknown>>(): Promise<StudyStatementResult<T>> {
    return this.all<T>();
  }

  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const row = (await this.all<T>()).results[0];
    return column ? ((row as Record<string, T>)?.[column] ?? null) : (row ?? null);
  }
}

class FakeStudyDb implements StorageGcDb<FakeStatement> {
  finalsAiAdmissions: AiAdmissionRow[] = [];
  finalsAiActive: AiActiveRow[] = [];
  finalsAiRateCounters: AiRateCounterRow[] = [];
  finalsAiActiveCounters: AiActiveCounterRow[] = [
    { scope_key: "anon-global", active_count: 0, updated_at: 0 },
    { scope_key: "global", active_count: 0, updated_at: 0 },
  ];
  finalsAiCalls: AiCallRow[] = [];
  finalsGuestSteps: GuestStepRow[] = [];
  chatAttachments: ChatAttachmentRow[] = [];
  chatUploadSessions: ChatUploadSessionRow[] = [];
  chatUploadParts: ChatUploadPartRow[] = [];
  chatAttachmentChunks: ChatAttachmentChunkRow[] = [];
  chatVectorShards: ChatVectorShardRow[] = [];
  chatThreads: ChatThreadRow[] = [];
  chatMessages: ChatMessageRow[] = [];
  chatRuns: ChatRunRow[] = [];
  chatMessageReasoning: ChatMessageReasoningRow[] = [];
  chatQuizzes: ChatQuizRow[] = [];
  chatQuizAttempts: ChatQuizAttemptRow[] = [];
  chatCheckpoints: ChatCheckpointRow[] = [];
  chatHistoryVectors: ChatHistoryVectorRow[] = [];
  chatSkills: ChatSkillRow[] = [];
  finalsQuestionReports: QuestionReportRow[] = [];
  finalsReportSnapshots: ReportSnapshotRow[] = [];
  finalsReportProposals: ReportProposalRow[] = [];
  storageGcCursors = new Map<string, StorageGcCursorRow>();
  finalsAttempts: Array<{ id: string }> = [{ id: "active-attempt-1" }];
  events: string[] = [];
  sweepRpcCalls: SweepExpiredAiAdmissionsParams[] = [];
  mutations = 0;
  requests = 0;
  onGuestActiveCheck?: () => void;
  onChatR2ActiveCheck?: () => void;
  onBatch?: (items: FakeStatement[], lockKeys: string[]) => void;
  batchLockLog: string[][] = [];

  private isGlobalCounterScope(scopeKey: string): boolean {
    return scopeKey === "global" || scopeKey.startsWith("global:");
  }

  private isAnonGlobalCounterScope(scopeKey: string): boolean {
    return scopeKey === "anon-global" || scopeKey.startsWith("anon-global:");
  }

  private isCounterScope(scopeKey: string): boolean {
    return this.isGlobalCounterScope(scopeKey) || this.isAnonGlobalCounterScope(scopeKey);
  }

  sweepExpiredAiAdmissions = async (
    params: SweepExpiredAiAdmissionsParams,
  ): Promise<SweepExpiredAiAdmissionsRpcResult> => {
    this.requests += 1;
    this.sweepRpcCalls.push({ ...params });
    const batchSize = Math.max(1, Math.min(10_000, Math.floor(params.batchSize)));
    const { now, dryRun, callsCutoffDay } = params;

    if (dryRun) {
      const finalsAiAdmissions = Math.min(
        batchSize,
        this.finalsAiAdmissions.filter((r) => r.expires_at <= now).length,
      );
      const activeCounter = this.finalsAiActive.filter(
        (r) => r.expires_at <= now && this.isCounterScope(r.scope_key),
      ).length;
      const activeOther = Math.min(
        batchSize,
        this.finalsAiActive.filter(
          (r) => r.expires_at <= now && !this.isCounterScope(r.scope_key),
        ).length,
      );
      const finalsAiRateCounters = Math.min(
        batchSize,
        this.finalsAiRateCounters.filter((r) => r.expires_at <= now).length,
      );
      const finalsAiCalls = Math.min(
        batchSize,
        this.finalsAiCalls.filter((r) => r.day < callsCutoffDay).length,
      );
      return {
        finalsAiAdmissions,
        finalsAiActive: activeCounter + activeOther,
        finalsAiRateCounters,
        finalsAiCalls,
        hasMore: false,
      };
    }

    // Lock counter rows in alphabetical order ('anon-global', then 'global')
    // and delete all expired counter-scoped leases in full before reconciling.
    const beforeCounterActive = this.finalsAiActive.length;
    this.finalsAiActive = this.finalsAiActive.filter(
      (r) => !(r.expires_at <= now && this.isCounterScope(r.scope_key)),
    );
    const deletedCounterActive = beforeCounterActive - this.finalsAiActive.length;
    if (deletedCounterActive > 0) this.mutations += deletedCounterActive;

    const liveAnonGlobal = this.finalsAiActive.filter(
      (r) => r.expires_at > now && this.isAnonGlobalCounterScope(r.scope_key),
    ).length;
    const liveGlobal = this.finalsAiActive.filter(
      (r) => r.expires_at > now && this.isGlobalCounterScope(r.scope_key),
    ).length;
    for (const counter of this.finalsAiActiveCounters) {
      const target = counter.scope_key === "anon-global" ? liveAnonGlobal : liveGlobal;
      if (counter.active_count !== target || deletedCounterActive > 0) {
        counter.active_count = target;
        counter.updated_at = now;
        this.mutations += 1;
      }
    }

    // Bounded batch deletes for non-counter active, legacy admissions, rate counters, and calls.
    const activeOtherCandidates = this.finalsAiActive
      .filter((r) => r.expires_at <= now && !this.isCounterScope(r.scope_key))
      .sort((a, b) => a.expires_at - b.expires_at)
      .slice(0, batchSize);
    const activeOtherKeys = new Set(activeOtherCandidates.map((r) => `${r.call_id}\0${r.scope_key}`));
    const beforeOtherActive = this.finalsAiActive.length;
    this.finalsAiActive = this.finalsAiActive.filter(
      (r) => !activeOtherKeys.has(`${r.call_id}\0${r.scope_key}`),
    );
    const deletedOtherActive = beforeOtherActive - this.finalsAiActive.length;
    if (deletedOtherActive > 0) this.mutations += deletedOtherActive;

    const admissionCandidates = this.finalsAiAdmissions
      .filter((r) => r.expires_at <= now)
      .sort((a, b) => a.expires_at - b.expires_at)
      .slice(0, batchSize);
    const admissionKeys = new Set(admissionCandidates.map((r) => `${r.call_id}\0${r.scope_key}`));
    const beforeAdmissions = this.finalsAiAdmissions.length;
    this.finalsAiAdmissions = this.finalsAiAdmissions.filter(
      (r) => !admissionKeys.has(`${r.call_id}\0${r.scope_key}`),
    );
    const deletedAdmissions = beforeAdmissions - this.finalsAiAdmissions.length;
    if (deletedAdmissions > 0) this.mutations += deletedAdmissions;

    const rateCandidates = this.finalsAiRateCounters
      .filter((r) => r.expires_at <= now)
      .sort((a, b) => a.expires_at - b.expires_at)
      .slice(0, batchSize);
    const rateKeys = new Set(rateCandidates.map((r) => `${r.scope_key}\0${r.window_start}`));
    const beforeRates = this.finalsAiRateCounters.length;
    this.finalsAiRateCounters = this.finalsAiRateCounters.filter(
      (r) => !rateKeys.has(`${r.scope_key}\0${r.window_start}`),
    );
    const deletedRates = beforeRates - this.finalsAiRateCounters.length;
    if (deletedRates > 0) this.mutations += deletedRates;

    const callCandidates = this.finalsAiCalls
      .filter((r) => r.day < callsCutoffDay)
      .sort((a, b) => a.day.localeCompare(b.day))
      .slice(0, batchSize);
    const callIds = new Set(callCandidates.map((r) => r.id));
    const beforeCalls = this.finalsAiCalls.length;
    this.finalsAiCalls = this.finalsAiCalls.filter((r) => !callIds.has(r.id));
    const deletedCalls = beforeCalls - this.finalsAiCalls.length;
    if (deletedCalls > 0) this.mutations += deletedCalls;

    return {
      finalsAiAdmissions: deletedAdmissions,
      finalsAiActive: deletedCounterActive + deletedOtherActive,
      finalsAiRateCounters: deletedRates,
      finalsAiCalls: deletedCalls,
      hasMore:
        deletedAdmissions >= batchSize ||
        deletedOtherActive >= batchSize ||
        deletedRates >= batchSize ||
        deletedCalls >= batchSize,
    };
  };

  prepare(sql: string): FakeStatement {
    return new FakeStatement(this, sql);
  }

  async batch<T = Record<string, unknown>>(
    items: StorageGcBatchItem<FakeStatement>[],
  ): Promise<StudyStatementResult<T>[]> {
    const isBatchLock = (
      item: StorageGcBatchItem<FakeStatement>,
    ): item is StorageGcBatchLock => "lockKey" in item && typeof item.lockKey === "string";
    const statements: FakeStatement[] = [];
    const lockKeys: string[] = [];
    for (const item of items) {
      if (isBatchLock(item)) {
        lockKeys.push(item.lockKey);
      } else {
        statements.push(item);
      }
    }
    assert.ok(statements.length <= 500, "study_batch limit <= 500 statements");
    this.batchLockLog.push(lockKeys);
    this.onBatch?.(statements, lockKeys);
    this.requests += 1;
    return items.map((item) => {
      if (isBatchLock(item)) {
        return { results: [] as T[], meta: { changes: 0 }, success: true };
      }
      return this.execute(item) as StudyStatementResult<T>;
    });
  }

  private validateStudyBatchSql(sql: string) {
    const trimmed = sql.trim();
    assert.match(
      trimmed,
      /^(select|insert into|update|delete from|with)\s/i,
      `Invalid study_batch SQL start: ${trimmed}`,
    );
    assert.ok(!/(;|--|\/\*)/.test(trimmed), `Forbidden token in study_batch SQL: ${trimmed}`);
    assert.match(
      trimmed,
      /\b(finals_[a-z_]+|chat_[a-z_]+|storage_gc_[a-z_]+)\b/i,
      `study_batch SQL must reference finals_*, chat_*, or storage_gc_* table: ${trimmed}`,
    );
    for (const table of PROTECTED_TABLES) {
      const pattern = new RegExp(`\\b${table.replace(".", "\\.")}\\b`, "i");
      assert.ok(!pattern.test(trimmed), `GC must never touch protected table ${table}: ${trimmed}`);
    }
  }

  private execute(stmt: FakeStatement): StudyStatementResult<Record<string, unknown>> {
    this.validateStudyBatchSql(stmt.sql);
    const sql = stmt.sql.replace(/\s+/g, " ").trim();
    const args = stmt.values;

    // 1. finals_ai_admissions
    if (sql === "SELECT COUNT(*) AS count FROM (SELECT 1 FROM finals_ai_admissions WHERE expires_at <= ? LIMIT ?) AS limited") {
      const [now, limit] = args as [number, number];
      const count = Math.min(limit, this.finalsAiAdmissions.filter((r) => r.expires_at <= now).length);
      return { results: [{ count }], meta: { changes: 1 }, success: true };
    }
    if (sql.startsWith("DELETE FROM finals_ai_admissions WHERE (call_id, scope_key) IN")) {
      const [now, limit] = args as [number, number];
      const candidates = this.finalsAiAdmissions
        .filter((r) => r.expires_at <= now)
        .sort((a, b) => a.expires_at - b.expires_at)
        .slice(0, limit);
      const keys = new Set(candidates.map((r) => `${r.call_id}\0${r.scope_key}`));
      const before = this.finalsAiAdmissions.length;
      this.finalsAiAdmissions = this.finalsAiAdmissions.filter((r) => !keys.has(`${r.call_id}\0${r.scope_key}`));
      const changes = before - this.finalsAiAdmissions.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }

    // 2. finals_ai_active
    if (sql === "SELECT COUNT(*) AS count FROM (SELECT 1 FROM finals_ai_active WHERE expires_at <= ? LIMIT ?) AS limited") {
      const [now, limit] = args as [number, number];
      const count = Math.min(limit, this.finalsAiActive.filter((r) => r.expires_at <= now).length);
      return { results: [{ count }], meta: { changes: 1 }, success: true };
    }
    if (sql.startsWith("DELETE FROM finals_ai_active WHERE (call_id, scope_key) IN")) {
      const [now, limit] = args as [number, number];
      const candidates = this.finalsAiActive
        .filter((r) => r.expires_at <= now)
        .sort((a, b) => a.expires_at - b.expires_at)
        .slice(0, limit);
      const keys = new Set(candidates.map((r) => `${r.call_id}\0${r.scope_key}`));
      const before = this.finalsAiActive.length;
      this.finalsAiActive = this.finalsAiActive.filter((r) => !keys.has(`${r.call_id}\0${r.scope_key}`));
      const changes = before - this.finalsAiActive.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }

    // 3. finals_guest_steps
    if (sql.startsWith("SELECT session_hash, build_id, step_id, result_key FROM finals_guest_steps WHERE expires_at <= ?")) {
      const [now, limit] = args as [number, number];
      const rows = this.finalsGuestSteps
        .filter((r) => r.expires_at <= now)
        .sort(
          (a, b) =>
            a.expires_at - b.expires_at ||
            a.session_hash.localeCompare(b.session_hash) ||
            a.build_id.localeCompare(b.build_id) ||
            a.step_id.localeCompare(b.step_id),
        )
        .slice(0, limit)
        .map((r) => ({ ...r }));
      return { results: rows, meta: { changes: rows.length }, success: true };
    }
    if (sql.startsWith("DELETE FROM finals_guest_steps WHERE session_hash = ? AND build_id = ? AND step_id = ? AND expires_at <= ? AND COALESCE(result_key, '') = ?")) {
      const [sessionHash, buildId, stepId, now, expectedKey] = args as [string, string, string, number, string];
      const before = this.finalsGuestSteps.length;
      this.finalsGuestSteps = this.finalsGuestSteps.filter(
        (r) =>
          !(
            r.session_hash === sessionHash &&
            r.build_id === buildId &&
            r.step_id === stepId &&
            r.expires_at <= now &&
            (r.result_key ?? "") === expectedKey
          ),
      );
      const changes = before - this.finalsGuestSteps.length;
      if (changes > 0) {
        this.mutations += changes;
        this.events.push(`db:delete:finals_guest_steps:${sessionHash}/${buildId}/${stepId}`);
      }
      return { results: [], meta: { changes }, success: true };
    }
    if (sql.startsWith("SELECT result_key FROM finals_guest_steps WHERE result_key IN (")) {
      this.onGuestActiveCheck?.();
      const now = args[args.length - 1] as number;
      const keys = new Set(args.slice(0, -1) as string[]);
      const rows = this.finalsGuestSteps
        .filter((r) => r.result_key !== null && keys.has(r.result_key) && r.expires_at > now)
        .map((r) => ({ result_key: r.result_key }));
      return { results: rows, meta: { changes: rows.length }, success: true };
    }

    // 4. Abandoned chat uploads
    if (sql.startsWith("SELECT s.attachment_id, s.upload_id, s.state, s.created_at, s.lease_at, a.object_key, a.status AS attachment_status")) {
      const [c1, c2, c3, c4, limit] = args as [number, number, number, number, number];
      const rows = this.chatUploadSessions
        .map((s) => ({ s, a: this.chatAttachments.find((att) => att.id === s.attachment_id) ?? null }))
        .filter(({ s, a }) => {
          const attOk = a === null || (a.status === "uploading" && a.created_at < c1);
          const sessionOk =
            (s.state === "open" && s.created_at < c2) ||
            (["part", "completing", "deleting"].includes(s.state) &&
              (s.lease_at === null || s.lease_at < c3) &&
              s.created_at < c4);
          return attOk && sessionOk;
        })
        .sort((x, y) => x.s.created_at - y.s.created_at || x.s.attachment_id.localeCompare(y.s.attachment_id))
        .slice(0, limit)
        .map(({ s, a }) => ({
          attachment_id: s.attachment_id,
          upload_id: s.upload_id,
          state: s.state,
          created_at: s.created_at,
          lease_at: s.lease_at,
          object_key: a?.object_key ?? null,
          attachment_status: a?.status ?? null,
          lease_token: s.lease_token,
        }));
      return { results: rows, meta: { changes: rows.length }, success: true };
    }
    if (sql.startsWith("UPDATE chat_upload_sessions SET state = 'deleting', lease_token = ?, lease_at = ? WHERE attachment_id = ? AND (")) {
      const [token, now, attachmentId, c1, c2, c3] = args as [string, number, string, number, number, number];
      const row = this.chatUploadSessions.find((s) => s.attachment_id === attachmentId);
      if (row) {
        const eligible =
          (row.state === "open" && row.created_at < c1) ||
          (["part", "completing", "deleting"].includes(row.state) &&
            (row.lease_at === null || row.lease_at < c2) &&
            row.created_at < c3);
        if (eligible) {
          row.state = "deleting";
          row.lease_token = token;
          row.lease_at = now;
          this.mutations += 1;
          this.events.push(`db:lease:deleting:${row.attachment_id}`);
          return { results: [{ attachment_id: row.attachment_id }], meta: { changes: 1 }, success: true };
        }
      }
      return { results: [], meta: { changes: 0 }, success: true };
    }
    if (sql === "UPDATE chat_upload_sessions SET state = 'open', lease_token = NULL, lease_at = NULL WHERE attachment_id = ? AND lease_token = ?") {
      const [attachmentId, token] = args as [string, string];
      const row = this.chatUploadSessions.find((s) => s.attachment_id === attachmentId && s.lease_token === token);
      if (row) {
        row.state = "open";
        row.lease_token = null;
        row.lease_at = null;
        this.mutations += 1;
        return { results: [], meta: { changes: 1 }, success: true };
      }
      return { results: [], meta: { changes: 0 }, success: true };
    }
    if (sql === "UPDATE chat_upload_sessions SET state = 'deleting', lease_token = ?, lease_at = ? WHERE attachment_id = ? AND lease_token = ?") {
      const [leaseToken, leaseAt, attachmentId, token] = args as [string, number, string, string];
      const row = this.chatUploadSessions.find((s) => s.attachment_id === attachmentId && s.lease_token === token);
      if (row) {
        row.state = "deleting";
        row.lease_token = leaseToken;
        row.lease_at = leaseAt;
        this.mutations += 1;
        return { results: [], meta: { changes: 1 }, success: true };
      }
      return { results: [], meta: { changes: 0 }, success: true };
    }
    if (sql === "DELETE FROM chat_upload_parts WHERE attachment_id = ?") {
      const [attachmentId] = args as [string];
      const before = this.chatUploadParts.length;
      this.chatUploadParts = this.chatUploadParts.filter((p) => p.attachment_id !== attachmentId);
      const changes = before - this.chatUploadParts.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql === "DELETE FROM chat_upload_sessions WHERE attachment_id = ? AND lease_token = ?") {
      const [attachmentId, token] = args as [string, string];
      const before = this.chatUploadSessions.length;
      this.chatUploadSessions = this.chatUploadSessions.filter(
        (s) => !(s.attachment_id === attachmentId && s.lease_token === token),
      );
      const changes = before - this.chatUploadSessions.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql === "DELETE FROM chat_upload_sessions WHERE attachment_id = ?") {
      const [attachmentId] = args as [string];
      const before = this.chatUploadSessions.length;
      this.chatUploadSessions = this.chatUploadSessions.filter((s) => s.attachment_id !== attachmentId);
      const changes = before - this.chatUploadSessions.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql === "DELETE FROM chat_attachments WHERE id = ? AND status = 'uploading' AND created_at < ?") {
      const [id, cutoff] = args as [string, number];
      const before = this.chatAttachments.length;
      this.chatAttachments = this.chatAttachments.filter(
        (a) => !(a.id === id && a.status === "uploading" && a.created_at < cutoff),
      );
      const changes = before - this.chatAttachments.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql === "DELETE FROM chat_attachment_chunks WHERE attachment_id = ?") {
      const [attachmentId] = args as [string];
      const before = this.chatAttachmentChunks.length;
      this.chatAttachmentChunks = this.chatAttachmentChunks.filter((c) => c.attachment_id !== attachmentId);
      const changes = before - this.chatAttachmentChunks.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql === "DELETE FROM chat_vector_shards WHERE attachment_id = ?") {
      const [attachmentId] = args as [string];
      const before = this.chatVectorShards.length;
      this.chatVectorShards = this.chatVectorShards.filter((v) => v.attachment_id !== attachmentId);
      const changes = before - this.chatVectorShards.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql.startsWith("SELECT object_key FROM chat_attachments WHERE object_key IN (")) {
      this.onChatR2ActiveCheck?.();
      const keys = new Set(args as string[]);
      const rows = this.chatAttachments
        .filter((a) => a.object_key !== null && keys.has(a.object_key))
        .map((a) => ({ object_key: a.object_key }));
      return { results: rows, meta: { changes: rows.length }, success: true };
    }
    if (sql.startsWith("SELECT object_key FROM chat_vector_shards WHERE object_key IN (")) {
      const keys = new Set(args as string[]);
      const rows = this.chatVectorShards
        .filter((v) => keys.has(v.object_key))
        .map((v) => ({ object_key: v.object_key }));
      return { results: rows, meta: { changes: rows.length }, success: true };
    }
    if (sql.startsWith("SELECT attachment_id, object_key FROM chat_vector_shards WHERE attachment_id IN (")) {
      const ids = new Set(args as string[]);
      const rows = this.chatVectorShards
        .filter((v) => ids.has(v.attachment_id))
        .map((v) => ({ attachment_id: v.attachment_id, object_key: v.object_key }));
      return { results: rows, meta: { changes: rows.length }, success: true };
    }
    if (sql.startsWith("SELECT a.id, a.object_key FROM chat_attachments a LEFT JOIN chat_upload_sessions s")) {
      const [cutoff, limit] = args as [number, number];
      const sessionIds = new Set(this.chatUploadSessions.map((s) => s.attachment_id));
      const rows = this.chatAttachments
        .filter((a) => a.status === "uploading" && a.created_at < cutoff && !sessionIds.has(a.id))
        .sort((x, y) => x.created_at - y.created_at || x.id.localeCompare(y.id))
        .slice(0, limit)
        .map((a) => ({ id: a.id, object_key: a.object_key }));
      return { results: rows, meta: { changes: rows.length }, success: true };
    }

    // 5. Resolved & expired report snapshots, proposals, and report status expiration
    const isReportArtifactEligible = (
      r: QuestionReportRow | undefined,
      resolvedCutoff: number,
      unreviewedCutoff: number,
    ): boolean => {
      if (!r) return false;
      const terminal = new Set(["corrected", "no_change", "rolled_back"]);
      if (terminal.has(r.status) && r.updated_at < resolvedCutoff) return true;
      if (r.status === "needs_owner" && r.updated_at < unreviewedCutoff) return true;
      if (r.status === "expired") return true;
      return false;
    };
    if (sql.startsWith("SELECT COUNT(*) AS count FROM ( SELECT s.report_id FROM finals_report_snapshots s")) {
      const [resolvedCutoff, unreviewedCutoff, limit] = args as [number, number, number];
      const reportMap = new Map(this.finalsQuestionReports.map((r) => [r.id, r]));
      const count = Math.min(
        limit,
        this.finalsReportSnapshots.filter((s) =>
          isReportArtifactEligible(reportMap.get(s.report_id), resolvedCutoff, unreviewedCutoff),
        ).length,
      );
      return { results: [{ count }], meta: { changes: 1 }, success: true };
    }
    if (sql.startsWith("SELECT COUNT(*) AS count FROM ( SELECT p.report_id FROM finals_report_proposals p")) {
      const [resolvedCutoff, unreviewedCutoff, limit] = args as [number, number, number];
      const reportMap = new Map(this.finalsQuestionReports.map((r) => [r.id, r]));
      const count = Math.min(
        limit,
        this.finalsReportProposals.filter((p) =>
          isReportArtifactEligible(reportMap.get(p.report_id), resolvedCutoff, unreviewedCutoff),
        ).length,
      );
      return { results: [{ count }], meta: { changes: 1 }, success: true };
    }
    if (sql.startsWith("SELECT COUNT(*) AS count FROM ( SELECT r.id FROM finals_question_reports r WHERE r.status = 'needs_owner'")) {
      const [unreviewedCutoff, limit] = args as [number, number];
      const count = Math.min(
        limit,
        this.finalsQuestionReports.filter(
          (r) => r.status === "needs_owner" && r.updated_at < unreviewedCutoff,
        ).length,
      );
      return { results: [{ count }], meta: { changes: 1 }, success: true };
    }
    if (sql.startsWith("DELETE FROM finals_report_snapshots WHERE report_id IN")) {
      const [resolvedCutoff, unreviewedCutoff, limit] = args as [number, number, number];
      const reportMap = new Map(this.finalsQuestionReports.map((r) => [r.id, r]));
      const ids = new Set(
        this.finalsReportSnapshots
          .filter((s) =>
            isReportArtifactEligible(reportMap.get(s.report_id), resolvedCutoff, unreviewedCutoff),
          )
          .sort((a, b) => (reportMap.get(a.report_id)!.updated_at - reportMap.get(b.report_id)!.updated_at) || a.report_id.localeCompare(b.report_id))
          .slice(0, limit)
          .map((s) => s.report_id),
      );
      const before = this.finalsReportSnapshots.length;
      this.finalsReportSnapshots = this.finalsReportSnapshots.filter((s) => !ids.has(s.report_id));
      const changes = before - this.finalsReportSnapshots.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql.startsWith("DELETE FROM finals_report_proposals WHERE report_id IN")) {
      const [resolvedCutoff, unreviewedCutoff, limit] = args as [number, number, number];
      const reportMap = new Map(this.finalsQuestionReports.map((r) => [r.id, r]));
      const ids = new Set(
        this.finalsReportProposals
          .filter((p) =>
            isReportArtifactEligible(reportMap.get(p.report_id), resolvedCutoff, unreviewedCutoff),
          )
          .sort((a, b) => (reportMap.get(a.report_id)!.updated_at - reportMap.get(b.report_id)!.updated_at) || a.report_id.localeCompare(b.report_id))
          .slice(0, limit)
          .map((p) => p.report_id),
      );
      const before = this.finalsReportProposals.length;
      this.finalsReportProposals = this.finalsReportProposals.filter((p) => !ids.has(p.report_id));
      const changes = before - this.finalsReportProposals.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql.startsWith("UPDATE finals_question_reports SET status = 'expired'")) {
      const [nowTs, unreviewedCutoff, limit] = args as [number, number, number];
      const targets = this.finalsQuestionReports
        .filter((r) => r.status === "needs_owner" && r.updated_at < unreviewedCutoff)
        .sort((a, b) => a.updated_at - b.updated_at || a.id.localeCompare(b.id))
        .slice(0, limit);
      for (const r of targets) {
        r.status = "expired";
        r.detail = "Expired after retention window without owner review.";
        r.updated_at = nowTs;
      }
      if (targets.length > 0) this.mutations += targets.length;
      return { results: [], meta: { changes: targets.length }, success: true };
    }

    // 5a. Stale chat history vectors on inactive threads or orphaned threads
    if (sql.startsWith("SELECT COUNT(*) AS count FROM ( SELECT v.message_id FROM chat_history_vectors v")) {
      const [cutoff, limit] = args as [number, number];
      const threadMap = new Map(this.chatThreads.map((t) => [t.id, t]));
      const count = Math.min(
        limit,
        this.chatHistoryVectors.filter((v) => {
          const t = threadMap.get(v.thread_id);
          return !t || (t.updated_at < cutoff && t.active_run_id === null);
        }).length,
      );
      return { results: [{ count }], meta: { changes: 1 }, success: true };
    }
    if (sql.startsWith("DELETE FROM chat_history_vectors WHERE message_id IN")) {
      const [cutoff, limit] = args as [number, number];
      const threadMap = new Map(this.chatThreads.map((t) => [t.id, t]));
      const ids = new Set(
        this.chatHistoryVectors
          .filter((v) => {
            const t = threadMap.get(v.thread_id);
            return !t || (t.updated_at < cutoff && t.active_run_id === null);
          })
          .sort((a, b) => {
            const ta = threadMap.get(a.thread_id)?.updated_at ?? 0;
            const tb = threadMap.get(b.thread_id)?.updated_at ?? 0;
            return ta - tb || a.message_id.localeCompare(b.message_id);
          })
          .slice(0, limit)
          .map((v) => v.message_id),
      );
      const before = this.chatHistoryVectors.length;
      this.chatHistoryVectors = this.chatHistoryVectors.filter((v) => !ids.has(v.message_id));
      const changes = before - this.chatHistoryVectors.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }

    // 5b. Expired guest chats & skills
    const matchesLike = (value: string, pattern: string): boolean => {
      const regex = new RegExp(
        "^" +
          pattern
            .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
            .replace(/%/g, ".*")
            .replace(/_/g, ".") +
          "$",
      );
      return regex.test(value);
    };
    const hasActiveUpload = (threadId: string, uploadLeaseCutoff: number): boolean =>
      this.chatAttachments.some((a) => {
        if (a.thread_id !== threadId || a.status !== "uploading") return false;
        const s = this.chatUploadSessions.find((row) => row.attachment_id === a.id);
        if (!s) return a.created_at >= uploadLeaseCutoff;
        return !["open", "complete"].includes(s.state) && (s.lease_at ?? -1) >= uploadLeaseCutoff;
      });
    if (sql.startsWith("SELECT t.id, t.owner_id FROM chat_threads t WHERE t.owner_id LIKE ?")) {
      const [ownerLike, cutoff, runLeaseCutoff, uploadCutoff1, uploadCutoff2, limit] = args as [
        string,
        number,
        number,
        number,
        number,
        number,
      ];
      void uploadCutoff2;
      const rows = this.chatThreads
        .filter((t) => {
          if (!matchesLike(t.owner_id, ownerLike) || !(t.updated_at < cutoff)) return false;
          const runOk =
            t.active_run_id === null ||
            t.active_run_id === "deleting" ||
            !this.chatRuns.some(
              (r) =>
                r.id === t.active_run_id &&
                r.thread_id === t.id &&
                (r.status === "running" || r.status === "cancelling") &&
                r.updated_at >= runLeaseCutoff,
            );
          if (!runOk) return false;
          return !hasActiveUpload(t.id, uploadCutoff1);
        })
        .sort((a, b) => a.updated_at - b.updated_at || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map((t) => ({ id: t.id, owner_id: t.owner_id }));
      return { results: rows, meta: { changes: rows.length }, success: true };
    }
    if (sql.startsWith("SELECT COUNT(*) AS count FROM chat_skills WHERE owner_id LIKE ?")) {
      const [ownerLike, cutoff] = args as [string, number];
      const count = this.chatSkills.filter(
        (skill) =>
          matchesLike(skill.owner_id, ownerLike) &&
          skill.updated_at < cutoff &&
          !this.chatThreads.some(
            (t) => t.owner_id === skill.owner_id && t.thread_skill_ids.includes(skill.id),
          ),
      ).length;
      return { results: [{ count }], meta: { changes: 1 }, success: true };
    }
    if (sql.startsWith("SELECT COUNT(*) AS count FROM chat_attachments WHERE thread_id IN (")) {
      const ids = new Set(args as string[]);
      const count = this.chatAttachments.filter((a) => ids.has(a.thread_id)).length;
      return { results: [{ count }], meta: { changes: 1 }, success: true };
    }
    if (sql.startsWith("SELECT COUNT(*) AS count FROM chat_upload_sessions s JOIN chat_attachments a ON a.id = s.attachment_id WHERE a.thread_id IN (")) {
      const ids = new Set(args as string[]);
      const attIds = new Set(this.chatAttachments.filter((a) => ids.has(a.thread_id)).map((a) => a.id));
      const count = this.chatUploadSessions.filter(
        (s) => attIds.has(s.attachment_id) && s.state !== "complete",
      ).length;
      return { results: [{ count }], meta: { changes: 1 }, success: true };
    }
    if (sql === "SELECT id, owner_id FROM chat_threads WHERE owner_id LIKE ? AND updated_at < ? ORDER BY updated_at ASC, id ASC LIMIT ?") {
      const [ownerLike, cutoff, limit] = args as [string, number, number];
      const rows = this.chatThreads
        .filter((t) => matchesLike(t.owner_id, ownerLike) && t.updated_at < cutoff)
        .sort((a, b) => a.updated_at - b.updated_at || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map((t) => ({ id: t.id, owner_id: t.owner_id }));
      return { results: rows, meta: { changes: rows.length }, success: true };
    }
    if (sql.startsWith("UPDATE chat_messages SET status = 'interrupted' WHERE thread_id = ?")) {
      const [threadId, ownerId, threadId2, runLeaseCutoff] = args as [string, string, string, number];
      const staleAssistantIds = new Set(
        this.chatRuns
          .filter(
            (r) =>
              r.owner_id === ownerId &&
              r.thread_id === threadId2 &&
              (r.status === "running" || r.status === "cancelling") &&
              r.updated_at < runLeaseCutoff,
          )
          .map((r) => r.assistant_id),
      );
      let changes = 0;
      for (const m of this.chatMessages) {
        if (m.thread_id === threadId && m.status === "pending" && staleAssistantIds.has(m.id)) {
          m.status = "interrupted";
          changes += 1;
        }
      }
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql.startsWith("UPDATE chat_runs SET status = 'interrupted' WHERE thread_id = ?")) {
      const [threadId, ownerId, runLeaseCutoff] = args as [string, string, number];
      let changes = 0;
      for (const r of this.chatRuns) {
        if (
          r.thread_id === threadId &&
          r.owner_id === ownerId &&
          (r.status === "running" || r.status === "cancelling") &&
          r.updated_at < runLeaseCutoff
        ) {
          r.status = "interrupted";
          changes += 1;
        }
      }
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql.startsWith("UPDATE chat_threads SET active_run_id = NULL WHERE id = ? AND owner_id = ? AND active_run_id IN")) {
      const [id, ownerId, threadId] = args as [string, string, string];
      const finishedRunIds = new Set(
        this.chatRuns
          .filter((r) => r.thread_id === threadId && r.status !== "running" && r.status !== "cancelling")
          .map((r) => r.id),
      );
      let changes = 0;
      for (const t of this.chatThreads) {
        if (t.id === id && t.owner_id === ownerId && t.active_run_id && finishedRunIds.has(t.active_run_id)) {
          t.active_run_id = null;
          changes += 1;
        }
      }
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql.startsWith("UPDATE chat_threads SET active_run_id = 'deleting' WHERE id = ? AND owner_id = ? AND updated_at < ?")) {
      const [id, ownerId, cutoff, uploadCutoff1] = args as [string, string, number, number, number];
      const thread = this.chatThreads.find((t) => t.id === id && t.owner_id === ownerId);
      if (
        thread &&
        thread.updated_at < cutoff &&
        (thread.active_run_id === null || thread.active_run_id === "deleting") &&
        !hasActiveUpload(thread.id, uploadCutoff1)
      ) {
        thread.active_run_id = "deleting";
        this.mutations += 1;
        return { results: [{ id: thread.id, owner_id: thread.owner_id }], meta: { changes: 1 }, success: true };
      }
      return { results: [], meta: { changes: 0 }, success: true };
    }
    if (sql === "UPDATE chat_threads SET active_run_id = NULL WHERE id = ? AND owner_id = ? AND active_run_id = 'deleting'") {
      const [id, ownerId] = args as [string, string];
      const thread = this.chatThreads.find(
        (t) => t.id === id && t.owner_id === ownerId && t.active_run_id === "deleting",
      );
      if (thread) {
        thread.active_run_id = null;
        this.mutations += 1;
        return { results: [], meta: { changes: 1 }, success: true };
      }
      return { results: [], meta: { changes: 0 }, success: true };
    }
    if (sql.startsWith("SELECT object_key FROM chat_attachments WHERE thread_id = ? AND user_id = ? UNION ALL SELECT v.object_key FROM chat_vector_shards v")) {
      const [threadId, ownerId] = args as [string, string, string, string];
      const atts = this.chatAttachments.filter((a) => a.thread_id === threadId && a.user_id === ownerId);
      const attIds = new Set(atts.map((a) => a.id));
      const keys = [
        ...atts.map((a) => a.object_key).filter((k): k is string => Boolean(k)),
        ...this.chatVectorShards.filter((v) => attIds.has(v.attachment_id)).map((v) => v.object_key),
      ].map((object_key) => ({ object_key }));
      return { results: keys, meta: { changes: keys.length }, success: true };
    }
    if (sql.startsWith("SELECT a.id AS attachment_id, a.object_key, s.upload_id FROM chat_upload_sessions s JOIN chat_attachments a ON a.id = s.attachment_id WHERE a.thread_id = ?")) {
      const [threadId, ownerId] = args as [string, string];
      const attMap = new Map(
        this.chatAttachments
          .filter((a) => a.thread_id === threadId && a.user_id === ownerId)
          .map((a) => [a.id, a]),
      );
      const rows = this.chatUploadSessions
        .filter((s) => attMap.has(s.attachment_id) && s.state !== "complete")
        .map((s) => ({
          attachment_id: s.attachment_id,
          object_key: attMap.get(s.attachment_id)!.object_key,
          upload_id: s.upload_id,
        }));
      return { results: rows, meta: { changes: rows.length }, success: true };
    }
    const ownedDeletingGuard =
      "AND EXISTS (SELECT 1 FROM chat_threads WHERE id = ? AND owner_id = ? AND active_run_id = 'deleting')";
    const hasOwnedDeletingThread = (id: string, ownerId: string) =>
      this.chatThreads.some(
        (t) => t.id === id && t.owner_id === ownerId && t.active_run_id === "deleting",
      );
    if (sql === `DELETE FROM chat_message_reasoning WHERE message_id IN (SELECT id FROM chat_messages WHERE thread_id = ?) ${ownedDeletingGuard}`) {
      const [threadId, guardId, ownerId] = args as [string, string, string];
      if (!hasOwnedDeletingThread(guardId, ownerId)) {
        return { results: [], meta: { changes: 0 }, success: true };
      }
      const msgIds = new Set(this.chatMessages.filter((m) => m.thread_id === threadId).map((m) => m.id));
      const before = this.chatMessageReasoning.length;
      this.chatMessageReasoning = this.chatMessageReasoning.filter((r) => !msgIds.has(r.message_id));
      const changes = before - this.chatMessageReasoning.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql === `DELETE FROM chat_upload_parts WHERE attachment_id IN (SELECT id FROM chat_attachments WHERE thread_id = ?) ${ownedDeletingGuard}`) {
      const [threadId, guardId, ownerId] = args as [string, string, string];
      if (!hasOwnedDeletingThread(guardId, ownerId)) {
        return { results: [], meta: { changes: 0 }, success: true };
      }
      const attIds = new Set(this.chatAttachments.filter((a) => a.thread_id === threadId).map((a) => a.id));
      const before = this.chatUploadParts.length;
      this.chatUploadParts = this.chatUploadParts.filter((p) => !attIds.has(p.attachment_id));
      const changes = before - this.chatUploadParts.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql === `DELETE FROM chat_upload_sessions WHERE attachment_id IN (SELECT id FROM chat_attachments WHERE thread_id = ?) AND state = 'complete' ${ownedDeletingGuard}`) {
      const [threadId, guardId, ownerId] = args as [string, string, string];
      if (!hasOwnedDeletingThread(guardId, ownerId)) {
        return { results: [], meta: { changes: 0 }, success: true };
      }
      const attIds = new Set(this.chatAttachments.filter((a) => a.thread_id === threadId).map((a) => a.id));
      const before = this.chatUploadSessions.length;
      this.chatUploadSessions = this.chatUploadSessions.filter(
        (s) => !(attIds.has(s.attachment_id) && s.state === "complete"),
      );
      const changes = before - this.chatUploadSessions.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql === `UPDATE chat_upload_sessions SET state = 'deleting', lease_token = ?, lease_at = ? WHERE attachment_id = ? AND upload_id = ? ${ownedDeletingGuard}`) {
      const [leaseToken, leaseAt, attachmentId, uploadId, guardId, ownerId] = args as [
        string,
        number,
        string,
        string,
        string,
        string,
      ];
      if (!hasOwnedDeletingThread(guardId, ownerId)) {
        return { results: [], meta: { changes: 0 }, success: true };
      }
      const row = this.chatUploadSessions.find(
        (s) => s.attachment_id === attachmentId && s.upload_id === uploadId,
      );
      if (row) {
        row.state = "deleting";
        row.lease_token = leaseToken;
        row.lease_at = leaseAt;
        this.mutations += 1;
        return { results: [], meta: { changes: 1 }, success: true };
      }
      return { results: [], meta: { changes: 0 }, success: true };
    }
    if (sql === `DELETE FROM chat_vector_shards WHERE attachment_id IN (SELECT id FROM chat_attachments WHERE thread_id = ?) ${ownedDeletingGuard}`) {
      const [threadId, guardId, ownerId] = args as [string, string, string];
      if (!hasOwnedDeletingThread(guardId, ownerId)) {
        return { results: [], meta: { changes: 0 }, success: true };
      }
      const attIds = new Set(this.chatAttachments.filter((a) => a.thread_id === threadId).map((a) => a.id));
      const before = this.chatVectorShards.length;
      this.chatVectorShards = this.chatVectorShards.filter((v) => !attIds.has(v.attachment_id));
      const changes = before - this.chatVectorShards.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql === `DELETE FROM chat_attachment_chunks WHERE attachment_id IN (SELECT id FROM chat_attachments WHERE thread_id = ?) ${ownedDeletingGuard}`) {
      const [threadId, guardId, ownerId] = args as [string, string, string];
      if (!hasOwnedDeletingThread(guardId, ownerId)) {
        return { results: [], meta: { changes: 0 }, success: true };
      }
      const attIds = new Set(this.chatAttachments.filter((a) => a.thread_id === threadId).map((a) => a.id));
      const before = this.chatAttachmentChunks.length;
      this.chatAttachmentChunks = this.chatAttachmentChunks.filter((c) => !attIds.has(c.attachment_id));
      const changes = before - this.chatAttachmentChunks.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql === `DELETE FROM chat_quiz_attempts WHERE quiz_id IN (SELECT id FROM chat_quizzes WHERE thread_id = ?) ${ownedDeletingGuard}`) {
      const [threadId, guardId, ownerId] = args as [string, string, string];
      if (!hasOwnedDeletingThread(guardId, ownerId)) {
        return { results: [], meta: { changes: 0 }, success: true };
      }
      const quizIds = new Set(this.chatQuizzes.filter((q) => q.thread_id === threadId).map((q) => q.id));
      const before = this.chatQuizAttempts.length;
      this.chatQuizAttempts = this.chatQuizAttempts.filter((qa) => !quizIds.has(qa.quiz_id));
      const changes = before - this.chatQuizAttempts.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql === `DELETE FROM chat_history_vectors WHERE thread_id = ? ${ownedDeletingGuard}`) {
      const [threadId, guardId, ownerId] = args as [string, string, string];
      if (!hasOwnedDeletingThread(guardId, ownerId)) {
        return { results: [], meta: { changes: 0 }, success: true };
      }
      const before = this.chatHistoryVectors.length;
      this.chatHistoryVectors = this.chatHistoryVectors.filter((v) => v.thread_id !== threadId);
      const changes = before - this.chatHistoryVectors.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql === `DELETE FROM chat_messages WHERE thread_id = ? ${ownedDeletingGuard}`) {
      const [threadId, guardId, ownerId] = args as [string, string, string];
      if (!hasOwnedDeletingThread(guardId, ownerId)) {
        return { results: [], meta: { changes: 0 }, success: true };
      }
      const before = this.chatMessages.length;
      this.chatMessages = this.chatMessages.filter((m) => m.thread_id !== threadId);
      const changes = before - this.chatMessages.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql === `DELETE FROM chat_runs WHERE thread_id = ? ${ownedDeletingGuard}`) {
      const [threadId, guardId, ownerId] = args as [string, string, string];
      if (!hasOwnedDeletingThread(guardId, ownerId)) {
        return { results: [], meta: { changes: 0 }, success: true };
      }
      const before = this.chatRuns.length;
      this.chatRuns = this.chatRuns.filter((r) => r.thread_id !== threadId);
      const changes = before - this.chatRuns.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql === `DELETE FROM chat_attachments WHERE thread_id = ? ${ownedDeletingGuard}`) {
      const [threadId, guardId, ownerId] = args as [string, string, string];
      if (!hasOwnedDeletingThread(guardId, ownerId)) {
        return { results: [], meta: { changes: 0 }, success: true };
      }
      const before = this.chatAttachments.length;
      this.chatAttachments = this.chatAttachments.filter((a) => a.thread_id !== threadId);
      const changes = before - this.chatAttachments.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql === `DELETE FROM chat_quizzes WHERE thread_id = ? ${ownedDeletingGuard}`) {
      const [threadId, guardId, ownerId] = args as [string, string, string];
      if (!hasOwnedDeletingThread(guardId, ownerId)) {
        return { results: [], meta: { changes: 0 }, success: true };
      }
      const before = this.chatQuizzes.length;
      this.chatQuizzes = this.chatQuizzes.filter((q) => q.thread_id !== threadId);
      const changes = before - this.chatQuizzes.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql === `DELETE FROM chat_checkpoints WHERE thread_id = ? ${ownedDeletingGuard}`) {
      const [threadId, guardId, ownerId] = args as [string, string, string];
      if (!hasOwnedDeletingThread(guardId, ownerId)) {
        return { results: [], meta: { changes: 0 }, success: true };
      }
      const before = this.chatCheckpoints.length;
      this.chatCheckpoints = this.chatCheckpoints.filter((c) => c.thread_id !== threadId);
      const changes = before - this.chatCheckpoints.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql === "DELETE FROM chat_threads WHERE id = ? AND owner_id = ? AND active_run_id = 'deleting'") {
      const [id, ownerId] = args as [string, string];
      const before = this.chatThreads.length;
      this.chatThreads = this.chatThreads.filter(
        (t) => !(t.id === id && t.owner_id === ownerId && t.active_run_id === "deleting"),
      );
      const changes = before - this.chatThreads.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }
    if (sql.startsWith("DELETE FROM chat_skills WHERE owner_id LIKE ? AND updated_at < ?")) {
      const [ownerLike, cutoff] = args as [string, number];
      const before = this.chatSkills.length;
      this.chatSkills = this.chatSkills.filter(
        (skill) =>
          !(
            matchesLike(skill.owner_id, ownerLike) &&
            skill.updated_at < cutoff &&
            !this.chatThreads.some(
              (t) => t.owner_id === skill.owner_id && t.thread_skill_ids.includes(skill.id),
            )
          ),
      );
      const changes = before - this.chatSkills.length;
      if (changes > 0) this.mutations += changes;
      return { results: [], meta: { changes }, success: true };
    }

    // 6. storage_gc_cursors
    if (sql.startsWith("SELECT prefix, cursor, updated_at, last_completed_at, pages_scanned FROM storage_gc_cursors WHERE prefix IN (")) {
      const prefixes = new Set(args as string[]);
      const rows = [...this.storageGcCursors.values()]
        .filter((row) => prefixes.has(row.prefix))
        .map((row) => ({ ...row }));
      return { results: rows, meta: { changes: rows.length }, success: true };
    }
    if (sql.startsWith("INSERT INTO storage_gc_cursors (prefix, cursor, updated_at, last_completed_at, pages_scanned) VALUES (?, NULL, ?, ?, ?) ON CONFLICT (prefix) DO UPDATE SET cursor = NULL, updated_at = EXCLUDED.updated_at, last_completed_at = EXCLUDED.last_completed_at, pages_scanned = storage_gc_cursors.pages_scanned + EXCLUDED.pages_scanned")) {
      const [prefix, updatedAt, lastCompletedAt, pagesDelta] = args as [string, number, number, number];
      const existing = this.storageGcCursors.get(prefix);
      this.storageGcCursors.set(prefix, {
        prefix,
        cursor: null,
        updated_at: updatedAt,
        last_completed_at: lastCompletedAt,
        pages_scanned: (existing?.pages_scanned ?? 0) + pagesDelta,
      });
      this.mutations += 1;
      return { results: [], meta: { changes: 1 }, success: true };
    }
    if (sql.startsWith("INSERT INTO storage_gc_cursors (prefix, cursor, updated_at, last_completed_at, pages_scanned) VALUES (?, ?, ?, NULL, ?) ON CONFLICT (prefix) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = EXCLUDED.updated_at, pages_scanned = storage_gc_cursors.pages_scanned + EXCLUDED.pages_scanned")) {
      const [prefix, cursor, updatedAt, pagesDelta] = args as [string, string, number, number];
      const existing = this.storageGcCursors.get(prefix);
      this.storageGcCursors.set(prefix, {
        prefix,
        cursor,
        updated_at: updatedAt,
        last_completed_at: existing?.last_completed_at ?? null,
        pages_scanned: (existing?.pages_scanned ?? 0) + pagesDelta,
      });
      this.mutations += 1;
      return { results: [], meta: { changes: 1 }, success: true };
    }
    if (sql.startsWith("INSERT INTO storage_gc_cursors (prefix, cursor, updated_at, last_completed_at, pages_scanned) VALUES (?, NULL, ?, NULL, 0) ON CONFLICT (prefix) DO UPDATE SET cursor = NULL, updated_at = EXCLUDED.updated_at")) {
      const [prefix, updatedAt] = args as [string, number];
      const existing = this.storageGcCursors.get(prefix);
      this.storageGcCursors.set(prefix, {
        prefix,
        cursor: null,
        updated_at: updatedAt,
        last_completed_at: existing?.last_completed_at ?? null,
        pages_scanned: existing?.pages_scanned ?? 0,
      });
      this.mutations += 1;
      return { results: [], meta: { changes: 1 }, success: true };
    }

    throw new Error(`Unhandled SQL in FakeStudyDb: ${sql}`);
  }
}

type FakeR2Entry = {
  key: string;
  customMetadata?: Record<string, string>;
  uploaded?: Date;
};

class FakeR2Bucket implements StorageGcBucket {
  objects = new Map<string, FakeR2Entry>();
  abortedUploads: Array<{ key: string; uploadId: string }> = [];
  deletedKeys: string[] = [];
  deleteCalls: string[][] = [];
  failDeleteKeys = new Set<string>();
  abortErrors = new Map<string, unknown>();
  invalidCursors = new Set<string>();
  listedPrefixes: string[] = [];
  failList = false;
  requests = 0;
  events: string[];

  constructor(events: string[]) {
    this.events = events;
  }

  put(key: string, customMetadata?: Record<string, string>, uploaded?: Date) {
    this.objects.set(key, { key, customMetadata, uploaded });
  }

  async list(options?: StorageGcR2ListOptions): Promise<R2Objects> {
    this.requests += 1;
    if (this.failList) throw new Error("Simulated R2 list failure");
    const prefix = options?.prefix ?? "";
    this.listedPrefixes.push(prefix);
    const limit = options?.limit ?? 1000;
    const includeCustom = options?.include?.includes("customMetadata") ?? false;
    const matching = [...this.objects.values()]
      .filter((entry) => entry.key.startsWith(prefix) && (!options?.startAfter || entry.key > options.startAfter))
      .sort((a, b) => a.key.localeCompare(b.key));
    let filtered = matching;
    if (options?.cursor) {
      if (this.invalidCursors.has(options.cursor)) {
        throw new Error(`R2 list failed: Invalid cursor token "${options.cursor}"`);
      }
      assert.ok(options.cursor.startsWith("after:"), `unexpected fake cursor ${options.cursor}`);
      const afterKey = options.cursor.slice("after:".length);
      filtered = filtered.filter((entry) => entry.key > afterKey);
    }
    const slice = filtered.slice(0, limit);
    const truncated = slice.length < filtered.length;
    const objects = slice.map(
      (entry) =>
        ({
          key: entry.key,
          ...(includeCustom && entry.customMetadata ? { customMetadata: entry.customMetadata } : {}),
          ...(entry.uploaded ? { uploaded: entry.uploaded } : {}),
        }) as R2Object,
    );
    const lastKey = slice[slice.length - 1]?.key;
    return (
      truncated && lastKey
        ? { objects, truncated: true, cursor: `after:${lastKey}`, delimitedPrefixes: [] }
        : { objects, truncated: false, delimitedPrefixes: [] }
    ) as R2Objects;
  }

  async head(key: string): Promise<R2Object | null> {
    this.requests += 1;
    const entry = this.objects.get(key);
    return entry ? ({ key: entry.key } as R2Object) : null;
  }

  async delete(keys: string | string[]): Promise<void> {
    this.requests += 1;
    const list = Array.isArray(keys) ? keys : [keys];
    assert.ok(list.length > 0, "bucket.delete should not be called empty");
    assert.ok(list.length <= 1000, `bucket.delete batch ${list.length} exceeds 1,000-key R2 limit`);
    this.deleteCalls.push([...list]);
    if (list.some((key) => this.failDeleteKeys.has(key))) {
      throw new Error(`Simulated R2 delete failure for ${list.find((key) => this.failDeleteKeys.has(key))}`);
    }
    for (const key of list) {
      this.objects.delete(key);
      this.deletedKeys.push(key);
      this.events.push(`r2:delete:${key}`);
    }
  }

  resumeMultipartUpload(key: string, uploadId: string): Pick<R2MultipartUpload, "abort"> {
    return {
      abort: async () => {
        this.requests += 1;
        const error = this.abortErrors.get(`${key}:${uploadId}`) ?? this.abortErrors.get(key);
        if (error !== undefined) throw error;
        this.abortedUploads.push({ key, uploadId });
        this.events.push(`r2:abort:${key}:${uploadId}`);
      },
    };
  }
}

function makeSilentLogger() {
  const summaries: StorageGcSummary[] = [];
  const warnings: unknown[][] = [];
  const errors: unknown[][] = [];
  const logger: StorageGcLogger = {
    log: (...args: unknown[]) => {
      if (args[0] === "storage_gc_summary") {
        summaries.push(args[1] as StorageGcSummary);
      }
    },
    warn: (...args: unknown[]) => warnings.push(args),
    error: (...args: unknown[]) => errors.push(args),
  };
  return { logger, summaries, warnings, errors };
}

function populateTestState(now: number) {
  const db = new FakeStudyDb();
  const bucket = new FakeR2Bucket(db.events);

  // 1. AI admissions, active leases (counter-scoped + non-counter), rate counters, and 30-day call logs
  for (let i = 0; i < 5; i++) {
    db.finalsAiAdmissions.push({ call_id: `exp-adm-${i}`, scope_key: "chat-write:global", window_start: now - 120_000, expires_at: now - i });
    db.finalsAiRateCounters.push({ scope_key: `user:exp-${i}`, window_start: now - 120_000, count: i + 1, expires_at: now - i });
  }
  db.finalsAiActive.push(
    { call_id: "exp-act-0", scope_key: "global", expires_at: now },
    { call_id: "exp-act-1", scope_key: "global:2", expires_at: now - 1 },
    { call_id: "exp-act-2", scope_key: "anon-global", expires_at: now - 2 },
    { call_id: "exp-act-3", scope_key: "anon-global:1", expires_at: now - 3 },
    { call_id: "exp-act-4", scope_key: "user:exp-u", expires_at: now - 4 },
  );
  db.finalsAiAdmissions.push({ call_id: "live-adm-1", scope_key: "chat-write:global", window_start: now, expires_at: now + 60_000 });
  db.finalsAiActive.push(
    { call_id: "live-act-1", scope_key: "global", expires_at: now + 60_000 },
    { call_id: "live-act-2", scope_key: "anon-global", expires_at: now + 60_000 },
  );
  db.finalsAiActiveCounters = [
    { scope_key: "anon-global", active_count: 3, updated_at: now - 1_000 },
    { scope_key: "global", active_count: 3, updated_at: now - 1_000 },
  ];
  db.finalsAiRateCounters.push({ scope_key: "user:live", window_start: now, count: 2, expires_at: now + 60_000 });
  const cutoffDay = aiCallsCutoffDay(now);
  db.finalsAiCalls.push(
    { id: "old-call-1", user_id: "u1", day: "2020-01-01", pool: "learner" },
    { id: "old-call-2", user_id: "u2", day: "2020-01-02", pool: "builder" },
    { id: "old-call-3", user_id: "u3", day: "2020-01-03", pool: "anonymous" },
    { id: "boundary-call-1", user_id: "u4", day: cutoffDay, pool: "learner" },
    { id: "recent-call-1", user_id: "u5", day: "2099-01-01", pool: "learner" },
  );

  // 2. Guest steps across multiple (session_hash, build_id) pairs
  const expKey1 = "guest-ai-steps/sessA/build1/step1.json";
  const expKey2 = "guest-ai-steps/sessB/build2/step1.json";
  const liveKey = "guest-ai-steps/sessC/build3/step1.json";
  db.finalsGuestSteps.push(
    { session_hash: "sessA", build_id: "build1", step_id: "step1", result_key: expKey1, expires_at: now - 10_000 },
    { session_hash: "sessB", build_id: "build2", step_id: "step1", result_key: expKey2, expires_at: now },
    { session_hash: "sessB", build_id: "build2", step_id: "step2", result_key: null, expires_at: now - 5_000 },
    { session_hash: "sessC", build_id: "build3", step_id: "step1", result_key: liveKey, expires_at: now + 3_600_000 },
  );
  bucket.put(expKey1, { expiresAt: String(now - 10_000) });
  bucket.put(expKey2, { expiresAt: String(now) });
  bucket.put(liveKey, { expiresAt: String(now + 3_600_000) });

  // 3. Chat uploads: abandoned vs protected in-lease & completed
  const oldTime = now - CHAT_UPLOAD_LEASE_MS - 1_000;
  const exactBoundary = now - CHAT_UPLOAD_LEASE_MS;
  const recentTime = now - 30 * 60 * 1000;

  // Abandoned open session > 1h
  db.chatAttachments.push({
    id: "att-abandoned-open", thread_id: "t1", user_id: "u1",
    object_key: "private-chat/x/att-abandoned-open", status: "uploading", created_at: oldTime,
  });
  db.chatUploadSessions.push({
    attachment_id: "att-abandoned-open", upload_id: "up-open", state: "open",
    created_at: oldTime, lease_token: null, lease_at: null,
  });
  db.chatUploadParts.push(
    { attachment_id: "att-abandoned-open", part_number: 1, etag: "e1" },
    { attachment_id: "att-abandoned-open", part_number: 2, etag: "e2" },
  );

  // Abandoned part session with expired lease > 1h
  db.chatAttachments.push({
    id: "att-abandoned-part", thread_id: "t1", user_id: "u1",
    object_key: "private-chat/x/att-abandoned-part", status: "uploading", created_at: oldTime,
  });
  db.chatUploadSessions.push({
    attachment_id: "att-abandoned-part", upload_id: "up-part", state: "part",
    created_at: oldTime, lease_token: "stale-tok", lease_at: oldTime,
  });
  db.chatUploadParts.push({ attachment_id: "att-abandoned-part", part_number: 1, etag: "e1" });

  // Abandoned direct uploading attachment > 1h (no upload session)
  db.chatAttachments.push({
    id: "att-orphan-direct", thread_id: "t1", user_id: "u1",
    object_key: "private-chat/x/att-orphan-direct", status: "uploading", created_at: oldTime,
  });
  bucket.put("private-chat/x/att-orphan-direct");

  // Protected: open session created < 1h ago
  db.chatAttachments.push({
    id: "att-fresh-open", thread_id: "t1", user_id: "u1",
    object_key: "private-chat/x/att-fresh-open", status: "uploading", created_at: recentTime,
  });
  db.chatUploadSessions.push({
    attachment_id: "att-fresh-open", upload_id: "up-fresh-open", state: "open",
    created_at: recentTime, lease_token: null, lease_at: null,
  });

  // Protected: open session at exact 1h boundary (must be strictly older than 3,600,000 ms)
  db.chatAttachments.push({
    id: "att-boundary-open", thread_id: "t1", user_id: "u1",
    object_key: "private-chat/x/att-boundary-open", status: "uploading", created_at: exactBoundary,
  });
  db.chatUploadSessions.push({
    attachment_id: "att-boundary-open", upload_id: "up-boundary-open", state: "open",
    created_at: exactBoundary, lease_token: null, lease_at: null,
  });

  // Protected: in-lease part/completing/deleting sessions (lease_at >= now - 1h)
  db.chatAttachments.push({
    id: "att-inlease-part", thread_id: "t1", user_id: "u1",
    object_key: "private-chat/x/att-inlease-part", status: "uploading", created_at: oldTime,
  });
  db.chatUploadSessions.push({
    attachment_id: "att-inlease-part", upload_id: "up-inlease-part", state: "part",
    created_at: oldTime, lease_token: "active-tok", lease_at: recentTime,
  });

  db.chatAttachments.push({
    id: "att-inlease-completing", thread_id: "t1", user_id: "u1",
    object_key: "private-chat/x/att-inlease-completing", status: "uploading", created_at: oldTime,
  });
  db.chatUploadSessions.push({
    attachment_id: "att-inlease-completing", upload_id: "up-inlease-completing", state: "completing",
    created_at: oldTime, lease_token: "active-tok-2", lease_at: exactBoundary,
  });

  // Protected: live completed attachment + vector shard in R2
  db.chatAttachments.push({
    id: "att-live-ready", thread_id: "t1", user_id: "u1",
    object_key: "private-chat/x/att-live-ready", status: "ready", created_at: oldTime - 86_400_000,
  });
  db.chatUploadSessions.push({
    attachment_id: "att-live-ready", upload_id: "up-complete", state: "complete",
    created_at: oldTime - 86_400_000, lease_token: null, lease_at: null,
  });
  db.chatVectorShards.push({
    attachment_id: "att-live-ready", model: "qwen", ordinal: 0,
    object_key: "private-chat/x/att-live-ready/vectors/qwen/0",
  });
  bucket.put("private-chat/x/att-live-ready");
  bucket.put("private-chat/x/att-live-ready/vectors/qwen/0");

  // 4. Question reports, snapshots, proposals
  const pastGrace = now - REPORT_RETENTION_GRACE_MS - 1_000;
  const withinGrace = now - REPORT_RETENTION_GRACE_MS + 60_000;
  for (const [id, status, updatedAt] of [
    ["rep-corrected-old", "corrected", pastGrace],
    ["rep-nochange-old", "no_change", pastGrace],
    ["rep-rolledback-old", "rolled_back", pastGrace],
    ["rep-corrected-recent", "corrected", withinGrace],
    ["rep-pending-old", "pending", pastGrace],
    ["rep-needsowner-old", "needs_owner", pastGrace],
  ] as const) {
    db.finalsQuestionReports.push({ id, status, updated_at: updatedAt });
    db.finalsReportSnapshots.push({ report_id: id, item: "{}" });
    db.finalsReportProposals.push({ report_id: id, proposal: "{}", created_at: updatedAt });
  }

  // 5. Active catalog PDFs + superseded/legacy finals/ objects
  const { allowlist } = buildActiveFinalsPdfAllowlist();
  const sampleActiveKeys = [...allowlist].slice(0, 6);
  const phpCourse = findCourse("public-health-policy");
  assert.ok(phpCourse && phpCourse.data.documents.length > 0, "public-health-policy catalog has documents");
  const phpDoc = phpCourse.data.documents[0];
  const phpActiveKey = `finals/public-health-policy/${phpDoc.id}/${phpDoc.sha256}.pdf`;
  for (const key of [...sampleActiveKeys, phpActiveKey]) {
    bucket.put(key);
  }
  const supersededKey1 = `finals/public-health-policy/${phpDoc.id}/0000000000000000000000000000000000000000000000000000000000000000.pdf`;
  const supersededKey2 = "finals/pharmacokinetics/old-doc/deadbeef.pdf";
  const legacyKey = "finals/legacy-unreferenced.pdf";
  const activeSnapshotKey = activeFinalsSnapshotKey("public-health-policy", "d".repeat(64));
  const staleSnapshotKey = activeFinalsSnapshotKey("public-health-policy", "e".repeat(64));
  bucket.put(supersededKey1);
  bucket.put(supersededKey2);
  bucket.put(legacyKey);
  bucket.put(activeSnapshotKey);
  bucket.put(staleSnapshotKey);

  // 6. Orphaned vs active/unexpired guest-ai-steps/ R2 objects
  const orphanExpiredR2 = "guest-ai-steps/orphan/build9/step1.json";
  const activeReferencedExpiredMetaR2 = "guest-ai-steps/sessD/build4/step1.json";
  const unexpiredR2 = "guest-ai-steps/sessE/build5/step1.json";
  const noMetaR2 = "guest-ai-steps/sessF/build6/step1.json";
  bucket.put(orphanExpiredR2, { expiresAt: String(now - 5_000) });
  bucket.put(activeReferencedExpiredMetaR2, { expiresAt: String(now - 5_000) });
  db.finalsGuestSteps.push({
    session_hash: "sessD", build_id: "build4", step_id: "step1",
    result_key: activeReferencedExpiredMetaR2, expires_at: now + 60_000,
  });
  bucket.put(unexpiredR2, { expiresAt: String(now + 60_000) });
  bucket.put(noMetaR2);

  return {
    db,
    bucket,
    keys: {
      expKey1,
      expKey2,
      liveKey,
      sampleActiveKeys,
      phpActiveKey,
      supersededKey1,
      supersededKey2,
      legacyKey,
      activeSnapshotKey,
      staleSnapshotKey,
      orphanExpiredR2,
      activeReferencedExpiredMetaR2,
      unexpiredR2,
      noMetaR2,
    },
  };
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function catalogManifest(
  rows: Array<{ id: string; sha256: string; pages: number }>,
): Promise<string> {
  const identity = [...rows]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((row) => [row.id, row.sha256, row.pages]);
  return sha256Hex(JSON.stringify(identity));
}

async function main() {
  // 1. Verify wrangler.jsonc triggers.crons configuration
  const wranglerConfig = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
  assert.ok(Array.isArray(wranglerConfig.triggers?.crons), "wrangler.jsonc declares triggers.crons");
  assert.ok(wranglerConfig.triggers.crons.includes(HOURLY_CRON), "wrangler.jsonc includes hourly cron");
  assert.ok(wranglerConfig.triggers.crons.includes(DAILY_CRON), "wrangler.jsonc includes daily cron");

  // 2. Verify worker/index.ts exports scheduled handler and wires atomic AI sweep RPC
  const workerSource = readFileSync(new URL("../worker/index.ts", import.meta.url), "utf8");
  assert.match(workerSource, /async\s+scheduled\s*\(/, "worker/index.ts exports scheduled() handler");
  assert.match(workerSource, /runStorageGc/, "worker/index.ts invokes runStorageGc");
  assert.match(workerSource, /rpc\("sweep_expired_ai_admissions"/, "worker/index.ts wires sweep_expired_ai_admissions RPC");
  assert.match(workerSource, /select\("id,manifest,revision"\)/, "worker GC catalog loader reads courses.revision");
  assert.match(workerSource, /revisions:\s*Object\.fromEntries/, "worker GC catalog loader returns snapshot revisions");
  assert.match(workerSource, /loadCourseRevisions:\s*async/, "worker GC wires lightweight loadCourseRevisions loader");
  assert.match(workerSource, /options\?\.revisionCourseIds/, "worker GC combines revisionCourseIds into single courses query");

  // 2a. Verify recordCall in lib/finals/tutor-ai.ts performs no inline DELETE
  const tutorAiSource = readFileSync(new URL("../lib/finals/tutor-ai.ts", import.meta.url), "utf8");
  assert.ok(!tutorAiSource.includes("lastUsageCleanup"), "tutor-ai.ts must not keep per-isolate lastUsageCleanup timer");
  assert.ok(!/DELETE\s+FROM\s+finals_ai_calls/i.test(tutorAiSource), "recordCall must not run inline DELETE FROM finals_ai_calls");

  // 2b. Verify global guest-step expiry sweep migration and atomic AI sweep RPC migration.
  const migrationSource = readFileSync(
    new URL("../supabase/migrations/202612180008_storage_gc_index.sql", import.meta.url),
    "utf8",
  );
  assert.match(migrationSource, /create\s+index\s+if\s+not\s+exists/i, "GC migration uses idempotent index creation");
  assert.match(
    migrationSource,
    /finals_guest_steps\s*\(\s*expires_at\s*\)/i,
    "GC migration indexes finals_guest_steps(expires_at)",
  );
  const aiSweepMigrationSource = readFileSync(
    new URL("../supabase/migrations/202612180018_sweep_expired_ai_admissions.sql", import.meta.url),
    "utf8",
  );
  assert.match(aiSweepMigrationSource, /create or replace function public\.sweep_expired_ai_admissions/i);
  assert.match(aiSweepMigrationSource, /order by scope_key\s+for update;/i);

  // 3. Verify cron mode resolution & dry-run parsing
  assert.equal(resolveGcMode(HOURLY_CRON), "hourly");
  assert.equal(resolveGcMode(DAILY_CRON), "daily");
  assert.equal(resolveGcMode(""), "full");
  assert.equal(isDryRunEnabled("true"), true);
  assert.equal(isDryRunEnabled("1"), true);
  assert.equal(isDryRunEnabled("false"), false);
  assert.equal(isDryRunEnabled(undefined), false);

  // 4. Verify active catalog PDF allowlist covers all courses (including public-health-policy)
  const { allowlist, emptyCourses, coursesMissingRevision, bundledManifestDocuments } = buildActiveFinalsPdfAllowlist();
  assert.equal(emptyCourses.size, 0, "all courses in Node catalog have documents");
  assert.equal(coursesMissingRevision.size, courses.length, "all bundled courses without static revision are tracked");
  for (const course of courses) {
    assert.ok(coursesMissingRevision.has(course.id), `coursesMissingRevision tracks ${course.id}`);
    assert.ok((bundledManifestDocuments.get(course.id)?.length ?? 0) > 0, `bundledManifestDocuments tracks ${course.id}`);
  }
  assert.ok(allowlist.size >= 200, `expected >= 200 active catalog PDFs, got ${allowlist.size}`);
  for (const course of courses) {
    const hasCoursePdf = [...allowlist].some((key) => key.startsWith(`finals/${course.id}/`));
    assert.ok(hasCoursePdf, `allowlist includes active PDFs for ${course.id}`);
  }

  const now = 1_800_000_000_000;

  // 5. Dry-run mode: logs candidate counts without mutating Postgres or R2
  {
    const { db, bucket } = populateTestState(now);
    const initialR2Keys = new Set(bucket.objects.keys());
    const { logger, summaries } = makeSilentLogger();
    const summary = await runStorageGc(
      { db, bucket, sweepExpiredAiAdmissions: db.sweepExpiredAiAdmissions },
      { cron: "", dryRun: true, now, limits: { dbBatchSize: 2, r2ListPageSize: 3 }, logger },
    );
    assert.equal(summary.dryRun, true);
    assert.equal(summary.errors, 0);
    assert.equal(summaries.length, 1, "dry-run emits structured summary log");
    assert.equal(summary.counts.finalsAiAdmissions, 5);
    assert.equal(summary.counts.finalsAiActive, 5);
    assert.equal(summary.counts.finalsAiRateCounters, 5);
    assert.equal(summary.counts.finalsAiCalls, 3);
    assert.equal(summary.counts.finalsGuestStepsRows, 3);
    assert.equal(summary.counts.finalsGuestStepsObjects, 2);
    assert.equal(summary.counts.chatUploadSessionsAborted, 2);
    assert.equal(summary.counts.chatUploadSessionsDeleted, 2);
    assert.equal(summary.counts.chatAttachmentsDeleted, 3);
    assert.equal(summary.counts.finalsReportSnapshotsDeleted, 3);
    assert.equal(summary.counts.finalsReportProposalsDeleted, 3);
    assert.equal(summary.counts.finalsR2ObjectsDeleted, 3);
    assert.equal(summary.counts.guestStepR2OrphansDeleted, 3); // expKey1, expKey2, orphanExpiredR2 (since dry-run didn't delete expKey1/2)
    assert.equal(db.mutations, 0, "dry-run performs zero DB mutations");
    assert.deepEqual(
      db.finalsAiActiveCounters.map((c) => [c.scope_key, c.active_count]),
      [["anon-global", 3], ["global", 3]],
      "dry-run leaves finals_ai_active_counters untouched",
    );
    assert.equal(db.sweepRpcCalls.length, 1, "dry-run uses a single AI sweep RPC subrequest");
    assert.equal(bucket.deletedKeys.length, 0, "dry-run performs zero R2 deletions");
    assert.equal(bucket.abortedUploads.length, 0, "dry-run performs zero multipart aborts");
    assert.deepEqual(new Set(bucket.objects.keys()), initialR2Keys, "dry-run leaves R2 unchanged");
  }

  // 6. Full live sweep + safety invariants + idempotency
  {
    const { db, bucket, keys } = populateTestState(now);
    const { logger, summaries } = makeSilentLogger();
    const first = await runStorageGc(
      { db, bucket, sweepExpiredAiAdmissions: db.sweepExpiredAiAdmissions },
      { cron: "", dryRun: false, now, limits: { dbBatchSize: 2, r2ListPageSize: 3 }, logger },
    );

    assert.equal(first.errors, 0, "first sweep completes without errors");
    assert.equal(summaries.length, 1);
    assert.equal(first.counts.finalsAiAdmissions, 5);
    assert.equal(first.counts.finalsAiActive, 5);
    assert.equal(first.counts.finalsAiRateCounters, 5);
    assert.equal(first.counts.finalsAiCalls, 3);
    assert.ok(db.sweepRpcCalls.length <= STEP_SUBREQUEST_CAPS.ai, "AI sweep respects STEP_SUBREQUEST_CAPS.ai");
    assert.deepEqual(
      db.finalsAiActiveCounters.map((c) => [c.scope_key, c.active_count]),
      [["anon-global", 1], ["global", 1]],
      "live sweep reconciles finals_ai_active_counters to exact live counts",
    );
    assert.equal(first.counts.finalsGuestStepsRows, 3);
    assert.equal(first.counts.finalsGuestStepsObjects, 2);
    assert.equal(first.counts.chatUploadSessionsAborted, 2);
    assert.equal(first.counts.chatUploadPartsDeleted, 3);
    assert.equal(first.counts.chatUploadSessionsDeleted, 2);
    assert.equal(first.counts.chatAttachmentsDeleted, 3);
    assert.equal(first.counts.finalsReportSnapshotsDeleted, 3);
    assert.equal(first.counts.finalsReportProposalsDeleted, 3);
    assert.equal(first.counts.finalsR2ObjectsDeleted, 3);
    assert.equal(first.counts.guestStepR2OrphansDeleted, 1);

    // Verify ordering: guest step R2 object deleted BEFORE its DB row
    assert.ok(
      db.events.indexOf(`r2:delete:${keys.expKey1}`) < db.events.indexOf("db:delete:finals_guest_steps:sessA/build1/step1"),
      "guest step R2 object is deleted before its DB row",
    );

    // Verify ordering: deleting lease acquired BEFORE multipart abort
    assert.ok(
      db.events.indexOf("db:lease:deleting:att-abandoned-open") <
        db.events.indexOf("r2:abort:private-chat/x/att-abandoned-open:up-open"),
      "deleting lease is acquired before multipart abort",
    );

    // Verify R2 deletions are batched rather than one subrequest per row/key
    assert.ok(
      bucket.deleteCalls.some(
        (call) => call.includes(keys.expKey1) && call.includes(keys.expKey2),
      ),
      "expired guest-step result keys are deleted in a batched R2 call",
    );
    assert.ok(first.subrequests <= SAFE_SUBREQUEST_BUDGET, "first sweep stays within subrequest budget");

    // Verify unexpired rows survived
    assert.deepEqual(db.finalsAiAdmissions.map((r) => r.call_id), ["live-adm-1"]);
    assert.deepEqual(db.finalsAiActive.map((r) => r.call_id), ["live-act-1", "live-act-2"]);
    assert.deepEqual(db.finalsAiRateCounters.map((r) => r.scope_key), ["user:live"]);
    assert.deepEqual(db.finalsAiCalls.map((r) => r.id), ["boundary-call-1", "recent-call-1"]);
    assert.deepEqual(
      db.finalsGuestSteps.map((r) => r.step_id).sort(),
      ["step1", "step1"],
    );
    assert.ok(bucket.objects.has(keys.liveKey), "unexpired guest step R2 object preserved");

    // Verify protected chat uploads, live attachments, and vector shards survived
    const remainingAttachments = new Set(db.chatAttachments.map((a) => a.id));
    for (const protectedId of [
      "att-fresh-open",
      "att-boundary-open",
      "att-inlease-part",
      "att-inlease-completing",
      "att-live-ready",
    ]) {
      assert.ok(remainingAttachments.has(protectedId), `protected attachment ${protectedId} preserved`);
    }
    assert.equal(db.chatVectorShards.length, 1, "live chat_vector_shards preserved");
    assert.ok(bucket.objects.has("private-chat/x/att-live-ready"), "live attachment R2 object preserved");
    assert.ok(
      bucket.objects.has("private-chat/x/att-live-ready/vectors/qwen/0"),
      "live vector shard R2 object preserved",
    );
    assert.ok(!bucket.objects.has("private-chat/x/att-orphan-direct"), "orphan direct upload R2 object deleted");

    // Verify report snapshots/proposals pruning preserved non-terminal and within-grace items
    const remainingSnapshots = new Set(db.finalsReportSnapshots.map((s) => s.report_id));
    assert.deepEqual(
      remainingSnapshots,
      new Set(["rep-corrected-recent", "rep-pending-old", "rep-needsowner-old"]),
    );
    const remainingProposals = new Set(db.finalsReportProposals.map((p) => p.report_id));
    assert.deepEqual(
      remainingProposals,
      new Set(["rep-corrected-recent", "rep-pending-old", "rep-needsowner-old"]),
    );
    assert.equal(db.finalsQuestionReports.length, 6, "parent finals_question_reports rows are never deleted");

    // Verify active catalog PDFs preserved and superseded/legacy deleted
    for (const activeKey of [...keys.sampleActiveKeys, keys.phpActiveKey]) {
      assert.ok(bucket.objects.has(activeKey), `active catalog PDF ${activeKey} preserved`);
    }
    assert.ok(!bucket.objects.has(keys.supersededKey1), "superseded SHA-256 PDF deleted");
    assert.ok(!bucket.objects.has(keys.supersededKey2), "superseded course PDF deleted");
    assert.ok(!bucket.objects.has(keys.legacyKey), "unreferenced legacy finals/ PDF deleted");
    assert.ok(bucket.objects.has(keys.activeSnapshotKey), "active corpus snapshot preserved");
    assert.ok(bucket.objects.has(keys.staleSnapshotKey), "stale corpus snapshot preserved safely (never deleted without proof)");

    // Verify guest-ai-steps R2 reconciliation
    assert.ok(!bucket.objects.has(keys.orphanExpiredR2), "expired orphaned guest step R2 object deleted");
    assert.ok(
      bucket.objects.has(keys.activeReferencedExpiredMetaR2),
      "guest step R2 object referenced by active DB row preserved",
    );
    assert.ok(bucket.objects.has(keys.unexpiredR2), "unexpired guest step R2 object preserved");
    assert.ok(bucket.objects.has(keys.noMetaR2), "guest step R2 object without expiresAt metadata preserved");

    // Verify active study attempts untouched
    assert.equal(db.finalsAttempts.length, 1, "finals_attempts untouched");

    // Idempotency: running a second time immediately deletes nothing
    const second = await runStorageGc(
      { db, bucket, sweepExpiredAiAdmissions: db.sweepExpiredAiAdmissions },
      { cron: "", dryRun: false, now, limits: { dbBatchSize: 2, r2ListPageSize: 3 }, logger },
    );
    assert.equal(second.errors, 0);
    for (const [metric, count] of Object.entries(second.counts)) {
      assert.equal(count, 0, `second idempotent run should delete 0 for ${metric}, got ${count}`);
    }
  }

  // 7. Empty allowlist guardrail refuses to delete any finals/ PDFs
  {
    const events: string[] = [];
    const bucket = new FakeR2Bucket(events);
    bucket.put("finals/pharmacokinetics/doc1/abc.pdf");
    const { logger } = makeSilentLogger();
    const res = await reconcileFinalsR2(
      bucket,
      false,
      {
        dbBatchSize: 10,
        maxDbBatches: 1,
        guestStepBatchSize: 10,
        maxGuestStepBatches: 1,
        chatUploadLimit: 10,
        r2ListPageSize: 10,
        maxR2ListPages: 5,
        maxR2Deletes: 10,
        r2DeleteChunkSize: 10,
      },
      logger,
      { finalsAllowlist: new Set() },
    );
    assert.equal(res.deleted, 0);
    assert.equal(res.skippedReason, "empty_allowlist");
    assert.ok(bucket.objects.has("finals/pharmacokinetics/doc1/abc.pdf"), "PDF preserved when allowlist is empty");
  }

  // 8. R2 deletion failure on guest step prevents DB row deletion
  {
    const db = new FakeStudyDb();
    const bucket = new FakeR2Bucket(db.events);
    const failKey = "guest-ai-steps/sessFail/build1/step1.json";
    db.finalsGuestSteps.push({
      session_hash: "sessFail",
      build_id: "build1",
      step_id: "step1",
      result_key: failKey,
      expires_at: now - 1_000,
    });
    bucket.put(failKey, { expiresAt: String(now - 1_000) });
    bucket.failDeleteKeys.add(failKey);
    const { logger } = makeSilentLogger();
    const summary = await runStorageGc({ db, bucket, sweepExpiredAiAdmissions: db.sweepExpiredAiAdmissions }, { cron: HOURLY_CRON, dryRun: false, now, logger });
    assert.equal(summary.errors, 1, "R2 delete error recorded");
    assert.equal(summary.counts.finalsGuestStepsRows, 0, "DB row not deleted when R2 delete fails");
    assert.equal(db.finalsGuestSteps.length, 1, "DB row retained for retry");
  }

  // 9. Guest-step sweep race: active replacement row/key must be preserved
  {
    const raceNow = 1_800_200_000_000;
    const db = new FakeStudyDb();
    const bucket = new FakeR2Bucket(db.events);
    const key = "guest-ai-steps/race/build/step.json";
    db.finalsGuestSteps.push({
      session_hash: "race",
      build_id: "build",
      step_id: "step",
      result_key: key,
      expires_at: raceNow - 1_000,
    });
    bucket.put(key, { expiresAt: String(raceNow - 1_000) });
    db.onGuestActiveCheck = () => {
      db.onGuestActiveCheck = undefined;
      db.finalsGuestSteps = [
        {
          session_hash: "race",
          build_id: "build",
          step_id: "step",
          result_key: key,
          expires_at: raceNow + 60_000,
        },
      ];
      bucket.put(key, { expiresAt: String(raceNow + 60_000) });
    };
    const { logger } = makeSilentLogger();
    const summary = await runStorageGc(
      { db, bucket, sweepExpiredAiAdmissions: db.sweepExpiredAiAdmissions },
      { cron: HOURLY_CRON, dryRun: false, now: raceNow, logger },
    );
    assert.equal(summary.errors, 0);
    assert.equal(summary.counts.finalsGuestStepsRows, 0, "active replacement row not deleted");
    assert.equal(summary.counts.finalsGuestStepsObjects, 0, "active replacement object not deleted");
    assert.ok(bucket.objects.has(key), "freshly recreated result object preserved");
    assert.equal(
      bucket.objects.get(key)?.customMetadata?.expiresAt,
      String(raceNow + 60_000),
      "fresh object generation preserved",
    );
    assert.equal(db.finalsGuestSteps.length, 1);
    assert.equal(db.finalsGuestSteps[0]?.expires_at, raceNow + 60_000);
    assert.ok(!bucket.events.includes(`r2:delete:${key}`), "no R2 delete issued for active replacement key");
  }

  // 9b. Guest-step sweep race with a new generation key deletes only the old generation
  {
    const raceNow = 1_800_200_100_000;
    const db = new FakeStudyDb();
    const bucket = new FakeR2Bucket(db.events);
    const oldKey = "guest-ai-steps/race2/build/step-old.json";
    const freshKey = "guest-ai-steps/race2/build/step-new.json";
    db.finalsGuestSteps.push({
      session_hash: "race2",
      build_id: "build",
      step_id: "step",
      result_key: oldKey,
      expires_at: raceNow - 1_000,
    });
    bucket.put(oldKey, { expiresAt: String(raceNow - 1_000) });
    db.onGuestActiveCheck = () => {
      db.onGuestActiveCheck = undefined;
      db.finalsGuestSteps = [
        {
          session_hash: "race2",
          build_id: "build",
          step_id: "step",
          result_key: freshKey,
          expires_at: raceNow + 60_000,
        },
      ];
      bucket.put(freshKey, { expiresAt: String(raceNow + 60_000) });
    };
    const { logger } = makeSilentLogger();
    const summary = await runStorageGc(
      { db, bucket, sweepExpiredAiAdmissions: db.sweepExpiredAiAdmissions },
      { cron: HOURLY_CRON, dryRun: false, now: raceNow, logger },
    );
    assert.equal(summary.errors, 0);
    assert.equal(summary.counts.finalsGuestStepsRows, 0);
    assert.equal(summary.counts.finalsGuestStepsObjects, 1, "only old generation object deleted");
    assert.ok(!bucket.objects.has(oldKey), "expired old generation object deleted");
    assert.ok(bucket.objects.has(freshKey), "new generation result object preserved");
    assert.equal(db.finalsGuestSteps.length, 1);
    assert.equal(db.finalsGuestSteps[0]?.result_key, freshKey);
  }

  // 10. Abandoned upload edge cases: missing attachment/null keys/dependents/idempotent abort
  {
    const edgeNow = 1_800_250_000_000;
    const db = new FakeStudyDb();
    const bucket = new FakeR2Bucket(db.events);
    const oldTime = edgeNow - CHAT_UPLOAD_LEASE_MS - 1_000;

    // Missing attachment row (object_key null from LEFT JOIN), with dependent rows.
    db.chatUploadSessions.push({
      attachment_id: "att-missing",
      upload_id: "up-missing",
      state: "open",
      created_at: oldTime,
      lease_token: null,
      lease_at: null,
    });
    db.chatUploadParts.push(
      { attachment_id: "att-missing", part_number: 1, etag: "e1" },
      { attachment_id: "att-missing", part_number: 2, etag: "e2" },
    );
    db.chatAttachmentChunks.push({ id: "chunk-missing", attachment_id: "att-missing", ordinal: 0, content: "x" });
    db.chatVectorShards.push({ attachment_id: "att-missing", model: "qwen", ordinal: 0, object_key: "shard-missing" });

    // Existing attachment with null object_key.
    db.chatAttachments.push({
      id: "att-null-key",
      thread_id: "t1",
      user_id: "u1",
      object_key: null,
      status: "uploading",
      created_at: oldTime,
    });
    db.chatUploadSessions.push({
      attachment_id: "att-null-key",
      upload_id: "up-null-key",
      state: "open",
      created_at: oldTime,
      lease_token: null,
      lease_at: null,
    });
    db.chatUploadParts.push({ attachment_id: "att-null-key", part_number: 1, etag: "e1" });
    db.chatAttachmentChunks.push({ id: "chunk-null", attachment_id: "att-null-key", ordinal: 0, content: "y" });

    // Missing multipart upload error (NoSuchUpload) is idempotent and cleanup completes.
    const missingUploadKey = "private-chat/edge/att-missing-upload";
    db.chatAttachments.push({
      id: "att-missing-upload",
      thread_id: "t1",
      user_id: "u1",
      object_key: missingUploadKey,
      status: "uploading",
      created_at: oldTime,
    });
    db.chatUploadSessions.push({
      attachment_id: "att-missing-upload",
      upload_id: "up-missing-upload",
      state: "part",
      created_at: oldTime,
      lease_token: "stale",
      lease_at: oldTime,
    });
    db.chatUploadParts.push({ attachment_id: "att-missing-upload", part_number: 1, etag: "e1" });
    bucket.put(missingUploadKey);
    bucket.abortErrors.set(
      `${missingUploadKey}:up-missing-upload`,
      Object.assign(new Error("NoSuchUpload"), { name: "NoSuchUpload" }),
    );

    // Transient abort error rolls back the deleting lock and preserves upload state.
    const transientKey = "private-chat/edge/att-transient";
    db.chatAttachments.push({
      id: "att-transient",
      thread_id: "t1",
      user_id: "u1",
      object_key: transientKey,
      status: "uploading",
      created_at: oldTime,
    });
    db.chatUploadSessions.push({
      attachment_id: "att-transient",
      upload_id: "up-transient",
      state: "part",
      created_at: oldTime,
      lease_token: "stale",
      lease_at: oldTime,
    });
    db.chatUploadParts.push({ attachment_id: "att-transient", part_number: 1, etag: "e1" });
    bucket.put(transientKey);
    bucket.abortErrors.set(
      `${transientKey}:up-transient`,
      Object.assign(new Error("Service Unavailable"), { status: 503 }),
    );

    // Orphan uploading attachments with null key and keyed object + dependents.
    db.chatAttachments.push({
      id: "orphan-null",
      thread_id: "t1",
      user_id: "u1",
      object_key: null,
      status: "uploading",
      created_at: oldTime,
    });
    db.chatAttachmentChunks.push({ id: "chunk-orphan-null", attachment_id: "orphan-null", ordinal: 0, content: "z" });
    const orphanKey = "private-chat/edge/orphan-key";
    db.chatAttachments.push({
      id: "orphan-key",
      thread_id: "t1",
      user_id: "u1",
      object_key: orphanKey,
      status: "uploading",
      created_at: oldTime,
    });
    db.chatAttachmentChunks.push({ id: "chunk-orphan-key", attachment_id: "orphan-key", ordinal: 0, content: "w" });
    db.chatVectorShards.push({ attachment_id: "orphan-key", model: "qwen", ordinal: 0, object_key: "shard-orphan" });
    bucket.put(orphanKey);

    const { logger } = makeSilentLogger();
    const summary = await runStorageGc(
      { db, bucket, sweepExpiredAiAdmissions: db.sweepExpiredAiAdmissions },
      { cron: HOURLY_CRON, dryRun: false, now: edgeNow, logger },
    );
    assert.equal(summary.errors, 1, "transient abort error recorded");
    assert.equal(summary.counts.chatUploadSessionsAborted, 1, "only idempotent abort counted");
    assert.equal(summary.counts.chatUploadSessionsDeleted, 3, "missing/null/idempotent sessions cleaned");
    assert.equal(summary.counts.chatUploadPartsDeleted, 4, "dependent upload parts cleaned");
    assert.equal(summary.counts.chatAttachmentsDeleted, 4, "session + orphan attachments cleaned");
    assert.deepEqual(
      db.chatUploadSessions.map((row) => ({ id: row.attachment_id, state: row.state, token: row.lease_token, lease: row.lease_at })),
      [{ id: "att-transient", state: "open", token: null, lease: null }],
      "transient abort failure restores session lock",
    );
    assert.deepEqual(db.chatAttachments.map((row) => row.id), ["att-transient"]);
    assert.deepEqual(db.chatUploadParts.map((row) => row.attachment_id), ["att-transient"]);
    assert.equal(db.chatAttachmentChunks.length, 0, "dependent attachment chunks cleaned");
    assert.equal(db.chatVectorShards.length, 0, "dependent vector shards cleaned");
    assert.ok(!bucket.objects.has(missingUploadKey), "idempotent abort still deletes stored object");
    assert.ok(bucket.objects.has(transientKey), "transient abort failure preserves stored object");
    assert.ok(!bucket.objects.has(orphanKey), "orphan keyed object deleted");
    assert.ok(!bucket.abortedUploads.some((entry) => entry.key === transientKey), "failed abort not recorded as aborted");
    assert.ok(bucket.abortedUploads.length === 0, "NoSuchUpload abort is treated as already aborted");
  }

  // 11. Catalog allowlist fail-closed protections + corpus snapshot preservation
  {
    const docA = { id: "doc-a", sha256: "a".repeat(64), pages: 10 };
    const docB = { id: "doc-b", sha256: "b".repeat(64), pages: 20 };
    const keyA = "finals/ok/doc-a/" + docA.sha256 + ".pdf";

    const missingMeta = buildActiveFinalsPdfAllowlist({
      courses: [{ id: "ok" }, { id: "missing-id" }, { id: "missing-sha" }, { id: "empty" }],
      findCourse: (id) => {
        if (id === "ok") return { data: { documents: [docA] } };
        if (id === "missing-id") return { data: { documents: [{ sha256: docB.sha256 }] } };
        if (id === "missing-sha") return { data: { documents: [{ id: docB.id }] } };
        return undefined;
      },
    });
    assert.ok(missingMeta.allowlist.has(keyA), "complete bundled course remains allowlisted");
    assert.equal(missingMeta.incompleteCourses.size, 2, "courses with missing id/sha256 marked incomplete");
    assert.equal(missingMeta.emptyCourses.size, 1, "missing course marked empty");
    assert.ok(missingMeta.protectedPrefixes.has("finals/missing-id/"));
    assert.ok(missingMeta.protectedPrefixes.has("finals/missing-sha/"));
    assert.ok(missingMeta.protectedPrefixes.has("finals/empty/"));
    assert.ok(![...missingMeta.allowlist].some((key) => key.startsWith("finals/missing-id/")));
    assert.ok(![...missingMeta.allowlist].some((key) => key.startsWith("finals/missing-sha/")));

    const bundledRevision = "c".repeat(64);
    const strippedRevision = "d".repeat(64);
    const catalog: {
      courses: Array<{ id: string }>;
      findCourse: (id: string) => { data: { documents: Array<{ id?: unknown; sha256?: unknown; pages?: number }>; revision?: unknown } } | undefined;
    } = {
      courses: [{ id: "bundled" }, { id: "stripped" }],
      findCourse: (id) =>
        id === "bundled"
          ? { data: { documents: [{ id: docA.id, sha256: docA.sha256, pages: docA.pages }], revision: bundledRevision } }
          : { data: { documents: [] } },
    };
    const bundledActive = `finals/bundled/${docA.id}/${docA.sha256}.pdf`;
    const bundledStale = `finals/bundled/old-doc/${docB.sha256}.pdf`;
    const bundledSnapshot = activeFinalsSnapshotKey("bundled", bundledRevision);
    const bundledStaleSnapshot = activeFinalsSnapshotKey("bundled", "f".repeat(64));
    const strippedA = `finals/stripped/${docA.id}/${docA.sha256}.pdf`;
    const strippedB = `finals/stripped/${docB.id}/${docB.sha256}.pdf`;
    const strippedStale = `finals/stripped/old-doc/${docA.sha256}.pdf`;
    const strippedSnapshot = activeFinalsSnapshotKey("stripped", strippedRevision);
    const strippedStaleSnapshot = activeFinalsSnapshotKey("stripped", "1".repeat(64));
    const strippedRows = [
      { course: "stripped", id: docA.id, sha256: docA.sha256, pages: docA.pages, r2_key: strippedA },
      { course: "stripped", id: docB.id, sha256: docB.sha256, pages: docB.pages, r2_key: strippedB },
    ];
    const fullManifest = await catalogManifest(strippedRows);
    const snapshotKeys = [bundledSnapshot, bundledStaleSnapshot, strippedSnapshot, strippedStaleSnapshot];

    const blockedVariants: Array<{ name: string; loader: CatalogDocumentLoader }> = [
      {
        name: "partial rows with full manifest",
        loader: async () => ({
          documents: [strippedRows[0]],
          manifests: { stripped: fullManifest },
          revisions: { stripped: strippedRevision },
        }),
      },
      {
        name: "missing manifest",
        loader: async () => ({
          documents: strippedRows,
          manifests: {},
          revisions: { stripped: strippedRevision },
        }),
      },
      {
        name: "missing revision",
        loader: async () => ({
          documents: strippedRows,
          manifests: { stripped: fullManifest },
        }),
      },
      {
        name: "invalid revision",
        loader: async () => ({
          documents: strippedRows,
          manifests: { stripped: fullManifest },
          revisions: { stripped: "not-a-sha" },
        }),
      },
      {
        name: "legacy string array",
        loader: async () => strippedRows.map((row) => row.r2_key),
      },
      {
        name: "loader error",
        loader: async () => {
          throw new Error("Simulated catalog DB failure");
        },
      },
    ];

    for (const variant of blockedVariants) {
      const events: string[] = [];
      const bucket = new FakeR2Bucket(events);
      for (const key of [bundledActive, bundledStale, strippedA, strippedB, strippedStale, ...snapshotKeys]) {
        bucket.put(key);
      }
      const { logger, warnings } = makeSilentLogger();
      let requestedCourses: string[] | undefined;
      const result = await reconcileFinalsR2(
        bucket,
        false,
        { ...DEFAULT_STORAGE_GC_LIMITS },
        logger,
        {
          catalog,
          loadCatalogDocumentKeys: async (courseIds) => {
            requestedCourses = courseIds;
            return variant.loader(courseIds);
          },
        },
      );
      assert.deepEqual(requestedCourses, ["stripped"], `${variant.name}: loader only requested for stripped course`);
      assert.equal(result.deleted, 1, `${variant.name}: only bundled stale PDF deleted`);
      assert.ok(bucket.objects.has(bundledActive), `${variant.name}: bundled active preserved`);
      assert.ok(!bucket.objects.has(bundledStale), `${variant.name}: bundled stale deleted`);
      assert.ok(bucket.objects.has(strippedA), `${variant.name}: stripped active A preserved`);
      assert.ok(bucket.objects.has(strippedB), `${variant.name}: stripped active B preserved`);
      assert.ok(bucket.objects.has(strippedStale), `${variant.name}: stripped stale protected with prefix`);
      assert.ok(bucket.objects.has(bundledSnapshot), `${variant.name}: active bundled snapshot preserved`);
      assert.ok(bucket.objects.has(strippedSnapshot), `${variant.name}: active stripped snapshot preserved`);
      assert.ok(bucket.objects.has(strippedStaleSnapshot), `${variant.name}: stale snapshot preserved safely`);
      assert.ok(warnings.length > 0, `${variant.name}: warns about unverified catalog keys`);
    }

    // Complete verified loader result unblocks the stripped course prefix and
    // age-gates retired corpus snapshots for verified courses while preserving
    // active, recent/in-flight, timestamp-less, and unverified-course snapshots.
    {
      const gcNow = 1_800_500_000_000;
      const oldUploaded = new Date(gcNow - CORPUS_SNAPSHOT_RETENTION_GRACE_MS - 60_000);
      const boundaryUploaded = new Date(gcNow - CORPUS_SNAPSHOT_RETENTION_GRACE_MS);
      const recentUploaded = new Date(gcNow - CORPUS_SNAPSHOT_RETENTION_GRACE_MS + 60_000);
      const invalidUploaded = new Date(Number.NaN);

      const bundledRecentSnapshot = activeFinalsSnapshotKey("bundled", "2".repeat(64));
      const bundledBoundarySnapshot = activeFinalsSnapshotKey("bundled", "3".repeat(64));
      const bundledNoTimestampSnapshot = activeFinalsSnapshotKey("bundled", "4".repeat(64));
      const bundledInvalidTimestampSnapshot = activeFinalsSnapshotKey("bundled", "5".repeat(64));
      const noRevActive = `finals/no-rev/${docA.id}/${docA.sha256}.pdf`;
      const noRevOldSnapshot = activeFinalsSnapshotKey("no-rev", "6".repeat(64));

      const verifiedCatalog = {
        courses: [{ id: "bundled" }, { id: "stripped" }, { id: "no-rev" }],
        findCourse: (id: string) => {
          if (id === "bundled") {
            return { data: { documents: [{ id: docA.id, sha256: docA.sha256, pages: docA.pages }], revision: bundledRevision } };
          }
          if (id === "no-rev") {
            return { data: { documents: [{ id: docA.id, sha256: docA.sha256, pages: docA.pages }] } };
          }
          return { data: { documents: [] } };
        },
      };

      const events: string[] = [];
      const bucket = new FakeR2Bucket(events);
      for (const key of [bundledActive, bundledStale, strippedA, strippedB, strippedStale, noRevActive]) {
        bucket.put(key, undefined, oldUploaded);
      }
      // Active snapshots are protected even when older than the grace window.
      bucket.put(bundledSnapshot, undefined, oldUploaded);
      bucket.put(strippedSnapshot, undefined, oldUploaded);
      // Retired snapshots older than the grace window for verified courses are deleted.
      bucket.put(bundledStaleSnapshot, undefined, oldUploaded);
      bucket.put(strippedStaleSnapshot, undefined, oldUploaded);
      // Retired snapshots within the grace window, at boundary, or with missing/invalid timestamps stay protected.
      bucket.put(bundledRecentSnapshot, undefined, recentUploaded);
      bucket.put(bundledBoundarySnapshot, undefined, boundaryUploaded);
      bucket.put(bundledNoTimestampSnapshot);
      bucket.put(bundledInvalidTimestampSnapshot, undefined, invalidUploaded);
      // Courses without a verified revision keep even old snapshots.
      bucket.put(noRevOldSnapshot, undefined, oldUploaded);

      const { logger } = makeSilentLogger();
      const result = await reconcileFinalsR2(
        bucket,
        false,
        { ...DEFAULT_STORAGE_GC_LIMITS },
        logger,
        {
          catalog: verifiedCatalog,
          now: gcNow,
          loadCatalogDocumentKeys: async () => ({
            documents: strippedRows,
            manifests: { stripped: fullManifest },
            revisions: { stripped: strippedRevision },
          }),
        },
      );
      assert.equal(result.deleted, 4, "verified loader deletes 2 stale PDFs + 2 expired retired snapshots");
      assert.ok(bucket.objects.has(strippedA));
      assert.ok(bucket.objects.has(strippedB));
      assert.ok(!bucket.objects.has(strippedStale));
      assert.ok(bucket.objects.has(bundledActive));
      assert.ok(!bucket.objects.has(bundledStale));
      assert.ok(bucket.objects.has(noRevActive));
      assert.ok(bucket.objects.has(bundledSnapshot), "active bundled snapshot preserved even when old");
      assert.ok(bucket.objects.has(strippedSnapshot), "active stripped snapshot preserved even when old");
      assert.ok(!bucket.objects.has(bundledStaleSnapshot), "expired retired bundled snapshot deleted");
      assert.ok(!bucket.objects.has(strippedStaleSnapshot), "expired retired stripped snapshot deleted");
      assert.ok(bucket.objects.has(bundledRecentSnapshot), "recent retired snapshot within grace window preserved");
      assert.ok(bucket.objects.has(bundledBoundarySnapshot), "boundary retired snapshot preserved");
      assert.ok(bucket.objects.has(bundledNoTimestampSnapshot), "retired snapshot missing uploaded timestamp preserved");
      assert.ok(bucket.objects.has(bundledInvalidTimestampSnapshot), "retired snapshot with invalid uploaded timestamp preserved");
      assert.ok(bucket.objects.has(noRevOldSnapshot), "unverified course without revision preserves old snapshots");

      // Callers passing finalsAllowlist without finalsSnapshots fail closed for snapshots.
      const allowlistOnlyBucket = new FakeR2Bucket([]);
      allowlistOnlyBucket.put(bundledActive, undefined, oldUploaded);
      allowlistOnlyBucket.put(bundledStale, undefined, oldUploaded);
      allowlistOnlyBucket.put(bundledStaleSnapshot, undefined, oldUploaded);
      const allowlistOnlyResult = await reconcileFinalsR2(
        allowlistOnlyBucket,
        false,
        { ...DEFAULT_STORAGE_GC_LIMITS },
        logger,
        {
          finalsAllowlist: new Set([bundledActive]),
          now: gcNow,
        },
      );
      assert.equal(allowlistOnlyResult.deleted, 1, "allowlist-only caller deletes stale PDF only");
      assert.ok(!allowlistOnlyBucket.objects.has(bundledStale));
      assert.ok(
        allowlistOnlyBucket.objects.has(bundledStaleSnapshot),
        "allowlist without finalsSnapshots fails closed and keeps retired snapshot",
      );

      // Non-finite caller clocks fail closed and preserve retired snapshots.
      for (const [label, badNow] of [
        ["NaN", Number.NaN],
        ["+Infinity", Number.POSITIVE_INFINITY],
        ["-Infinity", Number.NEGATIVE_INFINITY],
      ] as const) {
        const nonFiniteBucket = new FakeR2Bucket([]);
        nonFiniteBucket.put(bundledSnapshot, undefined, oldUploaded);
        nonFiniteBucket.put(bundledStaleSnapshot, undefined, oldUploaded);
        const nonFiniteResult = await reconcileFinalsR2(
          nonFiniteBucket,
          false,
          { ...DEFAULT_STORAGE_GC_LIMITS },
          logger,
          {
            catalog: verifiedCatalog,
            now: badNow,
          },
        );
        assert.equal(
          nonFiniteResult.deleted,
          0,
          `${label}: non-finite now must not delete retired snapshots`,
        );
        assert.ok(
          nonFiniteBucket.objects.has(bundledSnapshot),
          `${label}: active snapshot preserved`,
        );
        assert.ok(
          nonFiniteBucket.objects.has(bundledStaleSnapshot),
          `${label}: non-finite now preserves retired snapshot`,
        );
      }
    }

    // Active snapshot allowlist includes courses.revision -> corpus-revision key;
    // missing/invalid revisions fail closed for snapshot-aware catalogs.
    {
      const snapshotCatalog = buildActiveFinalsPdfAllowlist({
        courses: [{ id: "ok" }, { id: "no-rev" }, { id: "bad-rev" }],
        findCourse: (id) => {
          if (id === "ok") return { data: { documents: [docA], revision: docA.sha256 } };
          if (id === "no-rev") return { data: { documents: [docB] } };
          return { data: { documents: [docB], revision: "not-a-sha" } };
        },
      });
      const expectedSnapshot = activeFinalsSnapshotKey("ok", docA.sha256);
      assert.ok(snapshotCatalog.snapshots.has(expectedSnapshot), "active snapshot allowlisted from catalog revision");
      assert.ok(snapshotCatalog.allowlist.has(expectedSnapshot), "active snapshot included in finals allowlist");
      assert.ok(isCorpusSnapshotKey(expectedSnapshot));
      assert.ok(!isCorpusSnapshotKey("finals/ok/doc-a/" + docA.sha256 + ".pdf"));
      assert.ok(snapshotCatalog.incompleteCourses.has("bad-rev"), "invalid revision fails closed");
      assert.ok(snapshotCatalog.protectedPrefixes.has("finals/bad-rev/"));
      assert.ok(!snapshotCatalog.incompleteCourses.has("no-rev"), "catalog without revision keeps PDF allowlist");
      assert.ok(!snapshotCatalog.protectedPrefixes.has("finals/no-rev/"));
    }

    // Empty/unknown allowlist (only stripped course and unverified loader) refuses all deletion.
    {
      const events: string[] = [];
      const bucket = new FakeR2Bucket(events);
      for (const key of [strippedA, strippedB, strippedStale, ...snapshotKeys]) bucket.put(key);
      const { logger } = makeSilentLogger();
      const result = await reconcileFinalsR2(
        bucket,
        false,
        { ...DEFAULT_STORAGE_GC_LIMITS },
        logger,
        {
          catalog: { courses: [{ id: "stripped" }], findCourse: () => ({ data: { documents: [] } }) },
          loadCatalogDocumentKeys: async () => ({
            documents: [strippedRows[0]],
            manifests: { stripped: fullManifest },
            revisions: { stripped: strippedRevision },
          }),
        },
      );
      assert.equal(result.deleted, 0);
      assert.equal(result.skippedReason, "empty_allowlist");
      for (const key of [strippedA, strippedB, strippedStale, ...snapshotKeys]) {
        assert.ok(bucket.objects.has(key), `unknown allowlist preserves ${key}`);
      }
    }
  }

  // 12. Hourly sweep batched work stays under subrequest budget and progresses across runs
  {
    const bulkNow = 1_800_300_000_000;
    const db = new FakeStudyDb();
    const bucket = new FakeR2Bucket(db.events);
    for (let i = 0; i < 450; i += 1) {
      db.finalsAiAdmissions.push({
        call_id: `bulk-adm-${i}`,
        scope_key: "chat-write:global",
        window_start: bulkNow - 120_000,
        expires_at: bulkNow - 1_000 - i,
      });
      db.finalsAiActive.push({
        call_id: `bulk-act-${i}`,
        scope_key: i % 3 === 0 ? "global" : i % 3 === 1 ? "anon-global" : `user:bulk-${i}`,
        expires_at: bulkNow - 1_000 - i,
      });
      db.finalsAiRateCounters.push({
        scope_key: `user:rate-${i}`,
        window_start: bulkNow - 120_000,
        count: 1,
        expires_at: bulkNow - 1_000 - i,
      });
      db.finalsAiCalls.push({
        id: `bulk-call-${i}`,
        user_id: `u-${i}`,
        day: "2020-01-01",
        pool: "learner",
      });
    }
    db.finalsAiActiveCounters = [
      { scope_key: "anon-global", active_count: 150, updated_at: bulkNow - 1_000 },
      { scope_key: "global", active_count: 150, updated_at: bulkNow - 1_000 },
    ];
    for (let i = 0; i < 120; i += 1) {
      const key = `guest-ai-steps/bulk/build/step-${String(i).padStart(3, "0")}.json`;
      db.finalsGuestSteps.push({
        session_hash: "bulk",
        build_id: "build",
        step_id: `step-${String(i).padStart(3, "0")}`,
        result_key: key,
        expires_at: bulkNow - 2_000 - i,
      });
      bucket.put(key, { expiresAt: String(bulkNow - 2_000 - i) });
    }
    const oldTime = bulkNow - CHAT_UPLOAD_LEASE_MS - 1_000;
    for (let i = 0; i < 12; i += 1) {
      const id = `att-bulk-${String(i).padStart(2, "0")}`;
      const key = `private-chat/bulk/${id}`;
      db.chatAttachments.push({
        id,
        thread_id: "t1",
        user_id: "u1",
        object_key: key,
        status: "uploading",
        created_at: oldTime,
      });
      db.chatUploadSessions.push({
        attachment_id: id,
        upload_id: `up-${id}`,
        state: "open",
        created_at: oldTime,
        lease_token: null,
        lease_at: null,
      });
      db.chatUploadParts.push({ attachment_id: id, part_number: 1, etag: "e1" });
      bucket.put(key);
    }
    const pastGrace = bulkNow - REPORT_RETENTION_GRACE_MS - 1_000;
    for (let i = 0; i < 5; i += 1) {
      const id = `rep-bulk-${i}`;
      db.finalsQuestionReports.push({ id, status: "corrected", updated_at: pastGrace });
      db.finalsReportSnapshots.push({ report_id: id, item: "{}" });
      db.finalsReportProposals.push({ report_id: id, proposal: "{}", created_at: pastGrace });
    }

    let runs = 0;
    let sawBatchedDelete = false;
    const totals = {
      aiAdmissions: 0,
      aiActive: 0,
      aiRateCounters: 0,
      aiCalls: 0,
      guestRows: 0,
      guestObjects: 0,
      sessionsAborted: 0,
      parts: 0,
      sessions: 0,
      attachments: 0,
      snapshots: 0,
      proposals: 0,
    };
    for (let run = 0; run < 8; run += 1) {
      const dbBefore = db.requests;
      const r2Before = bucket.requests;
      const rpcBefore = db.sweepRpcCalls.length;
      const { logger } = makeSilentLogger();
      const summary = await runStorageGc(
        { db, bucket, sweepExpiredAiAdmissions: db.sweepExpiredAiAdmissions },
        { cron: HOURLY_CRON, dryRun: false, now: bulkNow, logger },
      );
      runs += 1;
      const actualRequests = db.requests - dbBefore + (bucket.requests - r2Before);
      assert.ok(
        db.sweepRpcCalls.length - rpcBefore <= STEP_SUBREQUEST_CAPS.ai,
        `hourly run ${runs} exceeded STEP_SUBREQUEST_CAPS.ai`,
      );
      assert.ok(
        summary.subrequests <= SAFE_SUBREQUEST_BUDGET,
        `hourly run ${runs} used ${summary.subrequests} subrequests (cap ${SAFE_SUBREQUEST_BUDGET})`,
      );
      assert.ok(actualRequests <= SAFE_SUBREQUEST_BUDGET, `actual hourly requests ${actualRequests} <= cap`);
      assert.equal(actualRequests, summary.subrequests, "reported subrequests match DB/R2 operation count");
      assert.equal(summary.errors, 0);
      totals.aiAdmissions += summary.counts.finalsAiAdmissions;
      totals.aiActive += summary.counts.finalsAiActive;
      totals.aiRateCounters += summary.counts.finalsAiRateCounters;
      totals.aiCalls += summary.counts.finalsAiCalls;
      totals.guestRows += summary.counts.finalsGuestStepsRows;
      totals.guestObjects += summary.counts.finalsGuestStepsObjects;
      totals.sessionsAborted += summary.counts.chatUploadSessionsAborted;
      totals.parts += summary.counts.chatUploadPartsDeleted;
      totals.sessions += summary.counts.chatUploadSessionsDeleted;
      totals.attachments += summary.counts.chatAttachmentsDeleted;
      totals.snapshots += summary.counts.finalsReportSnapshotsDeleted;
      totals.proposals += summary.counts.finalsReportProposalsDeleted;
      if (bucket.deleteCalls.some((call) => call.length > 1)) sawBatchedDelete = true;
      const allCountsZero = Object.values(summary.counts).every((value) => value === 0);
      if (allCountsZero) break;
    }

    assert.ok(runs >= 2, "bounded hourly sweep needs multiple invocations for the backlog");
    assert.ok(runs <= 6, "backlog drains promptly across bounded invocations");
    assert.ok(sawBatchedDelete, "hourly sweep uses batched R2 deletes");
    assert.deepEqual(totals, {
      aiAdmissions: 450,
      aiActive: 450,
      aiRateCounters: 450,
      aiCalls: 450,
      guestRows: 120,
      guestObjects: 120,
      sessionsAborted: 12,
      parts: 12,
      sessions: 12,
      attachments: 12,
      snapshots: 5,
      proposals: 5,
    });
    assert.equal(db.finalsAiAdmissions.length, 0);
    assert.equal(db.finalsAiActive.length, 0);
    assert.equal(db.finalsAiRateCounters.length, 0);
    assert.equal(db.finalsAiCalls.length, 0);
    assert.deepEqual(
      db.finalsAiActiveCounters.map((c) => [c.scope_key, c.active_count]),
      [["anon-global", 0], ["global", 0]],
      "bulk hourly sweep zeroes active counters when no live leases remain",
    );
    assert.equal(db.finalsGuestSteps.length, 0);
    assert.equal(db.chatAttachments.length, 0);
    assert.equal(db.chatUploadSessions.length, 0);
    assert.equal(db.chatUploadParts.length, 0);
    assert.equal(db.finalsReportSnapshots.length, 0);
    assert.equal(db.finalsReportProposals.length, 0);
    assert.equal(bucket.objects.size, 0);
  }

  // 13. Daily R2 reconciliation caps pages/objects per run and drains across runs
  {
    const dailyNow = 1_800_400_000_000;
    const db = new FakeStudyDb();
    const bucket = new FakeR2Bucket(db.events);
    const activeKey = `finals/active/doc/${"c".repeat(64)}.pdf`;
    const activeSnapshot = activeFinalsSnapshotKey("active", "d".repeat(64));
    bucket.put(activeKey);
    bucket.put(activeSnapshot);
    for (let i = 0; i < 600; i += 1) {
      bucket.put(`finals/stale/old-${String(i).padStart(4, "0")}.pdf`);
    }
    for (let i = 0; i < 620; i += 1) {
      bucket.put(`guest-ai-steps/orphan/build/step-${String(i).padStart(4, "0")}.json`, {
        expiresAt: String(dailyNow - 1_000 - i),
      });
    }
    const allowlist = new Set([activeKey]);

    let runs = 0;
    let finalsDeleted = 0;
    let guestDeleted = 0;
    let sawBatchedDelete = false;
    for (let run = 0; run < 6; run += 1) {
      const dbBefore = db.requests;
      const r2Before = bucket.requests;
      const { logger } = makeSilentLogger();
      const summary = await runStorageGc(
        { db, bucket, sweepExpiredAiAdmissions: db.sweepExpiredAiAdmissions },
        {
          cron: DAILY_CRON,
          dryRun: false,
          now: dailyNow,
          finalsAllowlist: allowlist,
          logger,
        },
      );
      runs += 1;
      const actualRequests = db.requests - dbBefore + (bucket.requests - r2Before);
      assert.ok(
        summary.subrequests <= SAFE_SUBREQUEST_BUDGET,
        `daily run ${runs} used ${summary.subrequests} subrequests (cap ${SAFE_SUBREQUEST_BUDGET})`,
      );
      assert.ok(actualRequests <= SAFE_SUBREQUEST_BUDGET, `actual daily requests ${actualRequests} <= cap`);
      assert.equal(actualRequests, summary.subrequests, "reported daily subrequests match DB/R2 operation count");
      assert.equal(summary.errors, 0);
      finalsDeleted += summary.counts.finalsR2ObjectsDeleted;
      guestDeleted += summary.counts.guestStepR2OrphansDeleted;
      if (bucket.deleteCalls.some((call) => call.length > 1)) sawBatchedDelete = true;
      if (summary.counts.finalsR2ObjectsDeleted === 0 && summary.counts.guestStepR2OrphansDeleted === 0) break;
    }

    assert.ok(runs >= 2, "bounded daily sweep needs multiple invocations for the backlog");
    assert.ok(runs <= 4, "daily backlog drains promptly across bounded invocations");
    assert.ok(sawBatchedDelete, "daily sweep uses batched R2 deletes");
    assert.equal(finalsDeleted, 600, "all stale finals PDFs deleted across runs");
    assert.equal(guestDeleted, 620, "all expired orphaned guest-step objects deleted across runs");
    assert.ok(bucket.objects.has(activeKey), "active catalog PDF preserved across daily runs");
    assert.ok(bucket.objects.has(activeSnapshot), "active corpus snapshot preserved across daily runs");
    assert.equal(bucket.objects.size, 2, "only active catalog PDF and corpus snapshot remain");
  }

  // 14. reconcileChatAttachmentsR2 deletes old unreferenced guest-chat/, private-chat/, and tutor-chat/ objects while sparing active/recent ones
  {
    const chatNow = 1_800_500_000_000;
    const oldDate = new Date(chatNow - CHAT_UPLOAD_LEASE_MS - 60_000);
    const boundaryDate = new Date(chatNow - CHAT_UPLOAD_LEASE_MS);
    const recentDate = new Date(chatNow - 5 * 60 * 1000);
    const db = new FakeStudyDb();
    const bucket = new FakeR2Bucket(db.events);

    const activeGuestKey = "guest-chat/u1/active-att";
    const activeTutorKey = "tutor-chat/u3/active-att";
    const activePrivateKey = "private-chat/u2/active-att";
    const activeShardKey = `${activePrivateKey}/vectors/qwen/0`;
    const recentGuestKey = "guest-chat/u1/recent-upload";
    const boundaryPrivateKey = "private-chat/u2/boundary-upload";
    const noTimestampKey = "private-chat/u2/no-uploaded-date";
    const orphanGuestKey = "guest-chat/u1/orphan-att";
    const orphanGuestShardKey = "guest-chat/u1/orphan-att/vectors/qwen/0";
    const orphanTutorKey = "tutor-chat/u3/orphan-att";
    const orphanPrivateKey = "private-chat/u2/orphan-att";
    const orphanPrivateShardKey = "private-chat/u2/orphan-att/vectors/qwen/8";
    const orphanTutorShardKey = "tutor-chat/u3/orphan-att/vectors/qwen/0";

    db.chatAttachments.push(
      {
        id: "active-guest",
        thread_id: "t-g",
        user_id: "guest:1",
        object_key: activeGuestKey,
        status: "ready",
        created_at: oldDate.getTime(),
      },
      {
        id: "active-private",
        thread_id: "t-p",
        user_id: "owner",
        object_key: activePrivateKey,
        status: "ready",
        created_at: oldDate.getTime(),
      },
      {
        id: "active-tutor",
        thread_id: "t-t",
        user_id: "tutor:course:account:user",
        object_key: activeTutorKey,
        status: "ready",
        created_at: oldDate.getTime(),
      },
    );
    db.chatVectorShards.push({
      attachment_id: "active-private",
      model: "qwen",
      ordinal: 0,
      object_key: activeShardKey,
    });

    bucket.put(activeGuestKey, undefined, oldDate);
    bucket.put(activePrivateKey, undefined, oldDate);
    bucket.put(activeTutorKey, undefined, oldDate);
    bucket.put(activeShardKey, undefined, oldDate);
    bucket.put(recentGuestKey, undefined, recentDate);
    bucket.put(boundaryPrivateKey, undefined, boundaryDate);
    bucket.put(noTimestampKey); // missing uploaded date -> fail-closed
    bucket.put(orphanGuestKey, undefined, oldDate);
    bucket.put(orphanGuestShardKey, undefined, oldDate);
    bucket.put(orphanPrivateKey, undefined, oldDate);
    bucket.put(orphanPrivateShardKey, undefined, oldDate);
    bucket.put(orphanTutorKey, undefined, oldDate);
    bucket.put(orphanTutorShardKey, undefined, oldDate);

    // Dry-run counts orphans without deleting
    const { logger } = makeSilentLogger();
    const drySummary = await runStorageGc(
      { db, bucket, sweepExpiredAiAdmissions: db.sweepExpiredAiAdmissions },
      {
        cron: DAILY_CRON,
        dryRun: true,
        now: chatNow,
        finalsAllowlist: new Set(["finals/x/doc/" + "a".repeat(64) + ".pdf"]),
        logger,
      },
    );
    assert.equal(drySummary.errors, 0);
    assert.equal(drySummary.counts.chatAttachmentR2OrphansDeleted, 6, "dry-run detects 6 chat R2 orphans across three prefixes");
    assert.equal(bucket.objects.size, 13, "dry-run does not delete any R2 objects");

    // Live daily run deletes only the 6 old unreferenced objects within subrequest budget
    const dbBefore = db.requests;
    const r2Before = bucket.requests;
    const liveSummary = await runStorageGc(
      { db, bucket, sweepExpiredAiAdmissions: db.sweepExpiredAiAdmissions },
      {
        cron: DAILY_CRON,
        dryRun: false,
        now: chatNow,
        finalsAllowlist: new Set(["finals/x/doc/" + "a".repeat(64) + ".pdf"]),
        logger,
      },
    );
    const actualRequests = db.requests - dbBefore + (bucket.requests - r2Before);
    assert.equal(liveSummary.errors, 0);
    assert.equal(liveSummary.counts.chatAttachmentR2OrphansDeleted, 6);
    assert.ok(liveSummary.subrequests <= SAFE_SUBREQUEST_BUDGET);
    assert.equal(actualRequests, liveSummary.subrequests, "chat R2 reconciliation subrequests accurately tracked");
    assert.ok(!bucket.objects.has(orphanGuestKey), "orphan guest attachment deleted");
    assert.ok(!bucket.objects.has(orphanGuestShardKey), "orphan guest vector shard deleted");
    assert.ok(!bucket.objects.has(orphanPrivateKey), "orphan private attachment deleted");
    assert.ok(!bucket.objects.has(orphanPrivateShardKey), "orphan private vector shard deleted");
    assert.ok(!bucket.objects.has(orphanTutorKey), "orphan tutor attachment deleted");
    assert.ok(!bucket.objects.has(orphanTutorShardKey), "orphan tutor vector shard deleted");
    assert.ok(bucket.objects.has(activeGuestKey), "active guest attachment spared");
    assert.ok(bucket.objects.has(activePrivateKey), "active private attachment spared");
    assert.ok(bucket.objects.has(activeTutorKey), "active tutor attachment spared");
    assert.ok(bucket.objects.has(activeShardKey), "active vector shard spared");
    assert.ok(bucket.objects.has(recentGuestKey), "recent upload spared");
    assert.ok(bucket.objects.has(boundaryPrivateKey), "boundary-age upload spared");
    assert.ok(bucket.objects.has(noTimestampKey), "object without uploaded timestamp spared");

    // Fail-closed when DB lookup throws during reconcileChatAttachmentsR2
    const orphanAfterErr = "private-chat/u2/fail-closed-orphan";
    bucket.put(orphanAfterErr, undefined, oldDate);
    db.onChatR2ActiveCheck = () => {
      throw new Error("Simulated DB outage during chat R2 check");
    };
    const errResult = await reconcileChatAttachmentsR2(
      db,
      bucket,
      chatNow,
      false,
      { ...DEFAULT_STORAGE_GC_LIMITS },
      undefined,
      logger,
    );
    assert.equal(errResult.deleted, 0, "no objects deleted when DB active check fails");
    assert.equal(errResult.errors, 3, "DB check errors counted across all three prefixes");
    assert.ok(bucket.objects.has(orphanAfterErr), "object spared when DB active check fails");
  }

  // 15. Retained deleting session rows retry multipart aborts after the attachment row is gone.
  {
    assert.ok(CHAT_ATTACHMENT_R2_PREFIXES.includes("tutor-chat/"));
    const retryNow = 1_800_600_000_000;
    const db = new FakeStudyDb();
    const bucket = new FakeR2Bucket(db.events);
    const attachmentId = "att-tombstone";
    const objectKey = "tutor-chat/u3/att-tombstone";
    const uploadId = "upload-tombstone";
    db.chatUploadSessions.push({
      attachment_id: attachmentId,
      upload_id: uploadId,
      state: "deleting",
      created_at: retryNow - 2 * CHAT_UPLOAD_LEASE_MS,
      lease_token: encodeUploadLeaseToken("retained-token", objectKey),
      lease_at: retryNow - 2 * CHAT_UPLOAD_LEASE_MS,
    });
    bucket.abortErrors.set(`${objectKey}:${uploadId}`, new Error("transient abort failure"));
    const { logger, warnings } = makeSilentLogger();
    const limits = { ...DEFAULT_STORAGE_GC_LIMITS };
    const failed = await sweepAbandonedChatUploads(
      db,
      bucket,
      retryNow,
      false,
      limits,
      logger,
    );
    assert.equal(failed.sessionsAborted, 0);
    assert.equal(failed.errors, 1);
    assert.ok(warnings.some((entry) => entry[0] === "storage_gc_chat_upload_abort_failed"));
    const retained = db.chatUploadSessions.find((row) => row.attachment_id === attachmentId);
    assert.ok(retained, "failed abort keeps retryable session row");
    assert.equal(retained.state, "deleting");
    assert.equal(decodeUploadLeaseToken(retained.lease_token)?.objectKey, objectKey);
    assert.equal(retained.lease_at, retryNow);

    bucket.abortErrors.clear();
    const retried = await sweepAbandonedChatUploads(
      db,
      bucket,
      retryNow + CHAT_UPLOAD_LEASE_MS + 1,
      false,
      limits,
      logger,
    );
    assert.equal(retried.sessionsAborted, 1);
    assert.equal(retried.sessionsDeleted, 1);
    assert.deepEqual(bucket.abortedUploads, [{ key: objectKey, uploadId }]);
    assert.equal(db.chatUploadSessions.length, 0, "successful retry deletes session row");
  }

  // 15b. Budget-exhausted GC run preserves encoded object key in lease_token so the next run aborts R2.
  {
    const budgetNow = 1_800_700_000_000;
    const db = new FakeStudyDb();
    const bucket = new FakeR2Bucket(db.events);
    const attachmentId = "att-budget-exhausted";
    const objectKey = "tutor-chat/u4/att-budget-exhausted";
    const uploadId = "upload-budget-exhausted";
    const originalToken = encodeUploadLeaseToken("initial-token", objectKey);
    db.chatUploadSessions.push({
      attachment_id: attachmentId,
      upload_id: uploadId,
      state: "deleting",
      created_at: budgetNow - 2 * CHAT_UPLOAD_LEASE_MS,
      lease_token: originalToken,
      lease_at: budgetNow - 2 * CHAT_UPLOAD_LEASE_MS,
    });
    const { logger } = makeSilentLogger();
    const limits = { ...DEFAULT_STORAGE_GC_LIMITS };
    const budget = new StorageGcBudget(6);
    let sawClaimBatch = false;
    db.onBatch = (items) => {
      if (items.some((stmt) => stmt.sql.includes("UPDATE chat_upload_sessions"))) {
        sawClaimBatch = true;
        // Exhaust remaining subrequest budget immediately after claiming rows so abort and final batch cannot run.
        budget.tryConsume(budget.remaining);
      }
    };
    const exhausted = await sweepAbandonedChatUploads(
      db,
      bucket,
      budgetNow,
      false,
      limits,
      logger,
      budget,
    );
    db.onBatch = undefined;
    assert.equal(sawClaimBatch, true, "claim db.batch must have executed");
    assert.equal(exhausted.sessionsAborted, 0);
    assert.equal(exhausted.sessionsDeleted, 0);
    assert.equal(bucket.abortedUploads.length, 0, "no R2 abort when budget runs out after claim");
    const retained = db.chatUploadSessions.find((row) => row.attachment_id === attachmentId);
    assert.ok(retained, "budget-exhausted run keeps orphaned deleting row");
    assert.equal(retained.state, "deleting");
    assert.equal(retained.lease_at, budgetNow);
    assert.notEqual(retained.lease_token, originalToken, "claim rotates UUID prefix");
    assert.equal(
      uploadLeaseObjectKey(retained.lease_token),
      objectKey,
      "claim preserves encoded object key immediately without needing final db.batch",
    );

    const nextRun = await sweepAbandonedChatUploads(
      db,
      bucket,
      budgetNow + CHAT_UPLOAD_LEASE_MS + 1,
      false,
      limits,
      logger,
    );
    assert.equal(nextRun.sessionsAborted, 1);
    assert.equal(nextRun.sessionsDeleted, 1);
    assert.deepEqual(bucket.abortedUploads, [{ key: objectKey, uploadId }]);
    assert.equal(db.chatUploadSessions.length, 0, "next GC run aborts R2 and deletes session row");
  }

  // 15c. Interrupted / db.batch-throwing GC run preserves encoded object key so the next run aborts R2 and cleans up.
  {
    const crashNow = 1_800_800_000_000;
    const db = new FakeStudyDb();
    const bucket = new FakeR2Bucket(db.events);
    const attachmentId = "att-batch-crash";
    const objectKey = "tutor-chat/u5/att-batch-crash";
    const uploadId = "upload-batch-crash";
    db.chatUploadSessions.push({
      attachment_id: attachmentId,
      upload_id: uploadId,
      state: "deleting",
      created_at: crashNow - 2 * CHAT_UPLOAD_LEASE_MS,
      lease_token: encodeUploadLeaseToken("pre-crash-token", objectKey),
      lease_at: crashNow - 2 * CHAT_UPLOAD_LEASE_MS,
    });
    const { logger } = makeSilentLogger();
    const limits = { ...DEFAULT_STORAGE_GC_LIMITS };
    db.onBatch = (items) => {
      if (items.some((stmt) => stmt.sql.startsWith("DELETE FROM chat_upload_sessions"))) {
        throw new Error("Simulated final db.batch failure");
      }
    };
    await assert.rejects(
      () => sweepAbandonedChatUploads(db, bucket, crashNow, false, limits, logger),
      /Simulated final db\.batch failure/,
    );
    db.onBatch = undefined;

    const retained = db.chatUploadSessions.find((row) => row.attachment_id === attachmentId);
    assert.ok(retained, "throwing final db.batch leaves orphaned deleting row in DB");
    assert.equal(retained.state, "deleting");
    assert.equal(retained.lease_at, crashNow);
    assert.equal(
      uploadLeaseObjectKey(retained.lease_token),
      objectKey,
      "encoded object key remains intact after final db.batch throws",
    );

    bucket.abortedUploads.length = 0;
    const recovered = await sweepAbandonedChatUploads(
      db,
      bucket,
      crashNow + CHAT_UPLOAD_LEASE_MS + 1,
      false,
      limits,
      logger,
    );
    assert.equal(recovered.sessionsAborted, 1);
    assert.equal(recovered.sessionsDeleted, 1);
    assert.deepEqual(bucket.abortedUploads, [{ key: objectKey, uploadId }]);
    assert.equal(db.chatUploadSessions.length, 0, "subsequent GC run aborts R2 and deletes session row");
  }

  // 16. Migration 202612180020_storage_gc_cursors.sql creates table, grants, indexes, and study_batch allowlist (verified in PGlite)
  {
    const cursorMigrationSql = readFileSync(
      new URL("../supabase/migrations/202612180020_storage_gc_cursors.sql", import.meta.url),
      "utf8",
    );
    assert.match(cursorMigrationSql, /create\s+table\s+if\s+not\s+exists\s+study\.storage_gc_cursors/i);
    assert.match(cursorMigrationSql, /chat_attachments\s*\(\s*object_key\s*\)/i);
    assert.match(cursorMigrationSql, /chat_vector_shards\s*\(\s*object_key\s*\)/i);
    assert.match(cursorMigrationSql, /finals_guest_steps\s*\(\s*result_key\s*\)\s+where\s+result_key\s+is\s+not\s+null/i);

    const studyMigrationSql = readFileSync(
      new URL("../supabase/migrations/202612180002_study.sql", import.meta.url),
      "utf8",
    );
    const pg = new PGlite();
    try {
      await pg.exec(`
        do $$
        begin
          if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
          if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
          if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role; end if;
        end
        $$;
      `);
      await pg.exec(studyMigrationSql);
      await pg.exec(cursorMigrationSql);

      const { rows: privRows } = await pg.query<Record<string, boolean>>(`
        select
          has_table_privilege('service_role', 'study.storage_gc_cursors', 'SELECT') as svc_select,
          has_table_privilege('service_role', 'study.storage_gc_cursors', 'INSERT') as svc_insert,
          has_table_privilege('service_role', 'study.storage_gc_cursors', 'UPDATE') as svc_update,
          has_table_privilege('service_role', 'study.storage_gc_cursors', 'DELETE') as svc_delete,
          has_table_privilege('anon', 'study.storage_gc_cursors', 'SELECT') as anon_select,
          has_table_privilege('authenticated', 'study.storage_gc_cursors', 'SELECT') as auth_select
      `);
      for (const [col, val] of Object.entries(privRows[0])) {
        assert.equal(val, col.startsWith("svc_"), `unexpected privilege ${col}=${val}`);
      }

      const { rows: idxRows } = await pg.query<{ indexname: string; indexdef: string }>(`
        select indexname, indexdef
        from pg_indexes
        where schemaname = 'study'
          and indexname in (
            'chat_attachments_object_key',
            'chat_vector_shards_object_key',
            'finals_guest_steps_result_key'
          )
        order by indexname
      `);
      assert.deepEqual(
        idxRows.map((row) => row.indexname),
        [
          "chat_attachments_object_key",
          "chat_vector_shards_object_key",
          "finals_guest_steps_result_key",
        ],
        "all three R2 GC indexes exist in study schema",
      );
      const guestIdx = idxRows.find((r) => r.indexname === "finals_guest_steps_result_key");
      assert.match(guestIdx?.indexdef ?? "", /WHERE\s*\(result_key IS NOT NULL\)/i, "finals_guest_steps_result_key is a partial index");

      // Verify study_batch can upsert and read storage_gc_cursors
      const batchWrite = await pg.query<{ out: Array<{ meta: { changes: number }; success: boolean }> }>(
        "select public.study_batch($1::jsonb) as out",
        [
          JSON.stringify([
            {
              query:
                "INSERT INTO storage_gc_cursors (prefix, cursor, updated_at, last_completed_at, pages_scanned) VALUES (($1->>0), ($1->>1), ($1->>2)::bigint, NULL, ($1->>3)::bigint) ON CONFLICT (prefix) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = EXCLUDED.updated_at, pages_scanned = storage_gc_cursors.pages_scanned + EXCLUDED.pages_scanned",
              args: ["guest-chat/", "after:key-250", 1800000000000, 1],
            },
          ]),
        ],
      );
      assert.equal(batchWrite.rows[0].out[0].success, true);
      const batchRead = await pg.query<{ out: Array<{ results: StorageGcCursorRow[] }> }>(
        "select public.study_batch($1::jsonb) as out",
        [
          JSON.stringify([
            {
              query:
                "SELECT prefix, cursor, updated_at, last_completed_at, pages_scanned FROM storage_gc_cursors WHERE prefix IN (($1->>0))",
              args: ["guest-chat/"],
            },
          ]),
        ],
      );
      assert.equal(batchRead.rows[0].out[0].results.length, 1);
      assert.equal(batchRead.rows[0].out[0].results[0].cursor, "after:key-250");
      assert.equal(Number(batchRead.rows[0].out[0].results[0].pages_scanned), 1);
    } finally {
      await pg.close();
    }
  }

  // 17. Persisted cursors resume beyond key 250 for chat, finals, and guest-steps R2 reconciliation
  {
    const cursorNow = 1_800_700_000_000;
    const oldDate = new Date(cursorNow - CHAT_UPLOAD_LEASE_MS - 60_000);
    const db = new FakeStudyDb();
    const bucket = new FakeR2Bucket(db.events);

    // 280 active objects + 5 orphans beyond key 250 in tutor-chat/
    for (let i = 0; i < 280; i += 1) {
      const key = `tutor-chat/u1/active-${String(i).padStart(4, "0")}`;
      db.chatAttachments.push({
        id: `att-c17-${i}`,
        thread_id: "t-c17",
        user_id: "u1",
        object_key: key,
        status: "ready",
        created_at: oldDate.getTime(),
      });
      bucket.put(key, undefined, oldDate);
    }
    const chatOrphansBeyond250: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const key = `tutor-chat/u1/z-orphan-${String(i).padStart(3, "0")}`;
      chatOrphansBeyond250.push(key);
      bucket.put(key, undefined, oldDate);
    }

    // 260 active PDFs + 4 stale PDFs beyond key 250 in finals/
    const finalsAllowlist = new Set<string>();
    for (let i = 0; i < 260; i += 1) {
      const key = `finals/c1/doc-${String(i).padStart(4, "0")}/${"a".repeat(64)}.pdf`;
      finalsAllowlist.add(key);
      bucket.put(key);
    }
    const finalsOrphansBeyond250: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const key = `finals/z-stale/old-${String(i).padStart(3, "0")}.pdf`;
      finalsOrphansBeyond250.push(key);
      bucket.put(key);
    }

    // 260 active guest steps + 4 expired orphan guest steps beyond key 250 in guest-ai-steps/
    for (let i = 0; i < 260; i += 1) {
      const key = `guest-ai-steps/a-active/b/step-${String(i).padStart(4, "0")}.json`;
      db.finalsGuestSteps.push({
        session_hash: "a-active",
        build_id: "b",
        step_id: `step-${i}`,
        result_key: key,
        expires_at: cursorNow + 7 * 86_400_000,
      });
      bucket.put(key, { expiresAt: String(cursorNow - 1_000) });
    }
    const guestOrphansBeyond250: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const key = `guest-ai-steps/z-orphan/b/step-${String(i).padStart(3, "0")}.json`;
      guestOrphansBeyond250.push(key);
      bucket.put(key, { expiresAt: String(cursorNow - 5_000) });
    }

    const { logger } = makeSilentLogger();
    // Run 1 with maxR2ListPages: 1 so each prefix scans ONLY page 0 (keys 0..249) and saves a cursor
    const run1 = await runStorageGc(
      { db, bucket, sweepExpiredAiAdmissions: db.sweepExpiredAiAdmissions },
      {
        cron: DAILY_CRON,
        dryRun: false,
        now: cursorNow,
        finalsAllowlist,
        limits: { maxR2ListPages: 1 },
        logger,
      },
    );
    assert.equal(run1.errors, 0);
    assert.ok(run1.subrequests <= SAFE_SUBREQUEST_BUDGET);
    assert.equal(run1.counts.finalsR2ObjectsDeleted, 0, "run 1 only scanned active keys 0..249 in finals/");
    assert.equal(run1.counts.guestStepR2OrphansDeleted, 0, "run 1 only scanned active keys 0..249 in guest-ai-steps/");
    assert.equal(run1.counts.chatAttachmentR2OrphansDeleted, 0, "run 1 only scanned active keys 0..249 in tutor-chat/");
    assert.ok(db.storageGcCursors.get(FINALS_R2_PREFIX)?.cursor, "finals/ cursor persisted after page 0");
    assert.ok(db.storageGcCursors.get(GUEST_STEPS_R2_PREFIX)?.cursor, "guest-ai-steps/ cursor persisted after page 0");
    assert.ok(db.storageGcCursors.get("tutor-chat/")?.cursor, "tutor-chat/ cursor persisted after page 0");
    assert.equal(db.storageGcCursors.get("tutor-chat/")?.last_completed_at, null);

    // Run 2 resumes from saved cursors, deletes all orphans beyond key 250, resets cursors to NULL, and sets last_completed_at
    const run2Now = cursorNow + 86_400_000;
    const run2 = await runStorageGc(
      { db, bucket, sweepExpiredAiAdmissions: db.sweepExpiredAiAdmissions },
      {
        cron: DAILY_CRON,
        dryRun: false,
        now: run2Now,
        finalsAllowlist,
        limits: { maxR2ListPages: 1 },
        logger,
      },
    );
    assert.equal(run2.errors, 0);
    assert.ok(run2.subrequests <= SAFE_SUBREQUEST_BUDGET);
    assert.equal(run2.counts.finalsR2ObjectsDeleted, 4, "run 2 deleted finals/ orphans beyond key 250");
    assert.equal(run2.counts.guestStepR2OrphansDeleted, 4, "run 2 deleted guest-ai-steps/ orphans beyond key 250");
    assert.equal(run2.counts.chatAttachmentR2OrphansDeleted, 5, "run 2 deleted tutor-chat/ orphans beyond key 250");
    for (const key of [...finalsOrphansBeyond250, ...guestOrphansBeyond250, ...chatOrphansBeyond250]) {
      assert.ok(!bucket.objects.has(key), `orphan beyond key 250 deleted: ${key}`);
    }
    for (const prefix of ALL_R2_GC_PREFIXES) {
      const row = db.storageGcCursors.get(prefix);
      assert.ok(row, `cursor row exists for ${prefix}`);
      assert.equal(row.cursor, null, `${prefix} cursor reset to NULL on completion`);
      assert.equal(row.last_completed_at, run2Now, `${prefix} last_completed_at recorded`);
    }
    assert.equal(db.storageGcCursors.get("tutor-chat/")?.pages_scanned, 2);
  }

  // 18. Unchecked page is NEVER skipped when budget runs out before active-reference query completes
  {
    const budgetNow = 1_800_800_000_000;
    const oldDate = new Date(budgetNow - CHAT_UPLOAD_LEASE_MS - 60_000);
    const db = new FakeStudyDb();
    const bucket = new FakeR2Bucket(db.events);
    for (let i = 0; i < 6; i += 1) {
      bucket.put(`guest-chat/u1/item-${String(i).padStart(2, "0")}`, undefined, oldDate);
    }
    const { logger } = makeSilentLogger();

    // Budget of 2: 1 for cursor load, 1 for bucket.list (page 0 of size 3) -> 0 left for active-reference DB batch!
    const tightBudget = new StorageGcBudget(2);
    const first = await reconcileChatAttachmentsR2(
      db,
      bucket,
      budgetNow,
      false,
      { ...DEFAULT_STORAGE_GC_LIMITS, r2ListPageSize: 3 },
      tightBudget,
      logger,
    );
    assert.equal(first.deleted, 0, "no deletes when active-reference check could not run");
    assert.equal(
      db.storageGcCursors.get("guest-chat/")?.cursor ?? null,
      null,
      "cursor must NOT advance past unchecked page 0",
    );
    assert.equal(bucket.objects.size, 6, "all 6 objects still present for next run");

    // Next run with adequate budget scans page 0 from key zero and deletes all 6 orphans
    const second = await reconcileChatAttachmentsR2(
      db,
      bucket,
      budgetNow + 1_000,
      false,
      { ...DEFAULT_STORAGE_GC_LIMITS, r2ListPageSize: 3 },
      new StorageGcBudget(20),
      logger,
    );
    assert.equal(second.deleted, 6, "second run deletes page 0 and page 1 orphans without skipping page 0");
    assert.equal(bucket.objects.size, 0);
    assert.equal(db.storageGcCursors.get("guest-chat/")?.cursor, null);
    assert.equal(db.storageGcCursors.get("guest-chat/")?.last_completed_at, budgetNow + 1_000);

    // Same guarantee for reconcileGuestStepsR2
    const db2 = new FakeStudyDb();
    const bucket2 = new FakeR2Bucket(db2.events);
    for (let i = 0; i < 4; i += 1) {
      bucket2.put(`guest-ai-steps/s/b/step-${i}.json`, { expiresAt: String(budgetNow - 5_000) });
    }
    const tightGuest = await reconcileGuestStepsR2(
      db2,
      bucket2,
      budgetNow,
      false,
      { ...DEFAULT_STORAGE_GC_LIMITS, r2ListPageSize: 2 },
      new StorageGcBudget(2),
      logger,
    );
    assert.equal(tightGuest.deleted, 0);
    assert.equal(db2.storageGcCursors.get(GUEST_STEPS_R2_PREFIX)?.cursor ?? null, null, "guest cursor not advanced when active check skipped");
    const nextGuest = await reconcileGuestStepsR2(
      db2,
      bucket2,
      budgetNow + 1_000,
      false,
      { ...DEFAULT_STORAGE_GC_LIMITS, r2ListPageSize: 2 },
      new StorageGcBudget(20),
      logger,
    );
    assert.equal(nextGuest.deleted, 4, "all 4 guest step orphans deleted on next run");
  }

  // 19. Invalid R2 cursor error resets stored cursor, logs warning, resumes from key zero, and does not abort other prefixes
  {
    assert.equal(isInvalidCursorError(new Error("Invalid cursor token")), true);
    assert.equal(isInvalidCursorError(new Error("Simulated R2 list failure")), false);

    const errNow = 1_800_900_000_000;
    const oldDate = new Date(errNow - CHAT_UPLOAD_LEASE_MS - 60_000);
    const db = new FakeStudyDb();
    const bucket = new FakeR2Bucket(db.events);

    const badCursor = "after:expired-token-123";
    bucket.invalidCursors.add(badCursor);
    db.storageGcCursors.set("guest-chat/", {
      prefix: "guest-chat/",
      cursor: badCursor,
      updated_at: errNow - 86_400_000,
      last_completed_at: null,
      pages_scanned: 3,
    });
    bucket.put("guest-chat/u1/orphan-a", undefined, oldDate);
    bucket.put("private-chat/u2/orphan-b", undefined, oldDate);
    bucket.put("tutor-chat/u3/orphan-c", undefined, oldDate);

    const { logger, warnings } = makeSilentLogger();
    const res = await reconcileChatAttachmentsR2(
      db,
      bucket,
      errNow,
      false,
      { ...DEFAULT_STORAGE_GC_LIMITS },
      new StorageGcBudget(20),
      logger,
    );
    assert.equal(res.errors ?? 0, 0, "recovered invalid cursor does not fail the step");
    assert.equal(res.deleted, 3, "resumed from key zero on guest-chat/ and processed all other prefixes");
    assert.ok(
      warnings.some(
        (entry) =>
          entry[0] === "storage_gc_r2_cursor_reset" &&
          (entry[1] as { prefix?: string })?.prefix === "guest-chat/",
      ),
      "structured storage_gc_r2_cursor_reset warning logged",
    );
    assert.equal(db.storageGcCursors.get("guest-chat/")?.cursor, null, "invalid cursor cleared in Postgres");
    assert.equal(bucket.objects.size, 0, "all three prefix orphans deleted");

    // Also verify when budget runs out right after invalid cursor error: cursor is still reset to NULL in Postgres
    const dbTight = new FakeStudyDb();
    const bucketTight = new FakeR2Bucket(dbTight.events);
    bucketTight.invalidCursors.add(badCursor);
    dbTight.storageGcCursors.set(FINALS_R2_PREFIX, {
      prefix: FINALS_R2_PREFIX,
      cursor: badCursor,
      updated_at: errNow - 86_400_000,
      last_completed_at: null,
      pages_scanned: 2,
    });
    const { logger: logger2, warnings: warnings2 } = makeSilentLogger();
    // Budget 3: 1 load + 1 list (throws invalid cursor) + 1 reserved write to persist NULL reset
    await reconcileFinalsR2(
      bucketTight,
      false,
      { ...DEFAULT_STORAGE_GC_LIMITS },
      logger2,
      {
        finalsAllowlist: new Set(["finals/c/doc/" + "a".repeat(64) + ".pdf"]),
        db: dbTight,
        now: errNow,
      },
      new StorageGcBudget(3),
    );
    assert.ok(
      warnings2.some((entry) => entry[0] === "storage_gc_r2_cursor_reset"),
      "finals/ invalid cursor warning logged",
    );
    assert.equal(
      dbTight.storageGcCursors.get(FINALS_R2_PREFIX)?.cursor,
      null,
      "finals/ invalid cursor persisted as NULL even when retry cannot run",
    );
  }

  // 20. Dry-run reads existing cursors to inspect upcoming pages without mutating storage_gc_cursors or R2
  {
    const dryNow = 1_801_000_000_000;
    const oldDate = new Date(dryNow - CHAT_UPLOAD_LEASE_MS - 60_000);
    const db = new FakeStudyDb();
    const bucket = new FakeR2Bucket(db.events);

    bucket.put("guest-chat/u1/a-page0", undefined, oldDate);
    bucket.put("guest-chat/u1/b-page1", undefined, oldDate);
    bucket.put("guest-chat/u1/c-page1", undefined, oldDate);
    db.storageGcCursors.set("guest-chat/", {
      prefix: "guest-chat/",
      cursor: "after:guest-chat/u1/a-page0",
      updated_at: dryNow - 10_000,
      last_completed_at: null,
      pages_scanned: 1,
    });

    const { logger } = makeSilentLogger();
    const summary = await runStorageGc(
      { db, bucket, sweepExpiredAiAdmissions: db.sweepExpiredAiAdmissions },
      {
        cron: DAILY_CRON,
        dryRun: true,
        now: dryNow,
        finalsAllowlist: new Set(["finals/x/doc/" + "a".repeat(64) + ".pdf"]),
        logger,
      },
    );
    assert.equal(summary.errors, 0);
    assert.equal(summary.counts.chatAttachmentR2OrphansDeleted, 2, "dry-run inspects upcoming page from saved cursor (2 keys after a-page0)");
    assert.equal(db.mutations, 0, "dry-run performs zero DB mutations on storage_gc_cursors");
    assert.equal(db.storageGcCursors.get("guest-chat/")?.cursor, "after:guest-chat/u1/a-page0", "saved cursor untouched in dry-run");
    assert.equal(db.storageGcCursors.size, 1, "no new cursor rows inserted in dry-run");
    assert.equal(bucket.objects.size, 3, "no R2 objects deleted in dry-run");
  }

  // 21. Daily-mode subrequest rebalancing uses >21 subrequests within 45 ceiling & rotates chat prefixes
  {
    const rotNow = 1_801_100_000_000;
    const oldDate = new Date(rotNow - CHAT_UPLOAD_LEASE_MS - 60_000);

    // Prefix rotation across consecutive days when updated_at is equal
    const emptyCursors = new Map<string, StorageGcCursorRow>();
    const day0Order = orderedChatPrefixes(emptyCursors, 0);
    const day1Order = orderedChatPrefixes(emptyCursors, 86_400_000);
    const day2Order = orderedChatPrefixes(emptyCursors, 2 * 86_400_000);
    assert.equal(new Set([day0Order[0], day1Order[0], day2Order[0]]).size, 3, "starting chat prefix rotates across 3 consecutive days");

    // Starved prefix (older updated_at) is prioritized first
    const skewed = new Map<string, StorageGcCursorRow>([
      ["guest-chat/", { prefix: "guest-chat/", cursor: null, updated_at: rotNow, last_completed_at: rotNow, pages_scanned: 1 }],
      ["private-chat/", { prefix: "private-chat/", cursor: null, updated_at: rotNow, last_completed_at: rotNow, pages_scanned: 1 }],
    ]);
    assert.equal(orderedChatPrefixes(skewed, rotNow)[0], "tutor-chat/", "unscanned/oldest prefix prioritized first");

    // Daily mode rebalances unused hourly budget to chatR2 (>21 subrequests total, <= SAFE_SUBREQUEST_BUDGET)
    const db = new FakeStudyDb();
    const bucket = new FakeR2Bucket(db.events);
    for (const prefix of CHAT_ATTACHMENT_R2_PREFIXES) {
      for (let i = 0; i < 1500; i += 1) {
        const key = `${prefix}u1/active-${String(i).padStart(4, "0")}`;
        db.chatAttachments.push({
          id: `${prefix}-${i}`,
          thread_id: "t-rot",
          user_id: "u1",
          object_key: key,
          status: "ready",
          created_at: oldDate.getTime(),
        });
        bucket.put(key, undefined, oldDate);
      }
    }
    const { logger } = makeSilentLogger();
    const dbBefore = db.requests;
    const r2Before = bucket.requests;
    const dailySummary = await runStorageGc(
      { db, bucket, sweepExpiredAiAdmissions: db.sweepExpiredAiAdmissions },
      {
        cron: DAILY_CRON,
        dryRun: false,
        now: rotNow,
        finalsAllowlist: new Set(["finals/x/doc/" + "a".repeat(64) + ".pdf"]),
        logger,
      },
    );
    const actualReqs = db.requests - dbBefore + (bucket.requests - r2Before);
    assert.equal(dailySummary.errors, 0);
    assert.equal(actualReqs, dailySummary.subrequests, "daily subrequests match actual DB+R2 requests");
    assert.ok(dailySummary.subrequests > 21, `daily mode should use unused hourly budget (>21), used ${dailySummary.subrequests}`);
    assert.ok(dailySummary.subrequests <= SAFE_SUBREQUEST_BUDGET, `daily mode must stay <= ${SAFE_SUBREQUEST_BUDGET}, used ${dailySummary.subrequests}`);
    for (const prefix of CHAT_ATTACHMENT_R2_PREFIXES) {
      const row = db.storageGcCursors.get(prefix);
      assert.ok(row && row.pages_scanned >= 3, `${prefix} scanned >= 3 pages (>750 keys) in one rebalanced daily run, got ${row?.pages_scanned}`);
    }

    // Full mode also never exceeds SAFE_SUBREQUEST_BUDGET even with heavy backlog
    const fullSummary = await runStorageGc(
      { db, bucket, sweepExpiredAiAdmissions: db.sweepExpiredAiAdmissions },
      {
        cron: "",
        dryRun: false,
        now: rotNow + 86_400_000,
        finalsAllowlist: new Set(["finals/x/doc/" + "a".repeat(64) + ".pdf"]),
        logger,
      },
    );
    assert.equal(fullSummary.errors, 0);
    assert.ok(fullSummary.subrequests <= SAFE_SUBREQUEST_BUDGET, `full mode must stay <= ${SAFE_SUBREQUEST_BUDGET}, used ${fullSummary.subrequests}`);
  }

  // 20. sweepAbandonedChatUploads deletes vector shard R2 objects in both branches, retries partial failures, and respects subrequest caps
  {
    const shardNow = 1_801_200_000_000;
    const oldTime = shardNow - CHAT_UPLOAD_LEASE_MS - 1_000;

    // 20a. Abandoned-session branch: batched shard query, shard R2 deletion, partial-failure retry
    {
      const db = new FakeStudyDb();
      const bucket = new FakeR2Bucket(db.events);
      const shardQueries: string[] = [];
      db.onBatch = (items) => {
        for (const stmt of items) {
          if (stmt.sql.includes("SELECT attachment_id, object_key FROM chat_vector_shards")) {
            shardQueries.push(stmt.sql);
          }
        }
      };

      const okKey = "private-chat/shards/att-ok";
      const okShard1 = `${okKey}/vectors/qwen/0`;
      const okShard2 = `${okKey}/vectors/qwen/1`;
      db.chatAttachments.push({
        id: "att-shard-ok",
        thread_id: "t-shard",
        user_id: "u1",
        object_key: okKey,
        status: "uploading",
        created_at: oldTime,
      });
      db.chatUploadSessions.push({
        attachment_id: "att-shard-ok",
        upload_id: "up-shard-ok",
        state: "open",
        created_at: oldTime,
        lease_token: null,
        lease_at: null,
      });
      db.chatVectorShards.push(
        { attachment_id: "att-shard-ok", model: "qwen", ordinal: 0, object_key: okShard1 },
        { attachment_id: "att-shard-ok", model: "qwen", ordinal: 1, object_key: okShard2 },
      );
      bucket.put(okKey);
      bucket.put(okShard1);
      bucket.put(okShard2);

      const failKey = "private-chat/shards/att-fail";
      const failShard1 = `${failKey}/vectors/qwen/0`;
      const failShard2 = `${failKey}/vectors/qwen/1`;
      db.chatAttachments.push({
        id: "att-shard-fail",
        thread_id: "t-shard",
        user_id: "u1",
        object_key: failKey,
        status: "uploading",
        created_at: oldTime + 1,
      });
      db.chatUploadSessions.push({
        attachment_id: "att-shard-fail",
        upload_id: "up-shard-fail",
        state: "open",
        created_at: oldTime + 1,
        lease_token: null,
        lease_at: null,
      });
      db.chatVectorShards.push(
        { attachment_id: "att-shard-fail", model: "qwen", ordinal: 0, object_key: failShard1 },
        { attachment_id: "att-shard-fail", model: "qwen", ordinal: 1, object_key: failShard2 },
      );
      bucket.put(failKey);
      bucket.put(failShard1);
      bucket.put(failShard2);
      bucket.failDeleteKeys.add(failShard2);

      const { logger } = makeSilentLogger();
      const budget = new StorageGcBudget(STEP_SUBREQUEST_CAPS.chatUploads);
      const limits = { ...DEFAULT_STORAGE_GC_LIMITS, r2DeleteChunkSize: 3 };
      const first = await sweepAbandonedChatUploads(db, bucket, shardNow, false, limits, logger, budget);
      assert.equal(shardQueries.length, 1, "abandoned-session branch uses one batched shard query");
      assert.ok(budget.spent <= STEP_SUBREQUEST_CAPS.chatUploads, "respects chatUploads subrequest cap");
      assert.equal(first.attachmentsDeleted, 1, "only row with all R2 keys deleted is removed from DB");
      assert.equal(first.sessionsDeleted, 1);
      assert.ok(first.errors > 0, "partial shard R2 delete error counted");
      assert.ok(!bucket.objects.has(okKey) && !bucket.objects.has(okShard1) && !bucket.objects.has(okShard2), "all R2 keys deleted for successful row");
      assert.ok(bucket.objects.has(failShard2), "failed shard remains in R2");
      assert.deepEqual(db.chatAttachments.map((r) => r.id), ["att-shard-fail"], "failed row attachment preserved for retry");
      assert.deepEqual(db.chatVectorShards.map((r) => r.attachment_id), ["att-shard-fail", "att-shard-fail"], "failed row shards preserved for retry");
      assert.equal(db.chatUploadSessions.length, 1);
      assert.equal(db.chatUploadSessions[0]?.state, "open", "failed row session restored to open for retry");

      bucket.failDeleteKeys.clear();
      const retryBudget = new StorageGcBudget(STEP_SUBREQUEST_CAPS.chatUploads);
      const retry = await sweepAbandonedChatUploads(db, bucket, shardNow + 1_000, false, limits, logger, retryBudget);
      assert.equal(retry.errors, 0);
      assert.equal(retry.attachmentsDeleted, 1);
      assert.equal(retry.sessionsDeleted, 1);
      assert.ok(!bucket.objects.has(failKey) && !bucket.objects.has(failShard1) && !bucket.objects.has(failShard2), "retry deletes remaining shard and object from R2");
      assert.equal(db.chatAttachments.length, 0);
      assert.equal(db.chatVectorShards.length, 0);
      assert.equal(db.chatUploadSessions.length, 0);
    }

    // 20b. Orphan-attachment branch: batched shard query, shard R2 deletion, partial-failure retry
    {
      const db = new FakeStudyDb();
      const bucket = new FakeR2Bucket(db.events);
      const shardQueries: string[] = [];
      db.onBatch = (items) => {
        for (const stmt of items) {
          if (stmt.sql.includes("SELECT attachment_id, object_key FROM chat_vector_shards")) {
            shardQueries.push(stmt.sql);
          }
        }
      };

      const okKey = "private-chat/orphans/orphan-ok";
      const okShard1 = `${okKey}/vectors/qwen/0`;
      const okShard2 = `${okKey}/vectors/qwen/1`;
      db.chatAttachments.push({
        id: "orphan-shard-ok",
        thread_id: "t-orphan",
        user_id: "u1",
        object_key: okKey,
        status: "uploading",
        created_at: oldTime,
      });
      db.chatVectorShards.push(
        { attachment_id: "orphan-shard-ok", model: "qwen", ordinal: 0, object_key: okShard1 },
        { attachment_id: "orphan-shard-ok", model: "qwen", ordinal: 1, object_key: okShard2 },
      );
      bucket.put(okKey);
      bucket.put(okShard1);
      bucket.put(okShard2);

      const failKey = "private-chat/orphans/orphan-fail";
      const failShard1 = `${failKey}/vectors/qwen/0`;
      const failShard2 = `${failKey}/vectors/qwen/1`;
      db.chatAttachments.push({
        id: "orphan-shard-fail",
        thread_id: "t-orphan",
        user_id: "u1",
        object_key: failKey,
        status: "uploading",
        created_at: oldTime + 1,
      });
      db.chatVectorShards.push(
        { attachment_id: "orphan-shard-fail", model: "qwen", ordinal: 0, object_key: failShard1 },
        { attachment_id: "orphan-shard-fail", model: "qwen", ordinal: 1, object_key: failShard2 },
      );
      bucket.put(failKey);
      bucket.put(failShard1);
      bucket.put(failShard2);
      bucket.failDeleteKeys.add(failShard2);

      const { logger } = makeSilentLogger();
      const budget = new StorageGcBudget(STEP_SUBREQUEST_CAPS.chatUploads);
      const limits = { ...DEFAULT_STORAGE_GC_LIMITS, r2DeleteChunkSize: 3 };
      const first = await sweepAbandonedChatUploads(db, bucket, shardNow, false, limits, logger, budget);
      assert.equal(shardQueries.length, 1, "orphan-attachment branch uses one batched shard query");
      assert.ok(budget.spent <= STEP_SUBREQUEST_CAPS.chatUploads, "orphan branch respects chatUploads subrequest cap");
      assert.equal(first.attachmentsDeleted, 1, "only orphan with all R2 keys deleted is removed");
      assert.ok(first.errors > 0);
      assert.ok(!bucket.objects.has(okKey) && !bucket.objects.has(okShard1) && !bucket.objects.has(okShard2), "orphan object and shards deleted from R2");
      assert.ok(bucket.objects.has(failShard2), "failed orphan shard remains in R2");
      assert.deepEqual(db.chatAttachments.map((r) => r.id), ["orphan-shard-fail"], "failed orphan attachment preserved for retry");
      assert.deepEqual(db.chatVectorShards.map((r) => r.attachment_id), ["orphan-shard-fail", "orphan-shard-fail"], "failed orphan shards preserved for retry");

      bucket.failDeleteKeys.clear();
      const retryBudget = new StorageGcBudget(STEP_SUBREQUEST_CAPS.chatUploads);
      const retry = await sweepAbandonedChatUploads(db, bucket, shardNow + 1_000, false, limits, logger, retryBudget);
      assert.equal(retry.errors, 0);
      assert.equal(retry.attachmentsDeleted, 1);
      assert.ok(!bucket.objects.has(failKey) && !bucket.objects.has(failShard1) && !bucket.objects.has(failShard2), "retry deletes remaining orphan shard from R2");
      assert.equal(db.chatAttachments.length, 0);
      assert.equal(db.chatVectorShards.length, 0);
    }

    // 20c. Subrequest budget limits: sessionBatchLimit reserves shard query + DB batch; tight orphan budgets never starve DB batch
    {
      const db = new FakeStudyDb();
      const bucket = new FakeR2Bucket(db.events);
      for (let i = 0; i < 10; i++) {
        const id = `att-cap-${i}`;
        const key = `private-chat/cap/${id}`;
        const shardKey = `${key}/vectors/qwen/0`;
        db.chatAttachments.push({
          id,
          thread_id: "t-cap",
          user_id: "u1",
          object_key: key,
          status: "uploading",
          created_at: oldTime + i,
        });
        db.chatUploadSessions.push({
          attachment_id: id,
          upload_id: `up-cap-${i}`,
          state: "open",
          created_at: oldTime + i,
          lease_token: null,
          lease_at: null,
        });
        db.chatVectorShards.push({
          attachment_id: id,
          model: "qwen",
          ordinal: 0,
          object_key: shardKey,
        });
        bucket.put(key);
        bucket.put(shardKey);
      }

      const { logger } = makeSilentLogger();
      const budget = new StorageGcBudget(STEP_SUBREQUEST_CAPS.chatUploads);
      const result = await sweepAbandonedChatUploads(
        db,
        bucket,
        shardNow,
        false,
        DEFAULT_STORAGE_GC_LIMITS,
        logger,
        budget,
      );
      assert.equal(result.errors, 0);
      assert.equal(result.sessionsAborted, 6, "sessionBatchLimit caps at budget - 5 (6 of 11)");
      assert.equal(result.sessionsDeleted, 6, "final DB batch succeeds without budget starvation");
      assert.equal(result.attachmentsDeleted, 6);
      assert.equal(budget.spent, STEP_SUBREQUEST_CAPS.chatUploads, "exactly 11 subrequests spent (1 select + 1 claim + 6 aborts + 1 shard select + 1 R2 delete + 1 DB batch)");
      assert.equal(db.requests + bucket.requests, STEP_SUBREQUEST_CAPS.chatUploads);
      assert.equal(db.chatVectorShards.length, 4, "remaining 4 attachments untouched for next run");
    }

    {
      const db = new FakeStudyDb();
      const bucket = new FakeR2Bucket(db.events);
      const orphanKey = "private-chat/tight/orphan-tight";
      const orphanShard = `${orphanKey}/vectors/qwen/0`;
      db.chatAttachments.push({
        id: "orphan-tight",
        thread_id: "t-tight",
        user_id: "u1",
        object_key: orphanKey,
        status: "uploading",
        created_at: oldTime,
      });
      db.chatVectorShards.push({
        attachment_id: "orphan-tight",
        model: "qwen",
        ordinal: 0,
        object_key: orphanShard,
      });
      bucket.put(orphanKey);
      bucket.put(orphanShard);

      const { logger } = makeSilentLogger();
      // With budget = 3, orphan branch cannot safely run select + shard select + R2 delete + DB batch
      const tooTight = new StorageGcBudget(3);
      const skipped = await sweepAbandonedChatUploads(
        db,
        bucket,
        shardNow,
        false,
        DEFAULT_STORAGE_GC_LIMITS,
        logger,
        tooTight,
      );
      assert.equal(skipped.attachmentsDeleted, 0);
      assert.equal(tooTight.spent, 0);
      assert.ok(bucket.objects.has(orphanShard), "tight budget 3 preserves R2 objects and DB rows");

      // With budget = 4, orphan branch runs select + shard select + R2 delete + DB batch cleanly
      const exactBudget = new StorageGcBudget(4);
      const cleaned = await sweepAbandonedChatUploads(
        db,
        bucket,
        shardNow,
        false,
        DEFAULT_STORAGE_GC_LIMITS,
        logger,
        exactBudget,
      );
      assert.equal(cleaned.errors, 0);
      assert.equal(cleaned.attachmentsDeleted, 1);
      assert.equal(exactBudget.spent, 4);
      assert.ok(!bucket.objects.has(orphanKey) && !bucket.objects.has(orphanShard));
      assert.equal(db.chatAttachments.length, 0);
      assert.equal(db.chatVectorShards.length, 0);
    }
  }

  // 22. STEP_SUBREQUEST_CAPS sum stays within SAFE_SUBREQUEST_BUDGET
  {
    const capSum = Object.values(STEP_SUBREQUEST_CAPS).reduce((sum, cap) => sum + cap, 0);
    assert.ok(
      capSum <= SAFE_SUBREQUEST_BUDGET,
      `STEP_SUBREQUEST_CAPS sum (${capSum}) must be <= SAFE_SUBREQUEST_BUDGET (${SAFE_SUBREQUEST_BUDGET})`,
    );
  }

  // 23. sweepAbandonedChatUploads batches vector shard R2 keys with attachment object keys
  {
    const shardNow = 1_801_200_000_000;
    const staleAt = shardNow - CHAT_UPLOAD_LEASE_MS - 60_000;
    const db = new FakeStudyDb();
    const bucket = new FakeR2Bucket(db.events);

    // Multipart abandoned upload with 2 vector shards
    db.chatAttachments.push({
      id: "att-mp-shards",
      thread_id: "t-shards",
      user_id: "tutor:pk:guest:u1",
      object_key: "guest-chat/u1/att-mp-shards",
      status: "uploading",
      created_at: staleAt,
    });
    db.chatUploadSessions.push({
      attachment_id: "att-mp-shards",
      upload_id: "up-mp-shards",
      state: "open",
      created_at: staleAt,
      lease_token: null,
      lease_at: null,
    });
    db.chatVectorShards.push(
      { attachment_id: "att-mp-shards", model: "m1", ordinal: 0, object_key: "guest-chat/u1/att-mp-shards-s0" },
      { attachment_id: "att-mp-shards", model: "m1", ordinal: 1, object_key: "guest-chat/u1/att-mp-shards-s1" },
    );
    // Orphan direct uploading attachment with 2 vector shards
    db.chatAttachments.push({
      id: "att-orphan-shards",
      thread_id: "t-shards",
      user_id: "tutor:pk:guest:u1",
      object_key: "guest-chat/u1/att-orphan-shards",
      status: "uploading",
      created_at: staleAt,
    });
    db.chatVectorShards.push(
      { attachment_id: "att-orphan-shards", model: "m1", ordinal: 0, object_key: "guest-chat/u1/att-orphan-shards-s0" },
      { attachment_id: "att-orphan-shards", model: "m1", ordinal: 1, object_key: "guest-chat/u1/att-orphan-shards-s1" },
    );
    for (const key of [
      "guest-chat/u1/att-mp-shards",
      "guest-chat/u1/att-mp-shards-s0",
      "guest-chat/u1/att-mp-shards-s1",
      "guest-chat/u1/att-orphan-shards",
      "guest-chat/u1/att-orphan-shards-s0",
      "guest-chat/u1/att-orphan-shards-s1",
    ]) {
      bucket.put(key, undefined, new Date(staleAt));
    }

    const { logger } = makeSilentLogger();
    const res = await sweepAbandonedChatUploads(
      db,
      bucket,
      shardNow,
      false,
      { ...DEFAULT_STORAGE_GC_LIMITS },
      logger,
    );
    assert.equal(res.errors, 0);
    assert.equal(res.sessionsAborted, 1);
    assert.equal(res.attachmentsDeleted, 2);
    assert.equal(bucket.objects.size, 0, "all attachment + vector shard R2 keys deleted");
    assert.equal(
      bucket.deleteCalls.length,
      2,
      "1 batched R2 delete for multipart session+shards and 1 batched R2 delete for orphan+shards",
    );
    assert.equal(bucket.deleteCalls[0]?.length, 3, "multipart object + 2 shards deleted in 1 batch");
    assert.equal(bucket.deleteCalls[1]?.length, 3, "orphan object + 2 shards deleted in 1 batch");
  }

  // 24. Hourly runStorageGc sweeps expired guest threads, incomplete uploads, batched R2 keys, and orphaned skills
  {
    const guestNow = 1_801_300_000_000;
    const expiredAt = guestNow - GUEST_CHAT_TTL_MS - 60_000;
    const freshAt = guestNow - 60_000;
    const db = new FakeStudyDb();
    const bucket = new FakeR2Bucket(db.events);

    // Expired guest thread 1: ready attachment + 2 vector shards + history vector + stale run (>125s)
    db.chatThreads.push({
      id: "guest-exp-1",
      owner_id: "tutor:pk:guest:g1",
      updated_at: expiredAt,
      active_run_id: "run-stale-1",
      thread_skill_ids: '["skill-exp-orphan"]',
    });
    db.chatRuns.push({
      id: "run-stale-1",
      thread_id: "guest-exp-1",
      owner_id: "tutor:pk:guest:g1",
      assistant_id: "msg-exp-1",
      status: "running",
      updated_at: guestNow - CHAT_RUN_LEASE_MS - 5_000,
    });
    db.chatMessages.push({ id: "msg-exp-1", thread_id: "guest-exp-1", status: "pending" });
    db.chatHistoryVectors.push({ message_id: "msg-exp-1", thread_id: "guest-exp-1" });
    db.chatAttachments.push({
      id: "att-exp-1",
      thread_id: "guest-exp-1",
      user_id: "tutor:pk:guest:g1",
      object_key: "guest-chat/g1/att-exp-1",
      status: "ready",
      created_at: expiredAt,
    });
    db.chatVectorShards.push(
      { attachment_id: "att-exp-1", model: "m1", ordinal: 0, object_key: "guest-chat/g1/att-exp-1-s0" },
      { attachment_id: "att-exp-1", model: "m1", ordinal: 1, object_key: "guest-chat/g1/att-exp-1-s1" },
    );

    // Expired guest thread 2: incomplete multipart upload (expired lease, so deletable)
    db.chatThreads.push({
      id: "guest-exp-2",
      owner_id: "tutor:pk:guest:g2",
      updated_at: expiredAt + 1000,
      active_run_id: null,
      thread_skill_ids: "[]",
    });
    db.chatAttachments.push({
      id: "att-exp-2",
      thread_id: "guest-exp-2",
      user_id: "tutor:pk:guest:g2",
      object_key: "guest-chat/g2/att-exp-2",
      status: "uploading",
      created_at: expiredAt,
    });
    db.chatUploadSessions.push({
      attachment_id: "att-exp-2",
      upload_id: "up-exp-2",
      state: "open",
      created_at: expiredAt,
      lease_token: null,
      lease_at: null,
    });

    // Expired guest thread 3: BUSY with active run (<125s) -> MUST be preserved
    db.chatThreads.push({
      id: "guest-busy-run",
      owner_id: "tutor:pk:guest:g3",
      updated_at: expiredAt + 2000,
      active_run_id: "run-active-3",
      thread_skill_ids: "[]",
    });
    db.chatRuns.push({
      id: "run-active-3",
      thread_id: "guest-busy-run",
      owner_id: "tutor:pk:guest:g3",
      assistant_id: "msg-busy-3",
      status: "running",
      updated_at: guestNow - 10_000,
    });

    // Expired guest thread 4: BUSY with active direct upload (<1h) -> MUST be preserved
    db.chatThreads.push({
      id: "guest-busy-upload",
      owner_id: "tutor:pk:guest:g4",
      updated_at: expiredAt + 3000,
      active_run_id: null,
      thread_skill_ids: "[]",
    });
    db.chatAttachments.push({
      id: "att-busy-4",
      thread_id: "guest-busy-upload",
      user_id: "tutor:pk:guest:g4",
      object_key: "guest-chat/g4/att-busy-4",
      status: "uploading",
      created_at: freshAt,
    });

    // Active (non-expired) guest thread + signed-in tutor-account expired-looking thread -> MUST be preserved
    db.chatThreads.push(
      {
        id: "guest-fresh",
        owner_id: "tutor:pk:guest:g1",
        updated_at: freshAt,
        active_run_id: null,
        thread_skill_ids: '["skill-exp-ref"]',
      },
      {
        id: "account-old",
        owner_id: "tutor:pk:account:s1",
        updated_at: expiredAt,
        active_run_id: null,
        thread_skill_ids: "[]",
      },
    );
    db.chatHistoryVectors.push({ message_id: "msg-account", thread_id: "account-old" });
    db.chatSkills.push(
      { id: "skill-exp-orphan", owner_id: "tutor:pk:guest:g1", updated_at: expiredAt },
      { id: "skill-exp-ref", owner_id: "tutor:pk:guest:g1", updated_at: expiredAt },
      { id: "skill-account-old", owner_id: "tutor:pk:account:s1", updated_at: expiredAt },
    );

    for (const key of [
      "guest-chat/g1/att-exp-1",
      "guest-chat/g1/att-exp-1-s0",
      "guest-chat/g1/att-exp-1-s1",
      "guest-chat/g2/att-exp-2",
      "guest-chat/g4/att-busy-4",
    ]) {
      bucket.put(key, undefined, new Date(expiredAt));
    }

    const { logger } = makeSilentLogger();
    // Dry-run first: zero mutations, zero R2 calls
    const drySummary = await runStorageGc(
      { db, bucket, sweepExpiredAiAdmissions: db.sweepExpiredAiAdmissions },
      { cron: HOURLY_CRON, dryRun: true, now: guestNow, logger },
    );
    assert.equal(drySummary.errors, 0);
    assert.ok(drySummary.subrequests <= SAFE_SUBREQUEST_BUDGET);
    assert.equal(drySummary.counts.guestThreadsDeleted, 2, "dry-run sees 2 eligible expired guest threads");
    assert.equal(drySummary.counts.guestThreadAttachmentsDeleted, 2);
    assert.equal(drySummary.counts.guestThreadUploadsAborted, 1);
    assert.equal(db.mutations, 0, "dry-run performs 0 DB mutations");
    assert.equal(bucket.deleteCalls.length, 0, "dry-run performs 0 R2 deletes");
    assert.equal(bucket.abortedUploads.length, 0, "dry-run performs 0 R2 aborts");

    // Live hourly run (skip abandoned upload step by running sweepExpiredGuestChats via hourly run)
    const liveSummary = await runStorageGc(
      { db, bucket, sweepExpiredAiAdmissions: db.sweepExpiredAiAdmissions },
      { cron: HOURLY_CRON, dryRun: false, now: guestNow, logger },
    );
    assert.equal(liveSummary.errors, 0);
    assert.ok(
      liveSummary.subrequests <= SAFE_SUBREQUEST_BUDGET,
      `hourly GC must stay <= ${SAFE_SUBREQUEST_BUDGET}, used ${liveSummary.subrequests}`,
    );
    assert.equal(liveSummary.counts.guestThreadsDeleted, 2, "2 expired guest threads deleted");
    assert.equal(liveSummary.counts.guestSkillsDeleted, 1, "orphaned expired guest skill deleted");
    assert.ok(!db.chatThreads.some((t) => t.id === "guest-exp-1" || t.id === "guest-exp-2"));
    assert.ok(db.chatThreads.some((t) => t.id === "guest-busy-run"), "active-run guest thread preserved");
    assert.ok(db.chatThreads.some((t) => t.id === "guest-busy-upload"), "active-upload guest thread preserved");
    assert.ok(db.chatThreads.some((t) => t.id === "guest-fresh"), "fresh guest thread preserved");
    assert.ok(db.chatThreads.some((t) => t.id === "account-old"), "tutor-account thread preserved");
    assert.ok(db.chatHistoryVectors.some((v) => v.thread_id === "account-old"), "non-guest history vector preserved");
    assert.ok(!db.chatHistoryVectors.some((v) => v.thread_id === "guest-exp-1"), "expired guest history vector deleted");
    assert.ok(db.chatSkills.some((s) => s.id === "skill-exp-ref"), "skill referenced by active thread preserved");
    assert.ok(db.chatSkills.some((s) => s.id === "skill-account-old"), "account skill preserved");
    assert.ok(!db.chatSkills.some((s) => s.id === "skill-exp-orphan"), "orphaned expired guest skill deleted");
    assert.ok(!bucket.objects.has("guest-chat/g1/att-exp-1"));
    assert.ok(!bucket.objects.has("guest-chat/g1/att-exp-1-s0"));
    assert.ok(!bucket.objects.has("guest-chat/g1/att-exp-1-s1"));
    assert.ok(!bucket.objects.has("guest-chat/g2/att-exp-2"));
    assert.ok(bucket.objects.has("guest-chat/g4/att-busy-4"), "active-upload R2 object preserved");
    assert.equal(
      bucket.abortedUploads.some((u) => u.uploadId === "up-exp-2"),
      true,
      "incomplete multipart upload on expired guest thread aborted",
    );
  }

  // 25. sweepExpiredGuestChats respects tight StorageGcBudget without exceeding cap
  {
    const budgetNow = 1_801_400_000_000;
    const expiredAt = budgetNow - GUEST_CHAT_TTL_MS - 60_000;
    const db = new FakeStudyDb();
    const bucket = new FakeR2Bucket(db.events);
    bucket.objects.set("guest-chat/tight/att-tight-1", {
      key: "guest-chat/tight/att-tight-1",
    });
    db.chatThreads.push({
      id: "guest-tight-1",
      owner_id: "tutor:pk:guest:tight",
      updated_at: expiredAt,
      active_run_id: null,
      thread_skill_ids: "[]",
    });
    db.chatAttachments.push({
      id: "att-tight-1",
      thread_id: "guest-tight-1",
      user_id: "tutor:pk:guest:tight",
      object_key: "guest-chat/tight/att-tight-1",
      status: "uploading",
      created_at: expiredAt,
    });
    db.chatUploadSessions.push({
      attachment_id: "att-tight-1",
      upload_id: "up-tight-1",
      state: "open",
      created_at: expiredAt,
      lease_token: null,
      lease_at: null,
    });
    const { logger } = makeSilentLogger();
    // Budget of 3: 1 select + 1 prepare/claim + 1 reserve; R2 deletion needs the
    // reserved subrequest, so DB rows must be preserved for a later GC retry.
    const tightBudget = new StorageGcBudget(3);
    const res = await sweepExpiredGuestChats(
      db,
      bucket,
      budgetNow,
      false,
      { ...DEFAULT_STORAGE_GC_LIMITS },
      logger,
      tightBudget,
    );
    assert.equal(res.errors, 0);
    assert.equal(res.threadsDeleted, 0, "R2-first deletion must not remove DB rows without R2 deletes");
    assert.equal(res.uploadsAborted, 0, "no R2 abort once budget exhausted");
    assert.ok(tightBudget.spent <= 3, "never exceeds budget");
    const retainedThread = db.chatThreads.find((t) => t.id === "guest-tight-1");
    assert.ok(retainedThread, "expired guest thread preserved for later GC retry");
    assert.equal(retainedThread.active_run_id, null, "claim restored after skipped R2 deletion");
    assert.ok(bucket.objects.has("guest-chat/tight/att-tight-1"), "R2 object preserved with DB row");
    const retained = db.chatUploadSessions.find((s) => s.attachment_id === "att-tight-1");
    assert.ok(retained, "upload session preserved with retained attachment");
    assert.equal(retained.state, "open");
  }

  // 26. Default bundled catalog with loadCourseRevisions verifies all 5 active courses and age-gates retired snapshots
  {
    const gcNow = 1_801_500_000_000;
    const oldUploaded = new Date(gcNow - CORPUS_SNAPSHOT_RETENTION_GRACE_MS - 60_000);
    const boundaryUploaded = new Date(gcNow - CORPUS_SNAPSHOT_RETENTION_GRACE_MS);
    const recentUploaded = new Date(gcNow - CORPUS_SNAPSHOT_RETENTION_GRACE_MS + 60_000);
    const invalidUploaded = new Date(Number.NaN);

    const inactiveSet = new Set<string>(courseStatus.inactiveCourseIds);
    const activeCourseIds = courseStatus.courseIds.filter((id) => !inactiveSet.has(id));
    assert.equal(activeCourseIds.length, 5, "course-status.json defines 5 active courses");

    const manifests: Record<string, string> = {};
    const revisions: Record<string, string> = {};
    const activeSnapshots = new Map<string, string>();
    const retiredOldSnapshots = new Map<string, string>();
    const retiredRecentSnapshots = new Map<string, string>();
    const retiredBoundarySnapshots = new Map<string, string>();
    const retiredNoTsSnapshots = new Map<string, string>();
    const retiredInvalidTsSnapshots = new Map<string, string>();

    for (let i = 0; i < courses.length; i += 1) {
      const courseId = courses[i].id;
      const entry = findCourse(courseId);
      assert.ok(entry?.data?.documents?.length, `bundled course ${courseId} has documents`);
      manifests[courseId] = await catalogManifest(
        entry.data.documents.map((doc) => ({ id: doc.id, sha256: doc.sha256, pages: doc.pages })),
      );
      const revHex = String(i + 1).repeat(64);
      revisions[courseId] = revHex;
      activeSnapshots.set(courseId, activeFinalsSnapshotKey(courseId, revHex));
      retiredOldSnapshots.set(courseId, activeFinalsSnapshotKey(courseId, `a${String(i).repeat(63)}`));
      retiredRecentSnapshots.set(courseId, activeFinalsSnapshotKey(courseId, `b${String(i).repeat(63)}`));
      retiredBoundarySnapshots.set(courseId, activeFinalsSnapshotKey(courseId, `c${String(i).repeat(63)}`));
      retiredNoTsSnapshots.set(courseId, activeFinalsSnapshotKey(courseId, `d${String(i).repeat(63)}`));
      retiredInvalidTsSnapshots.set(courseId, activeFinalsSnapshotKey(courseId, `e${String(i).repeat(63)}`));
    }

    const seedBucket = () => {
      const bucket = new FakeR2Bucket([]);
      for (const courseId of activeCourseIds) {
        bucket.put(activeSnapshots.get(courseId)!, undefined, oldUploaded);
        bucket.put(retiredOldSnapshots.get(courseId)!, undefined, oldUploaded);
        bucket.put(retiredRecentSnapshots.get(courseId)!, undefined, recentUploaded);
        bucket.put(retiredBoundarySnapshots.get(courseId)!, undefined, boundaryUploaded);
        bucket.put(retiredNoTsSnapshots.get(courseId)!);
        bucket.put(retiredInvalidTsSnapshots.get(courseId)!, undefined, invalidUploaded);
      }
      return bucket;
    };

    // Dry-run mode counts all 5 expired retired snapshots without mutating R2.
    {
      const bucket = seedBucket();
      const initialSize = bucket.objects.size;
      const { logger } = makeSilentLogger();
      const budget = new StorageGcBudget(STEP_SUBREQUEST_CAPS.finalsR2);
      let requestedCourses: string[] | undefined;
      const dryResult = await reconcileFinalsR2(
        bucket,
        true,
        { ...DEFAULT_STORAGE_GC_LIMITS },
        logger,
        {
          now: gcNow,
          loadCourseRevisions: async (courseIds) => {
            requestedCourses = courseIds;
            return { manifests, revisions };
          },
        },
        budget,
      );
      assert.ok(requestedCourses, "loadCourseRevisions called for default bundled catalog");
      for (const courseId of activeCourseIds) {
        assert.ok(requestedCourses.includes(courseId), `loadCourseRevisions requested ${courseId}`);
      }
      assert.equal(dryResult.deleted, activeCourseIds.length, "dry-run counts all 5 expired retired snapshots");
      assert.equal(bucket.objects.size, initialSize, "dry-run does not mutate R2");
      assert.equal(
        budget.spent,
        COURSE_REVISION_LOADER_SUBREQUESTS + 1,
        "dry-run spends 1 revision query + 1 R2 list subrequest",
      );
      assert.ok(budget.spent <= STEP_SUBREQUEST_CAPS.finalsR2);
    }

    // Live mode deletes retired >24h snapshots for all 5 active courses and preserves active/recent/boundary/unverified timestamps.
    {
      const bucket = seedBucket();
      const { logger } = makeSilentLogger();
      const budget = new StorageGcBudget(STEP_SUBREQUEST_CAPS.finalsR2);
      const liveResult = await reconcileFinalsR2(
        bucket,
        false,
        { ...DEFAULT_STORAGE_GC_LIMITS },
        logger,
        {
          now: gcNow,
          // Also verify array-of-records return shape.
          loadCourseRevisions: async (courseIds) =>
            courseIds.map((id) => ({ id, manifest: manifests[id], revision: revisions[id] })),
        },
        budget,
      );
      assert.equal(liveResult.deleted, activeCourseIds.length, "live mode deletes 5 expired retired snapshots");
      assert.equal(
        budget.spent,
        COURSE_REVISION_LOADER_SUBREQUESTS + 2,
        "live mode spends 1 revision query + 1 R2 list + 1 R2 batch delete",
      );
      assert.ok(budget.spent <= STEP_SUBREQUEST_CAPS.finalsR2);
      for (const courseId of activeCourseIds) {
        assert.ok(bucket.objects.has(activeSnapshots.get(courseId)!), `${courseId}: active snapshot preserved`);
        assert.ok(!bucket.objects.has(retiredOldSnapshots.get(courseId)!), `${courseId}: retired >24h snapshot deleted`);
        assert.ok(bucket.objects.has(retiredRecentSnapshots.get(courseId)!), `${courseId}: within-24h snapshot preserved`);
        assert.ok(bucket.objects.has(retiredBoundarySnapshots.get(courseId)!), `${courseId}: exact 24h boundary snapshot preserved`);
        assert.ok(bucket.objects.has(retiredNoTsSnapshots.get(courseId)!), `${courseId}: missing timestamp snapshot preserved`);
        assert.ok(bucket.objects.has(retiredInvalidTsSnapshots.get(courseId)!), `${courseId}: invalid timestamp snapshot preserved`);
      }
    }
  }

  // 27. Production Worker shape (bundled courses without static revision + stripped emptyCourse) combines revision lookup into one courses query
  {
    const gcNow = 1_801_600_000_000;
    const oldUploaded = new Date(gcNow - CORPUS_SNAPSHOT_RETENTION_GRACE_MS - 60_000);
    const docA = { id: "doc-a", sha256: "a".repeat(64), pages: 12 };
    const docB = { id: "doc-b", sha256: "b".repeat(64), pages: 18 };
    const bundledRev = "1".repeat(64);
    const bundledOldRev = "2".repeat(64);
    const strippedRev = "3".repeat(64);
    const strippedOldRev = "4".repeat(64);

    const prodCatalog = {
      courses: [{ id: "bundled-active" }, { id: "public-health-policy" }],
      findCourse: (id: string) => {
        if (id === "bundled-active") {
          // Production bundled shape: non-empty documents and NO static revision field.
          return { data: { documents: [docA] } };
        }
        return { data: { documents: [] } };
      },
    };
    const bundledManifest = await catalogManifest([docA]);
    const strippedRows = [
      {
        course: "public-health-policy",
        id: docB.id,
        sha256: docB.sha256,
        pages: docB.pages,
        r2_key: `finals/public-health-policy/${docB.id}/${docB.sha256}.pdf`,
      },
    ];
    const strippedManifest = await catalogManifest([docB]);

    const bundledActivePdf = `finals/bundled-active/${docA.id}/${docA.sha256}.pdf`;
    const bundledStalePdf = `finals/bundled-active/old/${docB.sha256}.pdf`;
    const bundledActiveSnap = activeFinalsSnapshotKey("bundled-active", bundledRev);
    const bundledOldSnap = activeFinalsSnapshotKey("bundled-active", bundledOldRev);
    const strippedActivePdf = strippedRows[0].r2_key;
    const strippedActiveSnap = activeFinalsSnapshotKey("public-health-policy", strippedRev);
    const strippedOldSnap = activeFinalsSnapshotKey("public-health-policy", strippedOldRev);

    const bucket = new FakeR2Bucket([]);
    for (const key of [
      bundledActivePdf,
      bundledStalePdf,
      bundledActiveSnap,
      bundledOldSnap,
      strippedActivePdf,
      strippedActiveSnap,
      strippedOldSnap,
    ]) {
      bucket.put(key, undefined, oldUploaded);
    }

    let documentQueryCourses: string[] | undefined;
    let courseQueryCourses: string[] | undefined;
    let revisionLoaderCalls = 0;
    const budget = new StorageGcBudget(STEP_SUBREQUEST_CAPS.finalsR2);
    const { logger } = makeSilentLogger();
    const res = await reconcileFinalsR2(
      bucket,
      false,
      { ...DEFAULT_STORAGE_GC_LIMITS },
      logger,
      {
        catalog: prodCatalog,
        now: gcNow,
        loadCatalogDocumentKeys: async (courseIds, opts) => {
          documentQueryCourses = courseIds;
          courseQueryCourses = [...new Set([...courseIds, ...(opts?.revisionCourseIds ?? [])])];
          return {
            documents: strippedRows,
            manifests: {
              "public-health-policy": strippedManifest,
              "bundled-active": bundledManifest,
            },
            revisions: {
              "public-health-policy": strippedRev,
              "bundled-active": bundledRev,
            },
          };
        },
        loadCourseRevisions: async () => {
          revisionLoaderCalls += 1;
          return { manifests: {}, revisions: {} };
        },
      },
      budget,
    );

    assert.deepEqual(documentQueryCourses, ["public-health-policy"], "documents queried only for emptyCourses");
    assert.deepEqual(
      courseQueryCourses,
      ["public-health-policy", "bundled-active"],
      "courses queried once for both empty and bundled courses",
    );
    assert.equal(revisionLoaderCalls, 0, "separate loadCourseRevisions not called when combined with loadCatalogDocumentKeys");
    assert.equal(res.deleted, 3, "deletes bundled stale PDF + bundled retired snapshot + stripped retired snapshot");
    assert.equal(
      budget.spent,
      CATALOG_LOADER_SUBREQUESTS + 2,
      "combined lookup spends 2 loader subrequests + 1 R2 list + 1 R2 delete",
    );
    assert.ok(budget.spent <= STEP_SUBREQUEST_CAPS.finalsR2);
    assert.ok(bucket.objects.has(bundledActivePdf));
    assert.ok(!bucket.objects.has(bundledStalePdf));
    assert.ok(bucket.objects.has(bundledActiveSnap));
    assert.ok(!bucket.objects.has(bundledOldSnap));
    assert.ok(bucket.objects.has(strippedActivePdf));
    assert.ok(bucket.objects.has(strippedActiveSnap));
    assert.ok(!bucket.objects.has(strippedOldSnap));
  }

  // 28. Fail-closed bundled revision verification: manifest mismatch, invalid revision, and loader error preserve snapshots without blocking PDF cleanup
  {
    const gcNow = 1_801_700_000_000;
    const oldUploaded = new Date(gcNow - CORPUS_SNAPSHOT_RETENTION_GRACE_MS - 60_000);
    const docA = { id: "doc-a", sha256: "a".repeat(64), pages: 10 };
    const docB = { id: "doc-b", sha256: "b".repeat(64), pages: 20 };
    const manifestA = await catalogManifest([docA]);
    const manifestB = await catalogManifest([docB]);

    const twoCourseCatalog = {
      courses: [{ id: "good-course" }, { id: "bad-course" }],
      findCourse: (id: string) =>
        id === "good-course" ? { data: { documents: [docA] } } : { data: { documents: [docB] } },
    };

    const goodRev = "1".repeat(64);
    const goodOldSnap = activeFinalsSnapshotKey("good-course", "2".repeat(64));
    const goodActiveSnap = activeFinalsSnapshotKey("good-course", goodRev);
    const goodActivePdf = `finals/good-course/${docA.id}/${docA.sha256}.pdf`;
    const badRev = "3".repeat(64);
    const badOldSnap = activeFinalsSnapshotKey("bad-course", "4".repeat(64));
    const badActiveSnap = activeFinalsSnapshotKey("bad-course", badRev);
    const badActivePdf = `finals/bad-course/${docB.id}/${docB.sha256}.pdf`;
    const badStalePdf = `finals/bad-course/stale/${docA.sha256}.pdf`;

    const makeBucket = () => {
      const bucket = new FakeR2Bucket([]);
      for (const key of [
        goodActivePdf,
        goodActiveSnap,
        goodOldSnap,
        badActivePdf,
        badStalePdf,
        badActiveSnap,
        badOldSnap,
      ]) {
        bucket.put(key, undefined, oldUploaded);
      }
      return bucket;
    };

    // 28a. Manifest mismatch on bad-course preserves all bad-course snapshots, cleans bad-course stale PDF, and cleans good-course retired snapshot.
    {
      const bucket = makeBucket();
      const { logger, warnings } = makeSilentLogger();
      const res = await reconcileFinalsR2(
        bucket,
        false,
        { ...DEFAULT_STORAGE_GC_LIMITS },
        logger,
        {
          catalog: twoCourseCatalog,
          now: gcNow,
          loadCourseRevisions: async () => ({
            manifests: { "good-course": manifestA, "bad-course": "f".repeat(64) },
            revisions: { "good-course": goodRev, "bad-course": badRev },
          }),
        },
      );
      assert.equal(res.deleted, 2, "deletes good-course retired snapshot + bad-course stale PDF");
      assert.ok(!bucket.objects.has(goodOldSnap), "verified course retired snapshot deleted");
      assert.ok(bucket.objects.has(goodActiveSnap), "verified course active snapshot preserved");
      assert.ok(!bucket.objects.has(badStalePdf), "bad-course stale PDF still cleaned");
      assert.ok(bucket.objects.has(badActivePdf), "bad-course active PDF preserved");
      assert.ok(bucket.objects.has(badActiveSnap), "mismatched-manifest course active snapshot preserved");
      assert.ok(bucket.objects.has(badOldSnap), "mismatched-manifest course old snapshot preserved");
      assert.ok(
        warnings.some((w) => w[0] === "storage_gc_course_revisions_unverified"),
        "logs structured warning on manifest mismatch",
      );
    }

    // 28b. Invalid revision on bad-course preserves all bad-course snapshots while verified course cleans normally.
    {
      const bucket = makeBucket();
      const { logger, warnings } = makeSilentLogger();
      const res = await reconcileFinalsR2(
        bucket,
        false,
        { ...DEFAULT_STORAGE_GC_LIMITS },
        logger,
        {
          catalog: twoCourseCatalog,
          now: gcNow,
          loadCourseRevisions: async () => ({
            manifests: { "good-course": manifestA, "bad-course": manifestB },
            revisions: { "good-course": goodRev, "bad-course": "not-a-valid-sha" },
          }),
        },
      );
      assert.equal(res.deleted, 2, "deletes good-course retired snapshot + bad-course stale PDF");
      assert.ok(!bucket.objects.has(goodOldSnap));
      assert.ok(bucket.objects.has(badOldSnap), "invalid-revision course old snapshot preserved");
      assert.ok(bucket.objects.has(badActiveSnap), "invalid-revision course active snapshot preserved");
      assert.ok(
        warnings.some((w) => w[0] === "storage_gc_course_revisions_unverified"),
        "logs structured warning on invalid revision",
      );
    }

    // 28c. Loader error preserves all snapshots for all courses while still allowing bundled PDF cleanup.
    {
      const bucket = makeBucket();
      const { logger, warnings } = makeSilentLogger();
      const res = await reconcileFinalsR2(
        bucket,
        false,
        { ...DEFAULT_STORAGE_GC_LIMITS },
        logger,
        {
          catalog: twoCourseCatalog,
          now: gcNow,
          loadCourseRevisions: async () => {
            throw new Error("Simulated Supabase outage");
          },
        },
      );
      assert.equal(res.deleted, 1, "loader error still cleans bundled stale PDF only");
      assert.ok(!bucket.objects.has(badStalePdf));
      assert.ok(bucket.objects.has(goodOldSnap), "loader error preserves good-course old snapshot");
      assert.ok(bucket.objects.has(badOldSnap), "loader error preserves bad-course old snapshot");
      assert.ok(
        warnings.some((w) => w[0] === "storage_gc_course_revisions_load_failed"),
        "logs structured warning on revision loader failure",
      );
    }
  }

  // 29. Budget exhaustion on revision loader and full runStorageGc subrequest budget compliance
  {
    const gcNow = 1_801_800_000_000;
    const oldUploaded = new Date(gcNow - CORPUS_SNAPSHOT_RETENTION_GRACE_MS - 60_000);
    const docA = { id: "doc-a", sha256: "a".repeat(64), pages: 10 };
    const manifestA = await catalogManifest([docA]);
    const revA = "1".repeat(64);
    const oldSnap = activeFinalsSnapshotKey("bundled", "2".repeat(64));
    const activeSnap = activeFinalsSnapshotKey("bundled", revA);
    const activePdf = `finals/bundled/${docA.id}/${docA.sha256}.pdf`;
    const catalog = {
      courses: [{ id: "bundled" }],
      findCourse: () => ({ data: { documents: [docA] } }),
    };

    // Zero-budget exhausts before calling loadCourseRevisions.
    {
      const bucket = new FakeR2Bucket([]);
      bucket.put(activePdf, undefined, oldUploaded);
      bucket.put(activeSnap, undefined, oldUploaded);
      bucket.put(oldSnap, undefined, oldUploaded);
      const { logger, warnings } = makeSilentLogger();
      let called = false;
      const budget = new StorageGcBudget(0);
      const res = await reconcileFinalsR2(
        bucket,
        false,
        { ...DEFAULT_STORAGE_GC_LIMITS },
        logger,
        {
          catalog,
          now: gcNow,
          loadCourseRevisions: async () => {
            called = true;
            return { manifests: { bundled: manifestA }, revisions: { bundled: revA } };
          },
        },
        budget,
      );
      assert.equal(called, false, "revision loader skipped when budget exhausted");
      assert.equal(res.deleted, 0);
      assert.equal(budget.spent, 0);
      assert.ok(bucket.objects.has(oldSnap), "budget exhaustion preserves snapshots");
      assert.ok(
        warnings.some((w) => w[0] === "storage_gc_course_revisions_budget_exhausted"),
        "logs structured warning on revision budget exhaustion",
      );
    }

    // runStorageGc in daily mode forwards loadCourseRevisions and stays within SAFE_SUBREQUEST_BUDGET.
    {
      const db = new FakeStudyDb();
      const bucket = new FakeR2Bucket(db.events);
      const manifests: Record<string, string> = {};
      const revisions: Record<string, string> = {};
      const firstCourse = courses[0].id;
      const entry = findCourse(firstCourse)!;
      manifests[firstCourse] = await catalogManifest(
        entry.data.documents.map((doc) => ({ id: doc.id, sha256: doc.sha256, pages: doc.pages })),
      );
      revisions[firstCourse] = "5".repeat(64);
      const activeKey = activeFinalsSnapshotKey(firstCourse, revisions[firstCourse]);
      const retiredKey = activeFinalsSnapshotKey(firstCourse, "6".repeat(64));
      bucket.put(activeKey, undefined, oldUploaded);
      bucket.put(retiredKey, undefined, oldUploaded);

      const { logger } = makeSilentLogger();
      const summary = await runStorageGc(
        {
          db,
          bucket,
          sweepExpiredAiAdmissions: db.sweepExpiredAiAdmissions,
          loadCourseRevisions: async () => ({ manifests, revisions }),
        },
        { cron: DAILY_CRON, dryRun: false, now: gcNow, logger },
      );
      assert.equal(summary.errors, 0);
      assert.equal(summary.counts.finalsR2ObjectsDeleted, 1, "daily runStorageGc deletes expired retired snapshot");
      assert.ok(bucket.objects.has(activeKey), "daily runStorageGc preserves active snapshot");
      assert.ok(!bucket.objects.has(retiredKey), "daily runStorageGc deletes retired snapshot");
      assert.ok(summary.subrequests <= SAFE_SUBREQUEST_BUDGET, "daily runStorageGc stays within SAFE_SUBREQUEST_BUDGET");
    }
  }

  // 30. sweepExpiredGuestChats acquires quota:guest-chat locks and preserves all child rows if ownership changes before delete batch
  {
    const raceNow = 1_801_500_000_000;
    const expiredAt = raceNow - GUEST_CHAT_TTL_MS - 60_000;
    const guestOwner = "tutor:pk:guest:race-guest";
    const accountOwner = "tutor:pk:account:race-student";
    const db = new FakeStudyDb();
    const bucket = new FakeR2Bucket(db.events);
    db.chatThreads.push({
      id: "guest-race-1",
      owner_id: guestOwner,
      updated_at: expiredAt,
      active_run_id: null,
      thread_skill_ids: "[]",
    });
    db.chatMessages.push({ id: "msg-race-1", thread_id: "guest-race-1", status: "complete" });
    db.chatMessageReasoning.push({ message_id: "msg-race-1" });
    db.chatRuns.push({
      id: "run-race-1",
      thread_id: "guest-race-1",
      owner_id: guestOwner,
      assistant_id: "msg-race-1",
      status: "complete",
      updated_at: expiredAt,
    });
    db.chatAttachments.push({
      id: "att-race-1",
      thread_id: "guest-race-1",
      user_id: guestOwner,
      object_key: null,
      status: "uploading",
      created_at: expiredAt,
    });
    db.chatUploadSessions.push({
      attachment_id: "att-race-1",
      upload_id: "up-race-1",
      state: "open",
      created_at: expiredAt,
      lease_token: null,
      lease_at: null,
    });
    db.chatUploadParts.push({ attachment_id: "att-race-1", part_number: 1, etag: "etag-1" });
    db.chatAttachmentChunks.push({ id: "chk-race-1", attachment_id: "att-race-1", ordinal: 0, content: "hello" });
    db.chatVectorShards.push({ attachment_id: "att-race-1", model: "m", ordinal: 0, object_key: "" });
    db.chatQuizzes.push({ id: "quiz-race-1", thread_id: "guest-race-1" });
    db.chatQuizAttempts.push({ id: "qa-race-1", quiz_id: "quiz-race-1" });
    db.chatCheckpoints.push({ id: "cp-race-1", thread_id: "guest-race-1" });
    db.chatHistoryVectors.push({ message_id: "msg-race-1", thread_id: "guest-race-1" });

    const observedLocks: string[][] = [];
    db.onBatch = (stmts, lockKeys) => {
      observedLocks.push(lockKeys);
      if (stmts.some((s) => s.sql.includes("DELETE FROM chat_threads"))) {
        // Simulate concurrent ownership transfer right before the delete batch executes
        const t = db.chatThreads.find((row) => row.id === "guest-race-1");
        if (t) t.owner_id = accountOwner;
        const a = db.chatAttachments.find((row) => row.id === "att-race-1");
        if (a) a.user_id = accountOwner;
      }
    };

    const { logger } = makeSilentLogger();
    const res = await sweepExpiredGuestChats(
      db,
      bucket,
      raceNow,
      false,
      { ...DEFAULT_STORAGE_GC_LIMITS },
      logger,
    );
    assert.equal(res.threadsDeleted, 0, "owner-mismatched thread must not be deleted");
    assert.equal(res.attachmentsDeleted, 0, "owner-mismatched attachment must not be deleted");
    assert.equal(res.uploadsAborted, 0, "owner-mismatched multipart upload must not be aborted");
    assert.ok(
      observedLocks.some((keys) => keys.includes("quota:guest-chat")),
      "sweepExpiredGuestChats must acquire quota:guest-chat advisory lock",
    );
    assert.equal(
      observedLocks.filter((keys) => keys.includes("quota:guest-chat")).length >= 2,
      true,
      "both reserve and delete batches must acquire quota:guest-chat",
    );
    assert.equal(db.chatThreads.length, 1, "transferred thread must remain intact");
    assert.equal(db.chatMessages.length, 1, "transferred thread messages must remain intact");
    assert.equal(db.chatMessageReasoning.length, 1, "transferred message reasoning must remain intact");
    assert.equal(db.chatRuns.length, 1, "transferred runs must remain intact");
    assert.equal(db.chatAttachments.length, 1, "transferred attachments must remain intact");
    assert.equal(db.chatAttachmentChunks.length, 1, "transferred attachment chunks must remain intact");
    assert.equal(db.chatVectorShards.length, 1, "transferred vector shards must remain intact");
    assert.equal(db.chatUploadParts.length, 1, "transferred upload parts must remain intact");
    assert.equal(db.chatUploadSessions[0]?.state, "open", "transferred upload session must not flip to deleting");
    assert.equal(db.chatQuizzes.length, 1, "transferred quizzes must remain intact");
    assert.equal(db.chatQuizAttempts.length, 1, "transferred quiz attempts must remain intact");
    assert.equal(db.chatCheckpoints.length, 1, "transferred checkpoints must remain intact");
    assert.equal(db.chatHistoryVectors.length, 1, "transferred history vectors must remain intact");
    assert.equal(bucket.abortedUploads.length, 0, "no multipart abort when thread delete matched 0 rows");
  }

  // 31. Signed-in account inactive-thread chat_history_vectors retention sweep
  {
    const db = new FakeStudyDb();
    const vecNow = 1_805_000_000_000;
    const staleAt = vecNow - ACCOUNT_HISTORY_VECTOR_RETENTION_MS - 60_000;
    const freshAt = vecNow - ACCOUNT_HISTORY_VECTOR_RETENTION_MS + 60_000;

    db.chatThreads.push(
      { id: "acct-stale", owner_id: "tutor:pk:account:u1", updated_at: staleAt, active_run_id: null, thread_skill_ids: "[]" },
      { id: "acct-running", owner_id: "tutor:pk:account:u2", updated_at: staleAt, active_run_id: "run-1", thread_skill_ids: "[]" },
      { id: "acct-fresh", owner_id: "tutor:pk:account:u3", updated_at: freshAt, active_run_id: null, thread_skill_ids: "[]" },
    );
    db.chatMessages.push(
      { id: "msg-stale-1", thread_id: "acct-stale", status: "complete" },
      { id: "msg-stale-2", thread_id: "acct-stale", status: "complete" },
      { id: "msg-running-1", thread_id: "acct-running", status: "complete" },
      { id: "msg-fresh-1", thread_id: "acct-fresh", status: "complete" },
    );
    db.chatHistoryVectors.push(
      { message_id: "msg-stale-1", thread_id: "acct-stale" },
      { message_id: "msg-stale-2", thread_id: "acct-stale" },
      { message_id: "msg-orphan-1", thread_id: "deleted-thread" },
      { message_id: "msg-running-1", thread_id: "acct-running" },
      { message_id: "msg-fresh-1", thread_id: "acct-fresh" },
    );

    const dryRes = await sweepStaleChatHistoryVectors(
      db,
      vecNow,
      true,
      { ...DEFAULT_STORAGE_GC_LIMITS },
      new StorageGcBudget(STEP_SUBREQUEST_CAPS.historyVectors),
    );
    assert.equal(dryRes.vectorsDeleted, 3, "dry-run counts 2 stale account vectors + 1 orphan vector");
    assert.equal(db.mutations, 0, "dry-run must not mutate chat_history_vectors");

    const liveRes = await sweepStaleChatHistoryVectors(
      db,
      vecNow,
      false,
      { ...DEFAULT_STORAGE_GC_LIMITS },
      new StorageGcBudget(STEP_SUBREQUEST_CAPS.historyVectors),
    );
    assert.equal(liveRes.vectorsDeleted, 3, "live sweep deletes 2 stale account vectors + 1 orphan vector");
    assert.deepEqual(
      db.chatHistoryVectors.map((v) => v.message_id).sort(),
      ["msg-fresh-1", "msg-running-1"],
      "fresh and active-run account thread vectors must be preserved",
    );
    assert.equal(db.chatMessages.length, 4, "chat_messages must remain intact for full-text search");
  }

  // 32. Unreviewed needs_owner report snapshot/proposal pruning and expiration
  {
    const db = new FakeStudyDb();
    const repNow = 1_806_000_000_000;
    const staleNeedsOwnerAt = repNow - UNREVIEWED_REPORT_RETENTION_MS - 60_000;
    const recentNeedsOwnerAt = repNow - UNREVIEWED_REPORT_RETENTION_MS + 60_000;
    const recentResolvedAt = repNow - REPORT_RETENTION_GRACE_MS + 60_000;
    const oldResolvedAt = repNow - REPORT_RETENTION_GRACE_MS - 60_000;

    db.finalsQuestionReports.push(
      { id: "rep-stale-owner", status: "needs_owner", updated_at: staleNeedsOwnerAt },
      { id: "rep-recent-owner", status: "needs_owner", updated_at: recentNeedsOwnerAt },
      { id: "rep-recent-resolved", status: "corrected", updated_at: recentResolvedAt },
      { id: "rep-old-resolved", status: "no_change", updated_at: oldResolvedAt },
    );
    for (const r of db.finalsQuestionReports) {
      db.finalsReportSnapshots.push({ report_id: r.id, item: "{}" });
      db.finalsReportProposals.push({ report_id: r.id, proposal: "{}", created_at: r.updated_at });
    }

    const dryRes = await sweepResolvedReportArtifacts(
      db,
      repNow,
      true,
      { ...DEFAULT_STORAGE_GC_LIMITS },
      new StorageGcBudget(STEP_SUBREQUEST_CAPS.reports),
    );
    assert.equal(dryRes.snapshotsDeleted, 2, "dry-run counts stale needs_owner + old resolved snapshots");
    assert.equal(dryRes.proposalsDeleted, 2, "dry-run counts stale needs_owner + old resolved proposals");
    assert.equal(dryRes.reportsExpired, 1, "dry-run counts 1 stale needs_owner report to expire");
    assert.equal(db.mutations, 0, "dry-run must not mutate report rows");

    const liveRes = await sweepResolvedReportArtifacts(
      db,
      repNow,
      false,
      { ...DEFAULT_STORAGE_GC_LIMITS },
      new StorageGcBudget(STEP_SUBREQUEST_CAPS.reports),
    );
    assert.equal(liveRes.snapshotsDeleted, 2);
    assert.equal(liveRes.proposalsDeleted, 2);
    assert.equal(liveRes.reportsExpired, 1);
    assert.deepEqual(
      db.finalsReportSnapshots.map((s) => s.report_id).sort(),
      ["rep-recent-owner", "rep-recent-resolved"],
      "recent needs_owner (<30d) and recent resolved (<7d) snapshots must be preserved",
    );
    assert.deepEqual(
      db.finalsReportProposals.map((p) => p.report_id).sort(),
      ["rep-recent-owner", "rep-recent-resolved"],
      "recent needs_owner (<30d) and recent resolved (<7d) proposals must be preserved",
    );
    const expiredRow = db.finalsQuestionReports.find((r) => r.id === "rep-stale-owner");
    assert.equal(expiredRow?.status, "expired", "stale needs_owner report must transition to expired status");
    assert.ok(expiredRow?.detail?.includes("Expired"), "expired report must carry clear expired detail");
  }

  console.log("Storage GC unit, integration, safety, dry-run, and idempotency checks passed.");
}

await main();
