import { courses, findCourse } from "./finals/catalog";

export const HOURLY_CRON = "0 * * * *";
export const DAILY_CRON = "15 3 * * *";
export const CHAT_UPLOAD_LEASE_MS = 60 * 60 * 1000;
export const REPORT_RETENTION_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export type StorageGcMode = "hourly" | "daily" | "full";

export type StudyStatementResult<T = Record<string, unknown>> = {
  results: T[];
  meta: { changes: number };
  success: boolean;
};

export interface StudyPreparedStatement {
  bind(...args: unknown[]): this;
  all<T = Record<string, unknown>>(): Promise<StudyStatementResult<T>>;
  run<T = Record<string, unknown>>(): Promise<StudyStatementResult<T>>;
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>;
}

export interface StorageGcDb<S extends StudyPreparedStatement = StudyPreparedStatement> {
  prepare(sql: string): S;
  batch<T = Record<string, unknown>>(items: S[]): Promise<StudyStatementResult<T>[]>;
}

export type StorageGcR2ListOptions = R2ListOptions & {
  include?: Array<"httpMetadata" | "customMetadata">;
};

export interface StorageGcBucket {
  list(options?: StorageGcR2ListOptions): Promise<R2Objects>;
  head(key: string): Promise<R2Object | null>;
  delete(keys: string | string[]): Promise<void>;
  resumeMultipartUpload(key: string, uploadId: string): Pick<R2MultipartUpload, "abort">;
}

export interface StorageGcLimits {
  dbBatchSize: number;
  maxDbBatches: number;
  guestStepBatchSize: number;
  maxGuestStepBatches: number;
  chatUploadLimit: number;
  r2ListPageSize: number;
  maxR2ListPages: number;
  maxR2Deletes: number;
  r2DeleteChunkSize: number;
}

export const DEFAULT_STORAGE_GC_LIMITS: Readonly<StorageGcLimits> = {
  dbBatchSize: 200,
  maxDbBatches: 5,
  guestStepBatchSize: 50,
  maxGuestStepBatches: 4,
  chatUploadLimit: 25,
  r2ListPageSize: 500,
  maxR2ListPages: 20,
  maxR2Deletes: 500,
  r2DeleteChunkSize: 100,
};

