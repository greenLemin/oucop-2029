import { createClient } from "@supabase/supabase-js";

export const DEFAULT_BATCH_SIZE = 100;
export const DEFAULT_UPLOAD_STALE_MS = 60 * 60 * 1000; // 1 hour
export const DEFAULT_REPORT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const MAX_STUDY_BATCH_STATEMENTS = 200; // Strictly below study_batch's 500-statement limit

export const LEGACY_CORPUS_PREFIXES = ["finals-corpus/", "finals-index/"] as const;
const LEGACY_CORPUS_KEY_PATTERN = /(?:-draft\.bin|-vectors\.bin|(?:^|\/)corpus\.json)$/;

export type StudyResult<T = Record<string, unknown>> = {
  results: T[];
  meta: { changes: number };
  success: boolean;
};

export type CompiledStatement = {
  query: string;
  args: unknown[];
};

export interface StudyStatement {
  readonly sql: string;
  readonly values: unknown[];
  bind(...args: unknown[]): StudyStatement;
  compile(): CompiledStatement;
  all<T = Record<string, unknown>>(): Promise<StudyResult<T>>;
  run<T = Record<string, unknown>>(): Promise<StudyResult<T>>;
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>;
}

export interface StudyClient {
  prepare(sql: string): StudyStatement;
  batch<T = Record<string, unknown>>(items: StudyStatement[]): Promise<StudyResult<T>[]>;
}

export interface GcR2Bucket {
  list(options?: R2ListOptions): Promise<Pick<R2Objects, "objects" | "truncated">>;
  delete(keys: string | string[]): Promise<void>;
  head(key: string): Promise<Pick<R2Object, "key" | "size"> | null>;
  resumeMultipartUpload(
    key: string,
    uploadId: string,
  ): Pick<R2MultipartUpload, "abort">;
}

export type CategoryGcResult = {
  deleted: number;
  r2Deleted?: number;
  r2Aborted?: number;
  skipped: number;
  error?: string;
};

export type StorageGcSummary = {
  startedAt: number;
  durationMs: number;
  cron?: string;
  scheduledTime?: number;
  batchSize: number;
  ok: boolean;
  categories: {
    finals_guest_steps: CategoryGcResult;
    chat_upload_sessions: CategoryGcResult;
    finals_ai_admissions: CategoryGcResult;
    finals_ai_active: CategoryGcResult;
    finals_report_snapshots: CategoryGcResult;
    finals_report_proposals: CategoryGcResult;
    legacy_finals_corpus_r2: CategoryGcResult;
  };
};

export type StorageGcOptions = {
  bucket: GcR2Bucket;
  study: StudyClient;
  now?: number;
  batchSize?: number;
  uploadStaleMs?: number;
  reportRetentionMs?: number;
  cron?: string;
  scheduledTime?: number;
  logger?: Pick<Console, "log" | "error">;
};

export function compileStudySql(sql: string, values: unknown[]): CompiledStatement {
  let index = 0;
  const args = values.map((value) =>
    value instanceof ArrayBuffer
      ? [...new Uint8Array(value)]
      : ArrayBuffer.isView(value)
        ? [
            ...new Uint8Array(
              value.buffer,
              value.byteOffset,
              value.byteLength,
            ),
          ]
        : value,
  );
  const query = sql
    .replace(/\bAS ([a-z]\w*[A-Z]\w*)\b/g, 'AS "$1"')
    .replace(/\?/g, () => {
      const i = index++;
      const value = args[i];
      if (value == null) return "NULL";
      if (Array.isArray(value)) return "($1->" + i + ")";
      const ref = "($1->>" + i + ")";
      return typeof value === "number" ? ref + "::bigint" : ref;
    });
  if (index !== args.length) throw new Error("Study parameter mismatch");
  return { query, args };
}

