import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { courses, findCourse } from "../lib/finals/catalog";
import {
  buildActiveFinalsPdfAllowlist,
  CHAT_UPLOAD_LEASE_MS,
  DAILY_CRON,
  HOURLY_CRON,
  isDryRunEnabled,
  reconcileFinalsR2,
  REPORT_RETENTION_GRACE_MS,
  resolveGcMode,
  runStorageGc,
  type StorageGcBucket,
  type StorageGcDb,
  type StorageGcLogger,
  type StorageGcR2ListOptions,
  type StorageGcSummary,
  type StudyPreparedStatement,
  type StudyStatementResult,
} from "../lib/storage-gc";

type AiAdmissionRow = { call_id: string; scope_key: string; window_start: number; expires_at: number };
type AiActiveRow = { call_id: string; scope_key: string; expires_at: number };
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
  object_key: string;
  status: string;
  created_at: number;
};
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
type QuestionReportRow = { id: string; status: string; updated_at: number };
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
  "chat_history_vectors",
  "chat_vector_shards",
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
  finalsGuestSteps: GuestStepRow[] = [];
  chatAttachments: ChatAttachmentRow[] = [];
  chatUploadSessions: ChatUploadSessionRow[] = [];
  chatUploadParts: ChatUploadPartRow[] = [];
  chatVectorShards: ChatVectorShardRow[] = [];
  finalsQuestionReports: QuestionReportRow[] = [];
  finalsReportSnapshots: ReportSnapshotRow[] = [];
  finalsReportProposals: ReportProposalRow[] = [];
  finalsAttempts: Array<{ id: string }> = [{ id: "active-attempt-1" }];
  events: string[] = [];
  mutations = 0;

  prepare(sql: string): FakeStatement {
    return new FakeStatement(this, sql);
  }

  async batch<T = Record<string, unknown>>(items: FakeStatement[]): Promise<StudyStatementResult<T>[]> {
    assert.ok(items.length <= 500, "study_batch limit <= 500 statements");
    return items.map((stmt) => this.execute(stmt) as StudyStatementResult<T>);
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
      /\b(finals_[a-z_]+|chat_[a-z_]+)\b/i,
      `study_batch SQL must reference finals_* or chat_* table: ${trimmed}`,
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
    if (sql === "DELETE FROM finals_guest_steps WHERE session_hash = ? AND build_id = ? AND step_id = ? AND expires_at <= ?") {
      const [sessionHash, buildId, stepId, now] = args as [string, string, string, number];
      const before = this.finalsGuestSteps.length;
      this.finalsGuestSteps = this.finalsGuestSteps.filter(
        (r) => !(r.session_hash === sessionHash && r.build_id === buildId && r.step_id === stepId && r.expires_at <= now),
      );
      const changes = before - this.finalsGuestSteps.length;
      if (changes > 0) {
        this.mutations += changes;
        this.events.push(`db:delete:finals_guest_steps:${sessionHash}/${buildId}/${stepId}`);
      }
      return { results: [], meta: { changes }, success: true };
    }
    if (sql.startsWith("SELECT result_key FROM finals_guest_steps WHERE result_key IN (")) {
      const now = args[args.length - 1] as number;
      const keys = new Set(args.slice(0, -1) as string[]);
      const rows = this.finalsGuestSteps
        .filter((r) => r.result_key !== null && keys.has(r.result_key) && r.expires_at > now)
        .map((r) => ({ result_key: r.result_key }));
      return { results: rows, meta: { changes: rows.length }, success: true };
    }

    // 4. Abandoned chat uploads
    if (sql.startsWith("SELECT s.attachment_id, s.upload_id, s.state, s.created_at, s.lease_at, a.object_key, a.status AS attachment_status FROM chat_upload_sessions s")) {
      const [c1, c2, c3, c4, limit] = args as [number, number, number, number, number];
      const rows = this.chatUploadSessions
        .map((s) => ({ s, a: this.chatAttachments.find((att) => att.id === s.attachment_id) ?? null }))
        .filter(({ s, a }) => {
          const attOk = a === null || (a.status === "uploading" && a.created_at < c1);
          const sessionOk =
            (s.state === "open" && s.created_at < c2) ||
            (["part", "completing", "deleting"].includes(s.state) &&
              s.lease_at !== null &&
              s.lease_at < c3 &&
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
        }));
      return { results: rows, meta: { changes: rows.length }, success: true };
    }
    if (sql.startsWith("UPDATE chat_upload_sessions SET state = 'deleting', lease_token = ?, lease_at = ?")) {
      const [token, now, attachmentId, c1, c2, c3] = args as [string, number, string, number, number, number];
      const row = this.chatUploadSessions.find((s) => s.attachment_id === attachmentId);
      if (
        row &&
        ((row.state === "open" && row.created_at < c1) ||
          (["part", "completing", "deleting"].includes(row.state) &&
            row.lease_at !== null &&
            row.lease_at < c2 &&
            row.created_at < c3))
      ) {
        row.state = "deleting";
        row.lease_token = token;
        row.lease_at = now;
        this.mutations += 1;
        this.events.push(`db:lease:deleting:${attachmentId}`);
        return { results: [], meta: { changes: 1 }, success: true };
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

    // 5. Resolved report snapshots & proposals
    if (sql.startsWith("SELECT COUNT(*) AS count FROM ( SELECT s.report_id FROM finals_report_snapshots s")) {
      const [cutoff, limit] = args as [number, number];
      const terminal = new Set(["corrected", "no_change", "rolled_back"]);
      const reportMap = new Map(this.finalsQuestionReports.map((r) => [r.id, r]));
      const count = Math.min(
        limit,
        this.finalsReportSnapshots.filter((s) => {
          const r = reportMap.get(s.report_id);
          return r && terminal.has(r.status) && r.updated_at < cutoff;
        }).length,
      );
      return { results: [{ count }], meta: { changes: 1 }, success: true };
    }
    if (sql.startsWith("SELECT COUNT(*) AS count FROM ( SELECT p.report_id FROM finals_report_proposals p")) {
      const [cutoff, limit] = args as [number, number];
      const terminal = new Set(["corrected", "no_change", "rolled_back"]);
      const reportMap = new Map(this.finalsQuestionReports.map((r) => [r.id, r]));
      const count = Math.min(
        limit,
        this.finalsReportProposals.filter((p) => {
          const r = reportMap.get(p.report_id);
          return r && terminal.has(r.status) && r.updated_at < cutoff;
        }).length,
      );
      return { results: [{ count }], meta: { changes: 1 }, success: true };
    }
    if (sql.startsWith("DELETE FROM finals_report_snapshots WHERE report_id IN")) {
      const [cutoff, limit] = args as [number, number];
      const terminal = new Set(["corrected", "no_change", "rolled_back"]);
      const reportMap = new Map(this.finalsQuestionReports.map((r) => [r.id, r]));
      const ids = new Set(
        this.finalsReportSnapshots
          .filter((s) => {
            const r = reportMap.get(s.report_id);
            return r && terminal.has(r.status) && r.updated_at < cutoff;
          })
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
      const [cutoff, limit] = args as [number, number];
      const terminal = new Set(["corrected", "no_change", "rolled_back"]);
      const reportMap = new Map(this.finalsQuestionReports.map((r) => [r.id, r]));
      const ids = new Set(
        this.finalsReportProposals
          .filter((p) => {
            const r = reportMap.get(p.report_id);
            return r && terminal.has(r.status) && r.updated_at < cutoff;
          })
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

    throw new Error(`Unhandled SQL in FakeStudyDb: ${sql}`);
  }
}

type FakeR2Entry = {
  key: string;
  customMetadata?: Record<string, string>;
};

class FakeR2Bucket implements StorageGcBucket {
  objects = new Map<string, FakeR2Entry>();
  abortedUploads: Array<{ key: string; uploadId: string }> = [];
  deletedKeys: string[] = [];
  failDeleteKeys = new Set<string>();
  events: string[];

  constructor(events: string[]) {
    this.events = events;
  }

  put(key: string, customMetadata?: Record<string, string>) {
    this.objects.set(key, { key, customMetadata });
  }

  async list(options?: StorageGcR2ListOptions): Promise<R2Objects> {
    const prefix = options?.prefix ?? "";
    const limit = options?.limit ?? 1000;
    const startIndex = options?.cursor ? Number(options.cursor) : 0;
    const includeCustom = options?.include?.includes("customMetadata") ?? false;
    const matching = [...this.objects.values()]
      .filter((entry) => entry.key.startsWith(prefix))
      .sort((a, b) => a.key.localeCompare(b.key));
    const slice = matching.slice(startIndex, startIndex + limit);
    const nextIndex = startIndex + slice.length;
    const truncated = nextIndex < matching.length;
    const objects = slice.map(
      (entry) =>
        ({
          key: entry.key,
          ...(includeCustom && entry.customMetadata ? { customMetadata: entry.customMetadata } : {}),
        }) as R2Object,
    );
    return (
      truncated
        ? { objects, truncated: true, cursor: String(nextIndex), delimitedPrefixes: [] }
        : { objects, truncated: false, delimitedPrefixes: [] }
    ) as R2Objects;
  }

  async head(key: string): Promise<R2Object | null> {
    const entry = this.objects.get(key);
    return entry ? ({ key: entry.key } as R2Object) : null;
  }

  async delete(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const key of list) {
      if (this.failDeleteKeys.has(key)) {
        throw new Error(`Simulated R2 delete failure for ${key}`);
      }
      this.objects.delete(key);
      this.deletedKeys.push(key);
      this.events.push(`r2:delete:${key}`);
    }
  }

  resumeMultipartUpload(key: string, uploadId: string): Pick<R2MultipartUpload, "abort"> {
    return {
      abort: async () => {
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

  // 1. AI admissions & active (5 expired, 2 unexpired each)
  for (let i = 0; i < 5; i++) {
    db.finalsAiAdmissions.push({ call_id: `exp-adm-${i}`, scope_key: "global", window_start: now - 120_000, expires_at: now - i });
    db.finalsAiActive.push({ call_id: `exp-act-${i}`, scope_key: "global", expires_at: now - i });
  }
  db.finalsAiAdmissions.push({ call_id: "live-adm-1", scope_key: "global", window_start: now, expires_at: now + 60_000 });
  db.finalsAiActive.push({ call_id: "live-act-1", scope_key: "global", expires_at: now + 60_000 });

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
  bucket.put(supersededKey1);
  bucket.put(supersededKey2);
  bucket.put(legacyKey);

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
      orphanExpiredR2,
      activeReferencedExpiredMetaR2,
      unexpiredR2,
      noMetaR2,
    },
  };
}

async function main() {
  // 1. Verify wrangler.jsonc triggers.crons configuration
  const wranglerConfig = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
  assert.ok(Array.isArray(wranglerConfig.triggers?.crons), "wrangler.jsonc declares triggers.crons");
  assert.ok(wranglerConfig.triggers.crons.includes(HOURLY_CRON), "wrangler.jsonc includes hourly cron");
  assert.ok(wranglerConfig.triggers.crons.includes(DAILY_CRON), "wrangler.jsonc includes daily cron");

  // 2. Verify worker/index.ts exports scheduled handler
  const workerSource = readFileSync(new URL("../worker/index.ts", import.meta.url), "utf8");
  assert.match(workerSource, /async\s+scheduled\s*\(/, "worker/index.ts exports scheduled() handler");
  assert.match(workerSource, /runStorageGc/, "worker/index.ts invokes runStorageGc");

  // 3. Verify cron mode resolution & dry-run parsing
  assert.equal(resolveGcMode(HOURLY_CRON), "hourly");
  assert.equal(resolveGcMode(DAILY_CRON), "daily");
  assert.equal(resolveGcMode(""), "full");
  assert.equal(isDryRunEnabled("true"), true);
  assert.equal(isDryRunEnabled("1"), true);
  assert.equal(isDryRunEnabled("false"), false);
  assert.equal(isDryRunEnabled(undefined), false);

  // 4. Verify active catalog PDF allowlist covers all courses (including public-health-policy)
  const { allowlist, emptyCourses } = buildActiveFinalsPdfAllowlist();
  assert.equal(emptyCourses.size, 0, "all courses in Node catalog have documents");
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
      { db, bucket },
      { cron: "", dryRun: true, now, limits: { dbBatchSize: 2, r2ListPageSize: 3 }, logger },
    );
    assert.equal(summary.dryRun, true);
    assert.equal(summary.errors, 0);
    assert.equal(summaries.length, 1, "dry-run emits structured summary log");
    assert.equal(summary.counts.finalsAiAdmissions, 5);
    assert.equal(summary.counts.finalsAiActive, 5);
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
    assert.equal(bucket.deletedKeys.length, 0, "dry-run performs zero R2 deletions");
    assert.equal(bucket.abortedUploads.length, 0, "dry-run performs zero multipart aborts");
    assert.deepEqual(new Set(bucket.objects.keys()), initialR2Keys, "dry-run leaves R2 unchanged");
  }

  // 6. Full live sweep + safety invariants + idempotency
  {
    const { db, bucket, keys } = populateTestState(now);
    const { logger, summaries } = makeSilentLogger();
    const first = await runStorageGc(
      { db, bucket },
      { cron: "", dryRun: false, now, limits: { dbBatchSize: 2, r2ListPageSize: 3 }, logger },
    );

    assert.equal(first.errors, 0, "first sweep completes without errors");
    assert.equal(summaries.length, 1);
    assert.equal(first.counts.finalsAiAdmissions, 5);
    assert.equal(first.counts.finalsAiActive, 5);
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

    // Verify unexpired rows survived
    assert.deepEqual(db.finalsAiAdmissions.map((r) => r.call_id), ["live-adm-1"]);
    assert.deepEqual(db.finalsAiActive.map((r) => r.call_id), ["live-act-1"]);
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
      { db, bucket },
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
    const summary = await runStorageGc({ db, bucket }, { cron: HOURLY_CRON, dryRun: false, now, logger });
    assert.equal(summary.errors, 1, "R2 delete error recorded");
    assert.equal(summary.counts.finalsGuestStepsRows, 0, "DB row not deleted when R2 delete fails");
    assert.equal(db.finalsGuestSteps.length, 1, "DB row retained for retry");
  }

  console.log("Storage GC unit, integration, safety, dry-run, and idempotency checks passed.");
}

await main();