export interface StorageGcLogger {
  log: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export interface StorageGcDeps<S extends StudyPreparedStatement = StudyPreparedStatement> {
  db: StorageGcDb<S>;
  bucket: StorageGcBucket;
  loadCatalogDocumentKeys?: (courseIds: string[]) => Promise<string[]>;
}

export interface StorageGcOptions {
  cron?: string;
  mode?: StorageGcMode;
  dryRun?: boolean;
  now?: number;
  limits?: Partial<StorageGcLimits>;
  finalsAllowlist?: ReadonlySet<string>;
  logger?: StorageGcLogger;
}

export interface StorageGcCounts {
  finalsAiAdmissions: number;
  finalsAiActive: number;
  finalsGuestStepsRows: number;
  finalsGuestStepsObjects: number;
  chatUploadSessionsAborted: number;
  chatUploadPartsDeleted: number;
  chatUploadSessionsDeleted: number;
  chatAttachmentsDeleted: number;
  finalsReportSnapshotsDeleted: number;
  finalsReportProposalsDeleted: number;
  finalsR2ObjectsDeleted: number;
  guestStepR2OrphansDeleted: number;
}

export interface StorageGcSummary {
  cron: string;
  mode: StorageGcMode;
  dryRun: boolean;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  counts: StorageGcCounts;
  skipped?: {
    finalsR2?: string;
  };
  errors: number;
}

export function isDryRunEnabled(value?: string | boolean): boolean {
  if (typeof value === "boolean") return value;
  const normalized = value?.trim().toLowerCase();
  return normalized === "true" || normalized === "1";
}

export function resolveGcMode(cron?: string, explicitMode?: StorageGcMode): StorageGcMode {
  if (explicitMode) return explicitMode;
  if (cron === HOURLY_CRON) return "hourly";
  if (cron === DAILY_CRON) return "daily";
  return "full";
}

export function buildActiveFinalsPdfAllowlist(): {
  allowlist: Set<string>;
  emptyCourses: Set<string>;
} {
  const allowlist = new Set<string>();
  const emptyCourses = new Set<string>();
  for (const course of courses) {
    const entry = findCourse(course.id);
    if (!entry || !entry.data.documents.length) {
      emptyCourses.add(course.id);
      continue;
    }
    for (const document of entry.data.documents) {
      if (document.id && document.sha256) {
        allowlist.add(`finals/${course.id}/${document.id}/${document.sha256}.pdf`);
      }
    }
  }
  return { allowlist, emptyCourses };
}

async function deleteR2KeysInChunks(
  bucket: StorageGcBucket,
  keys: string[],
  chunkSize: number,
): Promise<number> {
  let deleted = 0;
  for (let i = 0; i < keys.length; i += chunkSize) {
    const chunk = keys.slice(i, i + chunkSize);
    if (!chunk.length) continue;
    await bucket.delete(chunk.length === 1 ? chunk[0] : chunk);
    deleted += chunk.length;
  }
  return deleted;
}

export async function sweepExpiredAiAdmissions<S extends StudyPreparedStatement>(
  db: StorageGcDb<S>,
  now: number,
  dryRun: boolean,
  limits: StorageGcLimits,
): Promise<{ finalsAiAdmissions: number; finalsAiActive: number }> {
  const maxRows = limits.dbBatchSize * limits.maxDbBatches;
  if (dryRun) {
    const [admissions, active] = await db.batch<{ count: number | string }>([
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM (SELECT 1 FROM finals_ai_admissions WHERE expires_at <= ? LIMIT ?) AS limited",
        )
        .bind(now, maxRows),
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM (SELECT 1 FROM finals_ai_active WHERE expires_at <= ? LIMIT ?) AS limited",
        )
        .bind(now, maxRows),
    ]);
    return {
      finalsAiAdmissions: Number(admissions?.results[0]?.count ?? 0),
      finalsAiActive: Number(active?.results[0]?.count ?? 0),
    };
  }

  let finalsAiAdmissions = 0;
  let finalsAiActive = 0;
  let moreAdmissions = true;
  let moreActive = true;

  for (let batchIndex = 0; batchIndex < limits.maxDbBatches && (moreAdmissions || moreActive); batchIndex++) {
    const statements: S[] = [];
    const order: Array<"admissions" | "active"> = [];
    if (moreAdmissions) {
      statements.push(
        db
          .prepare(
            "DELETE FROM finals_ai_admissions WHERE (call_id, scope_key) IN (SELECT call_id, scope_key FROM finals_ai_admissions WHERE expires_at <= ? ORDER BY expires_at ASC LIMIT ?)",
          )
          .bind(now, limits.dbBatchSize),
      );
      order.push("admissions");
    }
    if (moreActive) {
      statements.push(
        db
          .prepare(
            "DELETE FROM finals_ai_active WHERE (call_id, scope_key) IN (SELECT call_id, scope_key FROM finals_ai_active WHERE expires_at <= ? ORDER BY expires_at ASC LIMIT ?)",
          )
          .bind(now, limits.dbBatchSize),
      );
      order.push("active");
    }
    const results = await db.batch(statements);
    for (let i = 0; i < order.length; i++) {
      const changes = Number(results[i]?.meta.changes ?? 0);
      if (order[i] === "admissions") {
        finalsAiAdmissions += changes;
        if (changes < limits.dbBatchSize) moreAdmissions = false;
      } else {
        finalsAiActive += changes;
        if (changes < limits.dbBatchSize) moreActive = false;
      }
    }
  }

  return { finalsAiAdmissions, finalsAiActive };
}

type ExpiredGuestStepRow = {
  session_hash: string;
  build_id: string;
  step_id: string;
  result_key: string | null;
};