export function createStudyClientFromEnv(env: {
  SUPABASE_URL: string;
  SUPABASE_SECRET_KEY: string;
}): StudyClient {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });

  async function executeBatch<T = Record<string, unknown>>(
    items: StudyStatement[],
  ): Promise<StudyResult<T>[]> {
    if (!items.length) return [];
    const { data, error } = await supabase.rpc("study_batch", {
      statements: items.map((item) => item.compile()),
    });
    if (error) {
      throw new Error(`study_batch failed (${error.code ?? "unknown"}): ${error.message}`);
    }
    return data as StudyResult<T>[];
  }

  class BoundStatement implements StudyStatement {
    constructor(
      readonly sql: string,
      readonly values: unknown[] = [],
    ) {}
    bind(...args: unknown[]): StudyStatement {
      return new BoundStatement(this.sql, args);
    }
    compile(): CompiledStatement {
      return compileStudySql(this.sql, this.values);
    }
    async all<T = Record<string, unknown>>(): Promise<StudyResult<T>> {
      return (await executeBatch<T>([this]))[0];
    }
    run<T = Record<string, unknown>>(): Promise<StudyResult<T>> {
      return this.all<T>();
    }
    async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
      const row = (await this.all<T>()).results[0];
      return column
        ? ((row as Record<string, T>)?.[column] ?? null)
        : (row ?? null);
    }
  }

  return {
    prepare: (sql: string) => new BoundStatement(sql),
    batch: executeBatch,
  };
}