export async function sweepExpiredGuestSteps<S extends StudyPreparedStatement>(
  db: StorageGcDb<S>,
  bucket: StorageGcBucket,
  now: number,
  dryRun: boolean,
  limits: StorageGcLimits,
  logger: StorageGcLogger,
): Promise<{ rows: number; objects: number; errors: number }> {
  if (dryRun) {
    const maxRows = limits.guestStepBatchSize * limits.maxGuestStepBatches;
    const { results } = await db
      .prepare(
        "SELECT session_hash, build_id, step_id, result_key FROM finals_guest_steps WHERE expires_at <= ? ORDER BY expires_at ASC, session_hash ASC, build_id ASC, step_id ASC LIMIT ?",
      )
      .bind(now, maxRows)
      .all<ExpiredGuestStepRow>();
    const objects = results.filter((row) => Boolean(row.result_key)).length;
    return { rows: results.length, objects, errors: 0 };
  }

  let rowsDeleted = 0;
  let objectsDeleted = 0;
  let errors = 0;

  for (let batchIndex = 0; batchIndex < limits.maxGuestStepBatches; batchIndex++) {
    const { results } = await db
      .prepare(
        "SELECT session_hash, build_id, step_id, result_key FROM finals_guest_steps WHERE expires_at <= ? ORDER BY expires_at ASC, session_hash ASC, build_id ASC, step_id ASC LIMIT ?",
      )
      .bind(now, limits.guestStepBatchSize)
      .all<ExpiredGuestStepRow>();
    if (!results.length) break;

    const deletableRows: ExpiredGuestStepRow[] = [];
    for (const row of results) {
      if (row.result_key) {
        try {
          await bucket.delete(row.result_key);
          objectsDeleted += 1;
        } catch (error) {
          errors += 1;
          logger.warn("storage_gc_guest_step_r2_delete_failed", {
            key: row.result_key,
            name: error instanceof Error ? error.name : "Unknown",
          });
          // Skip deleting the DB row if its R2 object could not be deleted.
          continue;
        }
      }
      deletableRows.push(row);
    }

    if (deletableRows.length) {
      const statements = deletableRows.map((row) =>
        db
          .prepare(
            "DELETE FROM finals_guest_steps WHERE session_hash = ? AND build_id = ? AND step_id = ? AND expires_at <= ?",
          )
          .bind(row.session_hash, row.build_id, row.step_id, now),
      );
      const batchResults = await db.batch(statements);
      for (const res of batchResults) {
        rowsDeleted += Number(res.meta.changes ?? 0);
      }
    }

    if (results.length < limits.guestStepBatchSize || !deletableRows.length) break;
  }

  return { rows: rowsDeleted, objects: objectsDeleted, errors };
}

type AbandonedUploadSessionRow = {
  attachment_id: string;
  upload_id: string;
  state: string;
  created_at: number;
  lease_at: number | null;
  object_key: string | null;
  attachment_status: string | null;
};

type OrphanUploadingAttachmentRow = {
  id: string;
  object_key: string;
};

export async function sweepAbandonedChatUploads<S extends StudyPreparedStatement>(
  db: StorageGcDb<S>,
  bucket: StorageGcBucket,
  now: number,
  dryRun: boolean,
  limits: StorageGcLimits,
  logger: StorageGcLogger,
): Promise<{
  sessionsAborted: number;
  partsDeleted: number;
  sessionsDeleted: number;
  attachmentsDeleted: number;
  errors: number;
}> {
  const cutoff = now - CHAT_UPLOAD_LEASE_MS;
  let sessionsAborted = 0;
  let partsDeleted = 0;
  let sessionsDeleted = 0;
  let attachmentsDeleted = 0;
  let errors = 0;

  const { results: abandonedSessions } = await db
    .prepare(
      `SELECT s.attachment_id, s.upload_id, s.state, s.created_at, s.lease_at, a.object_key, a.status AS attachment_status
       FROM chat_upload_sessions s
       LEFT JOIN chat_attachments a ON a.id = s.attachment_id
       WHERE (a.id IS NULL OR (a.status = 'uploading' AND a.created_at < ?))
         AND (
           (s.state = 'open' AND s.created_at < ?)
           OR (s.state IN ('part', 'completing', 'deleting') AND s.lease_at < ? AND s.created_at < ?)
         )
       ORDER BY s.created_at ASC, s.attachment_id ASC
       LIMIT ?`,
    )
    .bind(cutoff, cutoff, cutoff, cutoff, limits.chatUploadLimit)
    .all<AbandonedUploadSessionRow>();

  if (dryRun) {
    sessionsDeleted += abandonedSessions.length;
    sessionsAborted += abandonedSessions.filter((row) => Boolean(row.object_key)).length;
    attachmentsDeleted += abandonedSessions.filter((row) => row.attachment_status === "uploading").length;
  } else {
    for (const row of abandonedSessions) {
      const token = crypto.randomUUID();
      const lock = await db
        .prepare(
          `UPDATE chat_upload_sessions
           SET state = 'deleting', lease_token = ?, lease_at = ?
           WHERE attachment_id = ?
             AND (
               (state = 'open' AND created_at < ?)
               OR (state IN ('part', 'completing', 'deleting') AND lease_at < ? AND created_at < ?)
             )`,
        )
        .bind(token, now, row.attachment_id, cutoff, cutoff, cutoff)
        .run();
      if (Number(lock.meta.changes ?? 0) !== 1) continue;

      try {
        if (row.object_key) {
          const existing = await bucket.head(row.object_key);
          if (!existing) {
            await bucket.resumeMultipartUpload(row.object_key, row.upload_id).abort();
            sessionsAborted += 1;
          } else if (row.attachment_status === "uploading") {
            await bucket.delete(row.object_key);
          }
        }
        const [partsRes, sessionRes, attachmentRes] = await db.batch([
          db.prepare("DELETE FROM chat_upload_parts WHERE attachment_id = ?").bind(row.attachment_id),
          db
            .prepare("DELETE FROM chat_upload_sessions WHERE attachment_id = ? AND lease_token = ?")
            .bind(row.attachment_id, token),
          db
            .prepare("DELETE FROM chat_attachments WHERE id = ? AND status = 'uploading' AND created_at < ?")
            .bind(row.attachment_id, cutoff),
        ]);
        partsDeleted += Number(partsRes?.meta.changes ?? 0);
        sessionsDeleted += Number(sessionRes?.meta.changes ?? 0);
        attachmentsDeleted += Number(attachmentRes?.meta.changes ?? 0);
      } catch (error) {
        errors += 1;
        logger.warn("storage_gc_chat_upload_cleanup_failed", {
          attachmentId: row.attachment_id,
          name: error instanceof Error ? error.name : "Unknown",
        });
        await db
          .prepare(
            "UPDATE chat_upload_sessions SET state = 'open', lease_token = NULL, lease_at = NULL WHERE attachment_id = ? AND lease_token = ?",
          )
          .bind(row.attachment_id, token)
          .run()
          .catch(() => undefined);
      }
    }
  }

  const remaining = Math.max(0, limits.chatUploadLimit - abandonedSessions.length);
  if (remaining > 0) {
    const { results: orphanAttachments } = await db
      .prepare(
        `SELECT a.id, a.object_key
         FROM chat_attachments a
         LEFT JOIN chat_upload_sessions s ON s.attachment_id = a.id
         WHERE a.status = 'uploading'
           AND a.created_at < ?
           AND s.attachment_id IS NULL
         ORDER BY a.created_at ASC, a.id ASC
         LIMIT ?`,
      )
      .bind(cutoff, remaining)
      .all<OrphanUploadingAttachmentRow>();

    if (dryRun) {
      attachmentsDeleted += orphanAttachments.length;
    } else {
      for (const row of orphanAttachments) {
        try {
          if (row.object_key) {
            await bucket.delete(row.object_key);
          }
          const res = await db
            .prepare("DELETE FROM chat_attachments WHERE id = ? AND status = 'uploading' AND created_at < ?")
            .bind(row.id, cutoff)
            .run();
          attachmentsDeleted += Number(res.meta.changes ?? 0);
        } catch (error) {
          errors += 1;
          logger.warn("storage_gc_orphan_attachment_cleanup_failed", {
            attachmentId: row.id,
            name: error instanceof Error ? error.name : "Unknown",
          });
        }
      }
    }
  }

  return { sessionsAborted, partsDeleted, sessionsDeleted, attachmentsDeleted, errors };
}