async function runBatched(
  study: StudyClient,
  statements: StudyStatement[],
  chunkSize = MAX_STUDY_BATCH_STATEMENTS,
): Promise<StudyResult[]> {
  const results: StudyResult[] = [];
  for (let i = 0; i < statements.length; i += chunkSize) {
    const chunk = statements.slice(i, i + chunkSize);
    results.push(...(await study.batch(chunk)));
  }
  return results;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isIdempotentAbortError(error: unknown): boolean {
  const msg = errorMessage(error).toLowerCase();
  return (
    msg.includes("nosuchupload") ||
    msg.includes("no such upload") ||
    msg.includes("not found") ||
    msg.includes("does not exist") ||
    msg.includes("already aborted") ||
    msg.includes("404")
  );
}

export function isLegacyCorpusKey(key: string): boolean {
  return (
    LEGACY_CORPUS_PREFIXES.some((prefix) => key.startsWith(prefix)) &&
    LEGACY_CORPUS_KEY_PATTERN.test(key)
  );
}

async function sweepExpiredGuestSteps(
  study: StudyClient,
  bucket: GcR2Bucket,
  now: number,
  batchSize: number,
): Promise<CategoryGcResult> {
  type StepRow = {
    session_hash: string;
    build_id: string;
    step_id: string;
    lease_token: string | null;
    lease_until: number;
    result_key: string | null;
  };

  const { results: rows } = await study
    .prepare(
      `SELECT session_hash, build_id, step_id, lease_token, lease_until, result_key
       FROM finals_guest_steps
       WHERE expires_at <= ?
       ORDER BY expires_at ASC
       LIMIT ?`,
    )
    .bind(now, batchSize)
    .all<StepRow>();

  let skipped = 0;
  let r2Deleted = 0;
  const readyToDeleteRows: StepRow[] = [];
  const r2Errors: string[] = [];

  for (const row of rows) {
    if (row.lease_token && Number(row.lease_until) > now) {
      skipped += 1;
      continue;
    }
    if (row.result_key) {
      try {
        await bucket.delete(row.result_key);
        r2Deleted += 1;
      } catch (error) {
        r2Errors.push(`${row.result_key}: ${errorMessage(error)}`);
        continue;
      }
    }
    readyToDeleteRows.push(row);
  }

  let deleted = 0;
  if (readyToDeleteRows.length > 0) {
    const deleteStatements = readyToDeleteRows.map((row) =>
      study
        .prepare(
          `DELETE FROM finals_guest_steps
           WHERE session_hash = ? AND build_id = ? AND step_id = ?
             AND expires_at <= ? AND (lease_token IS NULL OR lease_until <= ?)`,
        )
        .bind(row.session_hash, row.build_id, row.step_id, now, now),
    );
    const results = await runBatched(study, deleteStatements);
    for (const res of results) {
      deleted += Number(res.meta?.changes ?? 0);
    }
  }

  return {
    deleted,
    r2Deleted,
    skipped,
    ...(r2Errors.length > 0 ? { error: `R2 delete failed for ${r2Errors.length} guest step(s): ${r2Errors[0]}` } : {}),
  };
}

async function sweepStaleChatUploads(
  study: StudyClient,
  bucket: GcR2Bucket,
  now: number,
  batchSize: number,
  uploadStaleMs: number,
): Promise<CategoryGcResult> {
  const cutoff = now - uploadStaleMs;
  let deleted = 0;
  let r2Deleted = 0;
  let r2Aborted = 0;
  let skipped = 0;
  const itemErrors: string[] = [];

  const activeCountRow = await study
    .prepare(
      `SELECT COUNT(*) AS count
       FROM chat_upload_sessions
       WHERE state != 'complete'
         AND (created_at > ? OR (lease_at IS NOT NULL AND lease_at > ?))`,
    )
    .bind(cutoff, cutoff)
    .first<{ count: number | string }>();
  skipped += Number(activeCountRow?.count ?? 0);

  // 1. Stale incomplete multipart upload sessions (>1h past creation and >1h past lease)
  type StaleSessionRow = {
    attachment_id: string;
    upload_id: string;
    state: string;
    object_key: string | null;
    attachment_status: string | null;
  };
  const { results: staleSessions } = await study
    .prepare(
      `SELECT s.attachment_id, s.upload_id, s.state, a.object_key, a.status AS attachment_status
       FROM chat_upload_sessions s
       LEFT JOIN chat_attachments a ON a.id = s.attachment_id
       WHERE s.state != 'complete'
         AND s.created_at <= ?
         AND (s.lease_at IS NULL OR s.lease_at <= ?)
       ORDER BY s.created_at ASC
       LIMIT ?`,
    )
    .bind(cutoff, cutoff, batchSize)
    .all<StaleSessionRow>();

  let remaining = batchSize;
  for (const row of staleSessions) {
    if (remaining <= 0) break;
    const token = crypto.randomUUID();
    const lock = await study
      .prepare(
        `UPDATE chat_upload_sessions
         SET state = 'deleting', lease_token = ?, lease_at = ?
         WHERE attachment_id = ?
           AND state != 'complete'
           AND created_at <= ?
           AND (lease_at IS NULL OR lease_at <= ?)`,
      )
      .bind(token, now, row.attachment_id, cutoff, cutoff)
      .run();

    if (Number(lock.meta?.changes ?? 0) !== 1) {
      skipped += 1;
      continue;
    }

    try {
      const attachmentStillUploading =
        row.attachment_status === null || row.attachment_status === "uploading";

      if (attachmentStillUploading && row.object_key) {
        try {
          await bucket.resumeMultipartUpload(row.object_key, row.upload_id).abort();
          r2Aborted += 1;
        } catch (error) {
          if (!isIdempotentAbortError(error)) {
            throw error;
          }
        }

        const { results: shards } = await study
          .prepare("SELECT object_key FROM chat_vector_shards WHERE attachment_id = ?")
          .bind(row.attachment_id)
          .all<{ object_key: string }>();

        const keysToDelete = [
          ...shards.map((shard) => shard.object_key),
          row.object_key,
        ];
        if (keysToDelete.length > 0) {
          await bucket.delete(keysToDelete);
          r2Deleted += keysToDelete.length;
        }
      }

      if (attachmentStillUploading) {
        await runBatched(study, [
          study
            .prepare("DELETE FROM chat_vector_shards WHERE attachment_id = ?")
            .bind(row.attachment_id),
          study
            .prepare("DELETE FROM chat_upload_parts WHERE attachment_id = ?")
            .bind(row.attachment_id),
          study
            .prepare("DELETE FROM chat_upload_sessions WHERE attachment_id = ? AND lease_token = ?")
            .bind(row.attachment_id, token),
          study
            .prepare("DELETE FROM chat_attachment_chunks WHERE attachment_id = ?")
            .bind(row.attachment_id),
          study
            .prepare("DELETE FROM chat_attachments WHERE id = ? AND status = 'uploading'")
            .bind(row.attachment_id),
        ]);
      } else {
        // Attachment already completed; only prune stale upload session metadata.
        await runBatched(study, [
          study
            .prepare("DELETE FROM chat_upload_parts WHERE attachment_id = ?")
            .bind(row.attachment_id),
          study
            .prepare("DELETE FROM chat_upload_sessions WHERE attachment_id = ? AND lease_token = ?")
            .bind(row.attachment_id, token),
        ]);
      }

      deleted += 1;
      remaining -= 1;
    } catch (error) {
      itemErrors.push(`${row.attachment_id}: ${errorMessage(error)}`);
      await study
        .prepare(
          `UPDATE chat_upload_sessions
           SET state = ?, lease_token = NULL, lease_at = NULL
           WHERE attachment_id = ? AND lease_token = ?`,
        )
        .bind(row.state === "deleting" ? "open" : row.state, row.attachment_id, token)
        .run()
        .catch(() => undefined);
    }
  }

  // 2. Completed upload session metadata older than stale threshold (never touches chat_attachments or R2)
  if (remaining > 0) {
    const { results: completedSessions } = await study
      .prepare(
        `SELECT attachment_id
         FROM chat_upload_sessions
         WHERE state = 'complete' AND created_at <= ?
         ORDER BY created_at ASC
         LIMIT ?`,
      )
      .bind(cutoff, remaining)
      .all<{ attachment_id: string }>();

    if (completedSessions.length > 0) {
      const statements: StudyStatement[] = [];
      for (const row of completedSessions) {
        statements.push(
          study
            .prepare("DELETE FROM chat_upload_parts WHERE attachment_id = ?")
            .bind(row.attachment_id),
          study
            .prepare("DELETE FROM chat_upload_sessions WHERE attachment_id = ? AND state = 'complete'")
            .bind(row.attachment_id),
        );
      }
      const results = await runBatched(study, statements);
      for (let i = 1; i < results.length; i += 2) {
        const removed = Number(results[i]?.meta?.changes ?? 0);
        deleted += removed;
        remaining -= removed;
      }
    }
  }

  // 3. Orphaned 'uploading' chat_attachments (>1h old) with no chat_upload_sessions row
  if (remaining > 0) {
    type OrphanRow = { id: string; object_key: string };
    const { results: orphans } = await study
      .prepare(
        `SELECT a.id, a.object_key
         FROM chat_attachments a
         LEFT JOIN chat_upload_sessions s ON s.attachment_id = a.id
         WHERE a.status = 'uploading'
           AND a.created_at <= ?
           AND s.attachment_id IS NULL
         ORDER BY a.created_at ASC
         LIMIT ?`,
      )
      .bind(cutoff, remaining)
      .all<OrphanRow>();

    for (const orphan of orphans) {
      try {
        const { results: shards } = await study
          .prepare("SELECT object_key FROM chat_vector_shards WHERE attachment_id = ?")
          .bind(orphan.id)
          .all<{ object_key: string }>();
        const keysToDelete = [
          ...shards.map((shard) => shard.object_key),
          orphan.object_key,
        ];
        if (keysToDelete.length > 0) {
          await bucket.delete(keysToDelete);
          r2Deleted += keysToDelete.length;
        }
        const results = await runBatched(study, [
          study
            .prepare("DELETE FROM chat_vector_shards WHERE attachment_id = ?")
            .bind(orphan.id),
          study
            .prepare("DELETE FROM chat_attachment_chunks WHERE attachment_id = ?")
            .bind(orphan.id),
          study
            .prepare("DELETE FROM chat_attachments WHERE id = ? AND status = 'uploading'")
            .bind(orphan.id),
        ]);
        deleted += Number(results[2]?.meta?.changes ?? 0);
      } catch (error) {
        itemErrors.push(`orphan:${orphan.id}: ${errorMessage(error)}`);
      }
    }
  }

  return {
    deleted,
    r2Deleted,
    r2Aborted,
    skipped,
    ...(itemErrors.length > 0
      ? { error: `Failed cleaning ${itemErrors.length} chat upload(s): ${itemErrors[0]}` }
      : {}),
  };
}

async function sweepExpiredAiAdmissions(
  study: StudyClient,
  now: number,
  batchSize: number,
): Promise<CategoryGcResult> {
  const result = await study
    .prepare(
      `DELETE FROM finals_ai_admissions
       WHERE (call_id, scope_key) IN (
         SELECT call_id, scope_key
         FROM finals_ai_admissions
         WHERE expires_at <= ?
         LIMIT ?
       )`,
    )
    .bind(now, batchSize)
    .run();
  return {
    deleted: Number(result.meta?.changes ?? 0),
    skipped: 0,
  };
}

async function sweepExpiredAiActive(
  study: StudyClient,
  now: number,
  batchSize: number,
): Promise<CategoryGcResult> {
  const result = await study
    .prepare(
      `DELETE FROM finals_ai_active
       WHERE (call_id, scope_key) IN (
         SELECT call_id, scope_key
         FROM finals_ai_active
         WHERE expires_at <= ?
         LIMIT ?
       )`,
    )
    .bind(now, batchSize)
    .run();
  return {
    deleted: Number(result.meta?.changes ?? 0),
    skipped: 0,
  };
}

async function sweepResolvedReportSnapshots(
  study: StudyClient,
  now: number,
  batchSize: number,
  reportRetentionMs: number,
): Promise<CategoryGcResult> {
  const cutoff = now - reportRetentionMs;
  const result = await study
    .prepare(
      `DELETE FROM finals_report_snapshots
       WHERE report_id IN (
         SELECT s.report_id
         FROM finals_report_snapshots s
         LEFT JOIN finals_question_reports r ON r.id = s.report_id
         WHERE r.id IS NULL
            OR (r.status IN ('corrected', 'no_change', 'rolled_back') AND r.updated_at <= ?)
         LIMIT ?
       )`,
    )
    .bind(cutoff, batchSize)
    .run();
  return {
    deleted: Number(result.meta?.changes ?? 0),
    skipped: 0,
  };
}

async function sweepResolvedReportProposals(
  study: StudyClient,
  now: number,
  batchSize: number,
  reportRetentionMs: number,
): Promise<CategoryGcResult> {
  const cutoff = now - reportRetentionMs;
  const result = await study
    .prepare(
      `DELETE FROM finals_report_proposals
       WHERE report_id IN (
         SELECT p.report_id
         FROM finals_report_proposals p
         LEFT JOIN finals_question_reports r ON r.id = p.report_id
         WHERE (r.id IS NULL AND p.created_at <= ?)
            OR (r.status IN ('corrected', 'no_change', 'rolled_back') AND r.updated_at <= ?)
         LIMIT ?
       )`,
    )
    .bind(cutoff, cutoff, batchSize)
    .run();
  return {
    deleted: Number(result.meta?.changes ?? 0),
    skipped: 0,
  };
}

async function sweepLegacyCorpusR2(
  bucket: GcR2Bucket,
  batchSize: number,
): Promise<CategoryGcResult> {
  let deleted = 0;
  let skipped = 0;
  let remaining = batchSize;

  for (const prefix of LEGACY_CORPUS_PREFIXES) {
    if (remaining <= 0) break;
    const listed = await bucket.list({ prefix, limit: remaining });
    const keysToDelete: string[] = [];
    for (const object of listed.objects) {
      if (isLegacyCorpusKey(object.key)) {
        keysToDelete.push(object.key);
      } else {
        skipped += 1;
      }
    }
    if (keysToDelete.length > 0) {
      await bucket.delete(keysToDelete);
      deleted += keysToDelete.length;
      remaining -= keysToDelete.length;
    }
  }

  return {
    deleted,
    r2Deleted: deleted,
    skipped,
  };
}

async function runIsolated(
  category: string,
  fn: () => Promise<CategoryGcResult>,
  logger: Pick<Console, "log" | "error">,
): Promise<CategoryGcResult> {
  try {
    return await fn();
  } catch (error) {
    const message = errorMessage(error);
    logger.error("storage_gc_category_error", { category, error: message });
    return { deleted: 0, skipped: 0, error: message };
  }
}

export async function runStorageGc(
  options: StorageGcOptions,
): Promise<StorageGcSummary> {
  const startedAt = options.now ?? Date.now();
  const batchSize = Math.max(1, Math.min(options.batchSize ?? DEFAULT_BATCH_SIZE, MAX_STUDY_BATCH_STATEMENTS));
  const uploadStaleMs = options.uploadStaleMs ?? DEFAULT_UPLOAD_STALE_MS;
  const reportRetentionMs = options.reportRetentionMs ?? DEFAULT_REPORT_RETENTION_MS;
  const logger = options.logger ?? console;

  const categories = {
    finals_guest_steps: await runIsolated(
      "finals_guest_steps",
      () => sweepExpiredGuestSteps(options.study, options.bucket, startedAt, batchSize),
      logger,
    ),
    chat_upload_sessions: await runIsolated(
      "chat_upload_sessions",
      () => sweepStaleChatUploads(options.study, options.bucket, startedAt, batchSize, uploadStaleMs),
      logger,
    ),
    finals_ai_admissions: await runIsolated(
      "finals_ai_admissions",
      () => sweepExpiredAiAdmissions(options.study, startedAt, batchSize),
      logger,
    ),
    finals_ai_active: await runIsolated(
      "finals_ai_active",
      () => sweepExpiredAiActive(options.study, startedAt, batchSize),
      logger,
    ),
    finals_report_snapshots: await runIsolated(
      "finals_report_snapshots",
      () => sweepResolvedReportSnapshots(options.study, startedAt, batchSize, reportRetentionMs),
      logger,
    ),
    finals_report_proposals: await runIsolated(
      "finals_report_proposals",
      () => sweepResolvedReportProposals(options.study, startedAt, batchSize, reportRetentionMs),
      logger,
    ),
    legacy_finals_corpus_r2: await runIsolated(
      "legacy_finals_corpus_r2",
      () => sweepLegacyCorpusR2(options.bucket, batchSize),
      logger,
    ),
  };

  const ok = Object.values(categories).every((result) => !result.error);
  const summary: StorageGcSummary = {
    startedAt,
    durationMs: Math.max(0, Date.now() - startedAt),
    ...(options.cron ? { cron: options.cron } : {}),
    ...(options.scheduledTime !== undefined ? { scheduledTime: options.scheduledTime } : {}),
    batchSize,
    ok,
    categories,
  };

  logger.log("storage_gc_summary", summary);
  return summary;
}

export async function runStorageGcForEnv(
  env: Pick<Cloudflare.Env, "COURSE_PDFS" | "SUPABASE_URL" | "SUPABASE_SECRET_KEY">,
  meta?: { cron?: string; scheduledTime?: number; batchSize?: number },
): Promise<StorageGcSummary> {
  const study = createStudyClientFromEnv(env);
  return runStorageGc({
    bucket: env.COURSE_PDFS,
    study,
    cron: meta?.cron,
    scheduledTime: meta?.scheduledTime,
    batchSize: meta?.batchSize,
  });
}