export async function sweepResolvedReportArtifacts<S extends StudyPreparedStatement>(
  db: StorageGcDb<S>,
  now: number,
  dryRun: boolean,
  limits: StorageGcLimits,
): Promise<{ snapshotsDeleted: number; proposalsDeleted: number }> {
  const cutoff = now - REPORT_RETENTION_GRACE_MS;
  const maxRows = limits.dbBatchSize * limits.maxDbBatches;

  if (dryRun) {
    const [snapshots, proposals] = await db.batch<{ count: number | string }>([
      db
        .prepare(
          `SELECT COUNT(*) AS count FROM (
             SELECT s.report_id
             FROM finals_report_snapshots s
             JOIN finals_question_reports r ON r.id = s.report_id
             WHERE r.status IN ('corrected', 'no_change', 'rolled_back')
               AND r.updated_at < ?
             LIMIT ?
           ) AS limited`,
        )
        .bind(cutoff, maxRows),
      db
        .prepare(
          `SELECT COUNT(*) AS count FROM (
             SELECT p.report_id
             FROM finals_report_proposals p
             JOIN finals_question_reports r ON r.id = p.report_id
             WHERE r.status IN ('corrected', 'no_change', 'rolled_back')
               AND r.updated_at < ?
             LIMIT ?
           ) AS limited`,
        )
        .bind(cutoff, maxRows),
    ]);
    return {
      snapshotsDeleted: Number(snapshots?.results[0]?.count ?? 0),
      proposalsDeleted: Number(proposals?.results[0]?.count ?? 0),
    };
  }

  let snapshotsDeleted = 0;
  let proposalsDeleted = 0;
  let moreSnapshots = true;
  let moreProposals = true;

  for (let batchIndex = 0; batchIndex < limits.maxDbBatches && (moreSnapshots || moreProposals); batchIndex++) {
    const statements: S[] = [];
    const order: Array<"snapshots" | "proposals"> = [];

    if (moreSnapshots) {
      statements.push(
        db
          .prepare(
            `DELETE FROM finals_report_snapshots
             WHERE report_id IN (
               SELECT s.report_id
               FROM finals_report_snapshots s
               JOIN finals_question_reports r ON r.id = s.report_id
               WHERE r.status IN ('corrected', 'no_change', 'rolled_back')
                 AND r.updated_at < ?
               ORDER BY r.updated_at ASC, s.report_id ASC
               LIMIT ?
             )`,
          )
          .bind(cutoff, limits.dbBatchSize),
      );
      order.push("snapshots");
    }

    if (moreProposals) {
      statements.push(
        db
          .prepare(
            `DELETE FROM finals_report_proposals
             WHERE report_id IN (
               SELECT p.report_id
               FROM finals_report_proposals p
               JOIN finals_question_reports r ON r.id = p.report_id
               WHERE r.status IN ('corrected', 'no_change', 'rolled_back')
                 AND r.updated_at < ?
               ORDER BY r.updated_at ASC, p.report_id ASC
               LIMIT ?
             )`,
          )
          .bind(cutoff, limits.dbBatchSize),
      );
      order.push("proposals");
    }

    const results = await db.batch(statements);
    for (let i = 0; i < order.length; i++) {
      const changes = Number(results[i]?.meta.changes ?? 0);
      if (order[i] === "snapshots") {
        snapshotsDeleted += changes;
        if (changes < limits.dbBatchSize) moreSnapshots = false;
      } else {
        proposalsDeleted += changes;
        if (changes < limits.dbBatchSize) moreProposals = false;
      }
    }
  }

  return { snapshotsDeleted, proposalsDeleted };
}

export async function reconcileFinalsR2(
  bucket: StorageGcBucket,
  dryRun: boolean,
  limits: StorageGcLimits,
  logger: StorageGcLogger,
  options?: {
    finalsAllowlist?: ReadonlySet<string>;
    loadCatalogDocumentKeys?: (courseIds: string[]) => Promise<string[]>;
  },
): Promise<{ deleted: number; skippedReason?: string }> {
  let allowlist: Set<string>;
  const protectedPrefixes = new Set<string>();

  if (options?.finalsAllowlist) {
    allowlist = new Set(options.finalsAllowlist);
  } else {
    const built = buildActiveFinalsPdfAllowlist();
    allowlist = built.allowlist;
    if (built.emptyCourses.size > 0) {
      const unresolved = new Set(built.emptyCourses);
      if (options?.loadCatalogDocumentKeys) {
        try {
          const extraKeys = await options.loadCatalogDocumentKeys([...built.emptyCourses]);
          for (const key of extraKeys) {
            if (!key.startsWith("finals/")) continue;
            allowlist.add(key);
            const courseId = key.split("/")[1];
            if (courseId) unresolved.delete(courseId);
          }
        } catch (error) {
          logger.warn("storage_gc_catalog_keys_load_failed", {
            courses: [...built.emptyCourses],
            name: error instanceof Error ? error.name : "Unknown",
          });
        }
      }
      for (const courseId of unresolved) {
        protectedPrefixes.add(`finals/${courseId}/`);
      }
    }
  }

  if (allowlist.size === 0) {
    logger.warn("storage_gc_finals_r2_skipped", { reason: "empty_allowlist" });
    return { deleted: 0, skippedReason: "empty_allowlist" };
  }

  let deleted = 0;
  let cursor: string | undefined;

  for (let pageIndex = 0; pageIndex < limits.maxR2ListPages && deleted < limits.maxR2Deletes; pageIndex++) {
    const listed = await bucket.list({
      prefix: "finals/",
      limit: limits.r2ListPageSize,
      ...(cursor ? { cursor } : {}),
    });

    const staleKeys: string[] = [];
    for (const object of listed.objects) {
      if (deleted + staleKeys.length >= limits.maxR2Deletes) break;
      if (!object.key.startsWith("finals/")) continue;
      if (allowlist.has(object.key)) continue;
      let protectedCourse = false;
      for (const prefix of protectedPrefixes) {
        if (object.key.startsWith(prefix)) {
          protectedCourse = true;
          break;
        }
      }
      if (protectedCourse) continue;
      staleKeys.push(object.key);
    }

    if (staleKeys.length) {
      if (dryRun) {
        deleted += staleKeys.length;
      } else {
        deleted += await deleteR2KeysInChunks(bucket, staleKeys, limits.r2DeleteChunkSize);
      }
    }

    if (!listed.truncated || !listed.cursor) break;
    cursor = listed.cursor;
  }

  return { deleted };
}

export async function reconcileGuestStepsR2<S extends StudyPreparedStatement>(
  db: StorageGcDb<S>,
  bucket: StorageGcBucket,
  now: number,
  dryRun: boolean,
  limits: StorageGcLimits,
): Promise<{ deleted: number }> {
  let deleted = 0;
  let cursor: string | undefined;
  const queryChunkSize = 50;

  for (let pageIndex = 0; pageIndex < limits.maxR2ListPages && deleted < limits.maxR2Deletes; pageIndex++) {
    const listed = await bucket.list({
      prefix: "guest-ai-steps/",
      limit: limits.r2ListPageSize,
      include: ["customMetadata"],
      ...(cursor ? { cursor } : {}),
    });

    const expiredCandidates: string[] = [];
    for (const object of listed.objects) {
      if (!object.key.startsWith("guest-ai-steps/")) continue;
      const rawExpiresAt = object.customMetadata?.expiresAt;
      if (!rawExpiresAt) continue;
      const expiresAt = Number(rawExpiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt > now) continue;
      expiredCandidates.push(object.key);
    }

    const activeReferenced = new Set<string>();
    for (let i = 0; i < expiredCandidates.length; i += queryChunkSize) {
      const slice = expiredCandidates.slice(i, i + queryChunkSize);
      const placeholders = slice.map(() => "?").join(", ");
      const { results } = await db
        .prepare(
          `SELECT result_key FROM finals_guest_steps WHERE result_key IN (${placeholders}) AND expires_at > ?`,
        )
        .bind(...slice, now)
        .all<{ result_key: string | null }>();
      for (const row of results) {
        if (row.result_key) activeReferenced.add(row.result_key);
      }
    }

    const remainingBudget = limits.maxR2Deletes - deleted;
    const orphanKeys = expiredCandidates
      .filter((key) => !activeReferenced.has(key))
      .slice(0, remainingBudget);

    if (orphanKeys.length) {
      if (dryRun) {
        deleted += orphanKeys.length;
      } else {
        deleted += await deleteR2KeysInChunks(bucket, orphanKeys, limits.r2DeleteChunkSize);
      }
    }

    if (!listed.truncated || !listed.cursor) break;
    cursor = listed.cursor;
  }

  return { deleted };
}

export async function runStorageGc<S extends StudyPreparedStatement>(
  deps: StorageGcDeps<S>,
  options: StorageGcOptions = {},
): Promise<StorageGcSummary> {
  const startedAt = options.now ?? Date.now();
  const cron = options.cron ?? "";
  const mode = resolveGcMode(cron, options.mode);
  const dryRun = Boolean(options.dryRun);
  const limits: StorageGcLimits = { ...DEFAULT_STORAGE_GC_LIMITS, ...options.limits };
  const logger: StorageGcLogger = options.logger ?? console;

  const counts: StorageGcCounts = {
    finalsAiAdmissions: 0,
    finalsAiActive: 0,
    finalsGuestStepsRows: 0,
    finalsGuestStepsObjects: 0,
    chatUploadSessionsAborted: 0,
    chatUploadPartsDeleted: 0,
    chatUploadSessionsDeleted: 0,
    chatAttachmentsDeleted: 0,
    finalsReportSnapshotsDeleted: 0,
    finalsReportProposalsDeleted: 0,
    finalsR2ObjectsDeleted: 0,
    guestStepR2OrphansDeleted: 0,
  };
  const skipped: StorageGcSummary["skipped"] = {};
  let errors = 0;

  const runHourly = mode === "hourly" || mode === "full";
  const runDaily = mode === "daily" || mode === "full";

  if (runHourly) {
    try {
      const aiResult = await sweepExpiredAiAdmissions(deps.db, startedAt, dryRun, limits);
      counts.finalsAiAdmissions = aiResult.finalsAiAdmissions;
      counts.finalsAiActive = aiResult.finalsAiActive;
    } catch (error) {
      errors += 1;
      logger.error("storage_gc_step_error", {
        step: "finals_ai_admissions",
        name: error instanceof Error ? error.name : "Unknown",
      });
    }

    try {
      const guestResult = await sweepExpiredGuestSteps(
        deps.db,
        deps.bucket,
        startedAt,
        dryRun,
        limits,
        logger,
      );
      counts.finalsGuestStepsRows = guestResult.rows;
      counts.finalsGuestStepsObjects = guestResult.objects;
      errors += guestResult.errors;
    } catch (error) {
      errors += 1;
      logger.error("storage_gc_step_error", {
        step: "finals_guest_steps",
        name: error instanceof Error ? error.name : "Unknown",
      });
    }

    try {
      const chatResult = await sweepAbandonedChatUploads(
        deps.db,
        deps.bucket,
        startedAt,
        dryRun,
        limits,
        logger,
      );
      counts.chatUploadSessionsAborted = chatResult.sessionsAborted;
      counts.chatUploadPartsDeleted = chatResult.partsDeleted;
      counts.chatUploadSessionsDeleted = chatResult.sessionsDeleted;
      counts.chatAttachmentsDeleted = chatResult.attachmentsDeleted;
      errors += chatResult.errors;
    } catch (error) {
      errors += 1;
      logger.error("storage_gc_step_error", {
        step: "chat_uploads",
        name: error instanceof Error ? error.name : "Unknown",
      });
    }

    try {
      const reportResult = await sweepResolvedReportArtifacts(deps.db, startedAt, dryRun, limits);
      counts.finalsReportSnapshotsDeleted = reportResult.snapshotsDeleted;
      counts.finalsReportProposalsDeleted = reportResult.proposalsDeleted;
    } catch (error) {
      errors += 1;
      logger.error("storage_gc_step_error", {
        step: "finals_report_artifacts",
        name: error instanceof Error ? error.name : "Unknown",
      });
    }
  }

  if (runDaily) {
    try {
      const finalsResult = await reconcileFinalsR2(deps.bucket, dryRun, limits, logger, {
        finalsAllowlist: options.finalsAllowlist,
        loadCatalogDocumentKeys: deps.loadCatalogDocumentKeys,
      });
      counts.finalsR2ObjectsDeleted = finalsResult.deleted;
      if (finalsResult.skippedReason) {
        skipped.finalsR2 = finalsResult.skippedReason;
      }
    } catch (error) {
      errors += 1;
      logger.error("storage_gc_step_error", {
        step: "finals_r2",
        name: error instanceof Error ? error.name : "Unknown",
      });
    }

    try {
      const guestR2Result = await reconcileGuestStepsR2(deps.db, deps.bucket, startedAt, dryRun, limits);
      counts.guestStepR2OrphansDeleted = guestR2Result.deleted;
    } catch (error) {
      errors += 1;
      logger.error("storage_gc_step_error", {
        step: "guest_steps_r2",
        name: error instanceof Error ? error.name : "Unknown",
      });
    }
  }

  const finishedAt = options.now ?? Date.now();
  const summary: StorageGcSummary = {
    cron,
    mode,
    dryRun,
    startedAt,
    finishedAt,
    durationMs: Math.max(0, finishedAt - startedAt),
    counts,
    ...(Object.keys(skipped).length ? { skipped } : {}),
    errors,
  };
  logger.log("storage_gc_summary", summary);
  return summary;
}
