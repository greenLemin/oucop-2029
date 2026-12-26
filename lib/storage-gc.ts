import { courses, findCourse } from "./finals/catalog";
import {
  UPLOAD_LEASE_MS,
  abortMultipartUploadIdempotent,
} from "./r2-multipart-abort";
import {
  encodeUploadLeaseToken,
  uploadLeaseObjectKey,
} from "./chat/upload-lease";

export const HOURLY_CRON = "0 * * * *";
export const DAILY_CRON = "15 3 * * *";
export const CHAT_UPLOAD_LEASE_MS = UPLOAD_LEASE_MS;
export const REPORT_RETENTION_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
export const GUEST_CHAT_OWNER_LIKE = "tutor:%:guest:%";
export const GUEST_CHAT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const CORPUS_SNAPSHOT_GRACE_MS = 24 * 60 * 60 * 1000;
// Keep each cron invocation safely below Cloudflare's 50 subrequest free-tier cap.
export const SAFE_SUBREQUEST_BUDGET = 45;
// The catalog fallback loader performs two Supabase queries in parallel.
export const CATALOG_LOADER_SUBREQUESTS = 2;

export const STEP_SUBREQUEST_CAPS = {
  ai: 6,
  guestSteps: 9,
  chatUploads: 15,
  reports: 3,
  guestChats: 12,
  finalsR2: 6,
  guestR2: 6,
  chatR2: 9,
} as const;

export const CHAT_ATTACHMENT_R2_PREFIXES = [
  "guest-chat/",
  "private-chat/",
  "tutor-chat/",
] as const;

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
  guestChatThreadLimit?: number;
  r2ListPageSize: number;
  maxR2ListPages: number;
  maxR2Deletes: number;
  r2DeleteChunkSize: number;
  maxSubrequestsPerRun?: number;
}

export const DEFAULT_STORAGE_GC_LIMITS: Readonly<StorageGcLimits> = {
  dbBatchSize: 200,
  maxDbBatches: 5,
  guestStepBatchSize: 50,
  maxGuestStepBatches: 2,
  chatUploadLimit: 8,
  guestChatThreadLimit: 10,
  r2ListPageSize: 250,
  maxR2ListPages: 20,
  maxR2Deletes: 500,
  r2DeleteChunkSize: 250,
  maxSubrequestsPerRun: SAFE_SUBREQUEST_BUDGET,
};

export interface StorageGcLogger {
  log: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export type CatalogDocumentRecord = {
  course?: unknown;
  id?: unknown;
  sha256?: unknown;
  pages?: unknown;
  r2_key?: unknown;
};

export type CatalogDocumentManifestRecord = {
  id?: unknown;
  course?: unknown;
  manifest?: unknown;
};

export type CatalogDocumentRevisionRecord = {
  id?: unknown;
  course?: unknown;
  revision?: unknown;
};

export type CatalogDocumentSnapshot = {
  documents: CatalogDocumentRecord[];
  manifests: Record<string, string> | CatalogDocumentManifestRecord[];
  revisions?: Record<string, string> | CatalogDocumentRevisionRecord[];
};

export type CatalogDocumentLoader = (
  courseIds: string[],
) => Promise<CatalogDocumentSnapshot | CatalogDocumentRecord[] | string[]>;

export interface StorageGcDeps<S extends StudyPreparedStatement = StudyPreparedStatement> {
  db: StorageGcDb<S>;
  bucket: StorageGcBucket;
  loadCatalogDocumentKeys?: CatalogDocumentLoader;
}

export interface StorageGcOptions {
  cron?: string;
  mode?: StorageGcMode;
  dryRun?: boolean;
  now?: number;
  limits?: Partial<StorageGcLimits>;
  finalsAllowlist?: ReadonlySet<string>;
  finalsSnapshots?: ReadonlySet<string>;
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
  guestChatThreadsDeleted: number;
  guestChatSkillsDeleted: number;
  guestChatObjectsDeleted: number;
  finalsReportSnapshotsDeleted: number;
  finalsReportProposalsDeleted: number;
  finalsR2ObjectsDeleted: number;
  finalsR2SnapshotsDeleted: number;
  guestStepR2OrphansDeleted: number;
  chatAttachmentR2OrphansDeleted: number;
}

export interface StorageGcSummary {
  cron: string;
  mode: StorageGcMode;
  dryRun: boolean;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  subrequests: number;
  counts: StorageGcCounts;
  skipped?: {
    finalsR2?: string;
  };
  errors: number;
}

export class StorageGcBudget {
  private used = 0;

  constructor(
    readonly max: number,
    private readonly parent?: StorageGcBudget,
  ) {}

  get remaining(): number {
    return Math.max(0, this.max - this.used);
  }

  get spent(): number {
    return this.used;
  }

  tryConsume(count = 1): boolean {
    if (count <= 0) return true;
    if (this.used + count > this.max) return false;
    if (this.parent && !this.parent.tryConsume(count)) return false;
    this.used += count;
    return true;
  }

  fork(cap: number): StorageGcBudget {
    return new StorageGcBudget(Math.max(0, Math.min(Math.floor(cap), this.remaining)), this);
  }
}

export function resolveSubrequestBudget(
  limits: Pick<StorageGcLimits, "maxSubrequestsPerRun">,
): number {
  const requested = limits.maxSubrequestsPerRun;
  const value =
    typeof requested === "number" && Number.isFinite(requested)
      ? Math.floor(requested)
      : SAFE_SUBREQUEST_BUDGET;
  return Math.max(1, Math.min(SAFE_SUBREQUEST_BUDGET, value));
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

type CatalogDocumentShape = { id?: unknown; sha256?: unknown };
type CatalogEntryShape = { data?: { documents?: unknown; revision?: unknown } };

export interface ActiveFinalsCatalogSource {
  courses: ReadonlyArray<{ id: string }>;
  findCourse: (id: string) => CatalogEntryShape | undefined;
}

export interface FinalsPdfAllowlistResult {
  allowlist: Set<string>;
  snapshots: Set<string>;
  emptyCourses: Set<string>;
  incompleteCourses: Set<string>;
  protectedPrefixes: Set<string>;
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const SNAPSHOT_KEY_PATTERN = /^finals\/([^/]+)\/corpus-[^/]+\.json$/;

export function activeFinalsSnapshotKey(course: string, revision: string): string {
  return `finals/${course}/corpus-${revision.toLowerCase()}.json`;
}

export function isCorpusSnapshotKey(key: string): boolean {
  return SNAPSHOT_KEY_PATTERN.test(key);
}

export function corpusSnapshotCourse(key: string): string | null {
  const match = SNAPSHOT_KEY_PATTERN.exec(key);
  return match ? match[1] : null;
}

export function buildActiveFinalsPdfAllowlist(
  catalog: ActiveFinalsCatalogSource = { courses, findCourse },
): FinalsPdfAllowlistResult {
  const allowlist = new Set<string>();
  const snapshots = new Set<string>();
  const emptyCourses = new Set<string>();
  const incompleteCourses = new Set<string>();
  const protectedPrefixes = new Set<string>();

  for (const course of catalog.courses) {
    const prefix = `finals/${course.id}/`;
    const entry = catalog.findCourse(course.id);
    const rawDocuments = entry?.data?.documents;
    const documents = Array.isArray(rawDocuments) ? (rawDocuments as CatalogDocumentShape[]) : [];
    if (!documents.length) {
      emptyCourses.add(course.id);
      protectedPrefixes.add(prefix);
      continue;
    }

    let complete = true;
    const keys: string[] = [];
    for (const document of documents) {
      const id = typeof document.id === "string" ? document.id.trim() : "";
      const sha256 = typeof document.sha256 === "string" ? document.sha256.trim() : "";
      if (!id || id.includes("/") || !SHA256_PATTERN.test(sha256)) {
        complete = false;
        continue;
      }
      keys.push(`finals/${course.id}/${id}/${sha256}.pdf`);
    }

    let snapshot: string | undefined;
    if (Object.prototype.hasOwnProperty.call(entry?.data ?? {}, "revision")) {
      const rawRevision = entry?.data?.revision;
      const revision = typeof rawRevision === "string" ? rawRevision.trim().toLowerCase() : "";
      if (!SHA256_PATTERN.test(revision)) {
        complete = false;
      } else {
        snapshot = activeFinalsSnapshotKey(course.id, revision);
      }
    }

    if (!complete) {
      incompleteCourses.add(course.id);
      protectedPrefixes.add(prefix);
      continue;
    }
    for (const key of keys) allowlist.add(key);
    if (snapshot) {
      snapshots.add(snapshot);
      allowlist.add(snapshot);
    }
  }

  return { allowlist, snapshots, emptyCourses, incompleteCourses, protectedPrefixes };
}

async function sha256HexText(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function resolveLoadedCatalogKeys(
  snapshot: unknown,
  courseIds: readonly string[],
  logger: StorageGcLogger,
): Promise<{ keys: Map<string, string[]>; snapshots: Map<string, string> }> {
  const keys = new Map<string, string[]>();
  const snapshots = new Map<string, string>();
  const requested = new Set(courseIds);
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    logger.warn("storage_gc_catalog_keys_unverified", {
      reason: "unstructured_result",
      courses: [...requested],
    });
    return { keys, snapshots };
  }

  const raw = snapshot as { documents?: unknown; manifests?: unknown; revisions?: unknown };
  if (!Array.isArray(raw.documents) || !raw.manifests || typeof raw.manifests !== "object") {
    logger.warn("storage_gc_catalog_keys_unverified", {
      reason: "missing_documents_or_manifests",
      courses: [...requested],
    });
    return { keys, snapshots };
  }

  const manifests = new Map<string, string>();
  if (Array.isArray(raw.manifests)) {
    for (const item of raw.manifests) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const course =
        typeof record.id === "string"
          ? record.id
          : typeof record.course === "string"
            ? record.course
            : "";
      const manifest = typeof record.manifest === "string" ? record.manifest.trim().toLowerCase() : "";
      if (course && manifest) manifests.set(course, manifest);
    }
  } else {
    for (const [course, value] of Object.entries(raw.manifests as Record<string, unknown>)) {
      if (typeof value === "string" && value.trim()) manifests.set(course, value.trim().toLowerCase());
    }
  }

  const revisions = new Map<string, string>();
  const parseRevisionRecord = (record: Record<string, unknown>) => {
    const course =
      typeof record.id === "string"
        ? record.id
        : typeof record.course === "string"
          ? record.course
          : "";
    const revision = typeof record.revision === "string" ? record.revision.trim().toLowerCase() : "";
    if (course && SHA256_PATTERN.test(revision)) revisions.set(course, revision);
  };
  if (Array.isArray(raw.revisions)) {
    for (const item of raw.revisions) {
      if (item && typeof item === "object") parseRevisionRecord(item as Record<string, unknown>);
    }
  } else if (raw.revisions && typeof raw.revisions === "object") {
    for (const [course, value] of Object.entries(raw.revisions as Record<string, unknown>)) {
      if (typeof value === "string" && SHA256_PATTERN.test(value.trim())) {
        revisions.set(course, value.trim().toLowerCase());
      }
    }
  }

  type LoadedDocument = { id: string; sha256: string; pages: number; r2_key: string };
  const grouped = new Map<string, LoadedDocument[]>();
  const invalidCourses = new Set<string>();

  for (const item of raw.documents) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const course = typeof record.course === "string" ? record.course : "";
    if (!requested.has(course)) continue;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    const sha256 = typeof record.sha256 === "string" ? record.sha256.trim() : "";
    const pages = typeof record.pages === "number" ? record.pages : Number(record.pages);
    const r2Key = typeof record.r2_key === "string" ? record.r2_key : "";
    const expectedKey = `finals/${course}/${id}/${sha256}.pdf`;
    if (
      !id ||
      id.includes("/") ||
      !SHA256_PATTERN.test(sha256) ||
      !Number.isInteger(pages) ||
      pages <= 0 ||
      r2Key !== expectedKey
    ) {
      invalidCourses.add(course);
      continue;
    }
    const rows = grouped.get(course) ?? [];
    rows.push({ id, sha256, pages, r2_key: r2Key });
    grouped.set(course, rows);
  }

  for (const course of requested) {
    if (invalidCourses.has(course)) continue;
    const rows = grouped.get(course) ?? [];
    if (!rows.length) continue;
    const ids = new Set(rows.map((row) => row.id));
    if (ids.size !== rows.length) continue;
    const manifest = manifests.get(course);
    if (!manifest) continue;
    const revision = revisions.get(course);
    if (!revision) continue;
    const identity = [...rows]
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((row) => [row.id, row.sha256, row.pages]);
    const computed = await sha256HexText(JSON.stringify(identity));
    if (computed !== manifest) continue;
    keys.set(course, rows.map((row) => row.r2_key));
    snapshots.set(course, activeFinalsSnapshotKey(course, revision));
  }

  const unresolved = [...requested].filter((course) => !keys.has(course));
  if (unresolved.length) {
    logger.warn("storage_gc_catalog_keys_unverified", {
      reason: "partial_or_mismatched_result",
      courses: unresolved,
    });
  }
  return { keys, snapshots };
}

async function deleteR2KeysInChunks(
  bucket: StorageGcBucket,
  keys: string[],
  chunkSize: number,
  budget: StorageGcBudget,
  onError?: (chunk: string[], error: unknown) => void,
): Promise<{ deletedKeys: Set<string>; failedKeys: Set<string>; deletedCount: number; errors: number }> {
  const deletedKeys = new Set<string>();
  const failedKeys = new Set<string>();
  const size = Math.max(1, Math.min(1000, Number.isFinite(chunkSize) ? Math.floor(chunkSize) : 100));
  let errors = 0;
  for (let i = 0; i < keys.length; i += size) {
    const chunk = keys.slice(i, i + size);
    if (!chunk.length) continue;
    if (!budget.tryConsume(1)) break;
    try {
      await bucket.delete(chunk.length === 1 ? chunk[0] : chunk);
      for (const key of chunk) deletedKeys.add(key);
    } catch (error) {
      errors += chunk.length;
      for (const key of chunk) failedKeys.add(key);
      onError?.(chunk, error);
    }
  }
  return { deletedKeys, failedKeys, deletedCount: deletedKeys.size, errors };
}

export async function sweepExpiredAiAdmissions<S extends StudyPreparedStatement>(
  db: StorageGcDb<S>,
  now: number,
  dryRun: boolean,
  limits: StorageGcLimits,
  budget: StorageGcBudget = new StorageGcBudget(resolveSubrequestBudget(limits)),
): Promise<{ finalsAiAdmissions: number; finalsAiActive: number }> {
  const maxRows = limits.dbBatchSize * limits.maxDbBatches;
  if (dryRun) {
    if (!budget.tryConsume(1)) return { finalsAiAdmissions: 0, finalsAiActive: 0 };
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
    if (budget.remaining <= 0 || !budget.tryConsume(1)) break;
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
  budget: StorageGcBudget = new StorageGcBudget(resolveSubrequestBudget(limits)),
): Promise<{ rows: number; objects: number; errors: number }> {
  if (dryRun) {
    if (!budget.tryConsume(1)) return { rows: 0, objects: 0, errors: 0 };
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
    if (budget.remaining <= 0 || !budget.tryConsume(1)) break;
    const { results } = await db
      .prepare(
        "SELECT session_hash, build_id, step_id, result_key FROM finals_guest_steps WHERE expires_at <= ? ORDER BY expires_at ASC, session_hash ASC, build_id ASC, step_id ASC LIMIT ?",
      )
      .bind(now, limits.guestStepBatchSize)
      .all<ExpiredGuestStepRow>();
    if (!results.length) break;

    const uniqueKeys = [
      ...new Set(
        results.flatMap((row) => (row.result_key ? [row.result_key] : [])),
      ),
    ];
    const activeReferenced = new Set<string>();
    let canDeleteKeys = true;
    if (uniqueKeys.length) {
      if (budget.remaining <= 0 || !budget.tryConsume(1)) {
        canDeleteKeys = false;
      } else {
        try {
          const placeholders = uniqueKeys.map(() => "?").join(", ");
          const active = await db
            .prepare(
              `SELECT result_key FROM finals_guest_steps WHERE result_key IN (${placeholders}) AND expires_at > ?`,
            )
            .bind(...uniqueKeys, now)
            .all<{ result_key: string | null }>();
          for (const row of active.results) {
            if (row.result_key) activeReferenced.add(row.result_key);
          }
        } catch (error) {
          errors += 1;
          logger.warn("storage_gc_guest_step_active_check_failed", {
            name: error instanceof Error ? error.name : "Unknown",
          });
          canDeleteKeys = false;
        }
      }
    }

    const deletedKeys = new Set<string>();
    const keysToDelete = canDeleteKeys
      ? uniqueKeys.filter((key) => !activeReferenced.has(key))
      : [];
    if (keysToDelete.length) {
      const reserveForDb = budget.remaining > 1 ? budget.fork(budget.remaining - 1) : null;
      if (reserveForDb) {
        const outcome = await deleteR2KeysInChunks(
          bucket,
          keysToDelete,
          limits.r2DeleteChunkSize,
          reserveForDb,
          (chunk, error) => {
            logger.warn("storage_gc_guest_step_r2_delete_failed", {
              keys: chunk,
              name: error instanceof Error ? error.name : "Unknown",
            });
          },
        );
        for (const key of outcome.deletedKeys) {
          deletedKeys.add(key);
          objectsDeleted += 1;
        }
        errors += outcome.errors;
      }
    }

    const deletableRows = results.filter(
      (row) =>
        !row.result_key ||
        deletedKeys.has(row.result_key) ||
        activeReferenced.has(row.result_key),
    );
    if (!deletableRows.length) break;
    if (budget.remaining <= 0 || !budget.tryConsume(1)) break;

    const statements = deletableRows.map((row) =>
      db
        .prepare(
          "DELETE FROM finals_guest_steps WHERE session_hash = ? AND build_id = ? AND step_id = ? AND expires_at <= ? AND COALESCE(result_key, '') = ?",
        )
        .bind(
          row.session_hash,
          row.build_id,
          row.step_id,
          now,
          row.result_key ?? "",
        ),
    );
    const batchResults = await db.batch(statements);
    for (const res of batchResults) {
      rowsDeleted += Number(res.meta.changes ?? 0);
    }

    if (results.length < limits.guestStepBatchSize) break;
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
  lease_token?: string | null;
};

function abortObjectKey(row: AbandonedUploadSessionRow): string | null {
  return row.object_key ?? uploadLeaseObjectKey(row.lease_token);
}

type OrphanUploadingAttachmentRow = {
  id: string;
  object_key: string | null;
};

export async function sweepAbandonedChatUploads<S extends StudyPreparedStatement>(
  db: StorageGcDb<S>,
  bucket: StorageGcBucket,
  now: number,
  dryRun: boolean,
  limits: StorageGcLimits,
  logger: StorageGcLogger,
  budget: StorageGcBudget = new StorageGcBudget(resolveSubrequestBudget(limits)),
): Promise<{
  sessionsAborted: number;
  partsDeleted: number;
  sessionsDeleted: number;
  attachmentsDeleted: number;
  errors: number;
}> {
  const cutoff = now - CHAT_UPLOAD_LEASE_MS;
  const abandonedSelectSql = `SELECT s.attachment_id, s.upload_id, s.state, s.created_at, s.lease_at, a.object_key, a.status AS attachment_status, s.lease_token
       FROM chat_upload_sessions s
       LEFT JOIN chat_attachments a ON a.id = s.attachment_id
       WHERE (a.id IS NULL OR (a.status = 'uploading' AND a.created_at < ?))
         AND (
           (s.state = 'open' AND s.created_at < ?)
           OR (s.state IN ('part', 'completing', 'deleting') AND (s.lease_at IS NULL OR s.lease_at < ?) AND s.created_at < ?)
         )
       ORDER BY s.created_at ASC, s.attachment_id ASC
       LIMIT ?`;
  const orphanSelectSql = `SELECT a.id, a.object_key
         FROM chat_attachments a
         LEFT JOIN chat_upload_sessions s ON s.attachment_id = a.id
         WHERE a.status = 'uploading'
           AND a.created_at < ?
           AND s.attachment_id IS NULL
         ORDER BY a.created_at ASC, a.id ASC
         LIMIT ?`;

  let sessionsAborted = 0;
  let partsDeleted = 0;
  let sessionsDeleted = 0;
  let attachmentsDeleted = 0;
  let errors = 0;

  if (dryRun) {
    let abandonedSessions: AbandonedUploadSessionRow[] = [];
    if (budget.tryConsume(1)) {
      abandonedSessions = (
        await db
          .prepare(abandonedSelectSql)
          .bind(cutoff, cutoff, cutoff, cutoff, limits.chatUploadLimit)
          .all<AbandonedUploadSessionRow>()
      ).results;
    }
    sessionsDeleted += abandonedSessions.length;
    sessionsAborted += abandonedSessions.filter((row) =>
      Boolean(abortObjectKey(row)),
    ).length;
    attachmentsDeleted += abandonedSessions.filter((row) => row.attachment_status === "uploading").length;
    const remaining = Math.max(0, limits.chatUploadLimit - abandonedSessions.length);
    if (remaining > 0 && budget.tryConsume(1)) {
      const { results: orphanAttachments } = await db
        .prepare(orphanSelectSql)
        .bind(cutoff, remaining)
        .all<OrphanUploadingAttachmentRow>();
      attachmentsDeleted += orphanAttachments.length;
    }
    return { sessionsAborted, partsDeleted, sessionsDeleted, attachmentsDeleted, errors };
  }

  const sessionBatchLimit = Math.min(
    limits.chatUploadLimit,
    Math.max(0, budget.remaining - 4),
  );
  let abandonedCount = 0;
  if (sessionBatchLimit > 0 && budget.tryConsume(1)) {
    const { results: candidates } = await db
      .prepare(abandonedSelectSql)
      .bind(cutoff, cutoff, cutoff, cutoff, sessionBatchLimit)
      .all<AbandonedUploadSessionRow>();
    abandonedCount = candidates.length;
    if (candidates.length && budget.tryConsume(1)) {
      const candidateById = new Map(candidates.map((row) => [row.attachment_id, row]));
      const ids = candidates.map((row) => row.attachment_id);
      const token = crypto.randomUUID();
      const locked = await db
        .prepare(
          `UPDATE chat_upload_sessions
           SET state = 'deleting', lease_token = ?, lease_at = ?
           WHERE attachment_id IN (${ids.map(() => "?").join(", ")})
             AND (
               (state = 'open' AND created_at < ?)
               OR (state IN ('part', 'completing', 'deleting') AND (lease_at IS NULL OR lease_at < ?) AND created_at < ?)
             )
           RETURNING attachment_id`,
        )
        .bind(token, now, ...ids, cutoff, cutoff, cutoff)
        .all<{ attachment_id: string }>();
      const lockedRows = locked.results
        .map((row) => candidateById.get(row.attachment_id))
        .filter((row): row is AbandonedUploadSessionRow => Boolean(row));

      const readyRows: AbandonedUploadSessionRow[] = [];
      const failedRows: AbandonedUploadSessionRow[] = [];
      const objectKeysToDelete: string[] = [];
      for (const row of lockedRows) {
        const objectKey = abortObjectKey(row);
        if (objectKey && row.upload_id) {
          if (!budget.tryConsume(1)) {
            failedRows.push(row);
            continue;
          }
          try {
            await abortMultipartUploadIdempotent(bucket, objectKey, row.upload_id);
            sessionsAborted += 1;
          } catch (error) {
            errors += 1;
            logger.warn("storage_gc_chat_upload_abort_failed", {
              attachmentId: row.attachment_id,
              name: error instanceof Error ? error.name : "Unknown",
            });
            failedRows.push(row);
            continue;
          }
        }
        readyRows.push(row);
        if (row.object_key && row.attachment_status === "uploading") {
          objectKeysToDelete.push(row.object_key);
        }
      }

      const deletedObjectKeys = new Set<string>();
      if (objectKeysToDelete.length) {
        const reserveForDb = budget.remaining > 1 ? budget.fork(budget.remaining - 1) : null;
        if (reserveForDb) {
          const outcome = await deleteR2KeysInChunks(
            bucket,
            objectKeysToDelete,
            limits.r2DeleteChunkSize,
            reserveForDb,
            (chunk, error) => {
              logger.warn("storage_gc_chat_upload_delete_failed", {
                keys: chunk,
                name: error instanceof Error ? error.name : "Unknown",
              });
            },
          );
          for (const key of outcome.deletedKeys) deletedObjectKeys.add(key);
          errors += outcome.errors;
        }
      }

      const successfulRows = readyRows.filter(
        (row) =>
          !(row.object_key && row.attachment_status === "uploading") ||
          (row.object_key !== null && deletedObjectKeys.has(row.object_key)),
      );
      for (const row of readyRows) {
        if (!successfulRows.includes(row)) failedRows.push(row);
      }

      if ((successfulRows.length || failedRows.length) && budget.tryConsume(1)) {
        const statements: S[] = [];
        const resultsOrder: Array<{
          kind: "parts" | "session" | "attachment" | "restore" | "dependent";
          row: AbandonedUploadSessionRow;
        }> = [];
        for (const row of successfulRows) {
          statements.push(
            db.prepare("DELETE FROM chat_upload_parts WHERE attachment_id = ?").bind(row.attachment_id),
          );
          resultsOrder.push({ kind: "parts", row });
          statements.push(
            db
              .prepare("DELETE FROM chat_upload_sessions WHERE attachment_id = ? AND lease_token = ?")
              .bind(row.attachment_id, token),
          );
          resultsOrder.push({ kind: "session", row });
          statements.push(
            db
              .prepare(
                "DELETE FROM chat_attachments WHERE id = ? AND status = 'uploading' AND created_at < ?",
              )
              .bind(row.attachment_id, cutoff),
          );
          resultsOrder.push({ kind: "attachment", row });
          statements.push(
            db
              .prepare("DELETE FROM chat_attachment_chunks WHERE attachment_id = ?")
              .bind(row.attachment_id),
          );
          resultsOrder.push({ kind: "dependent", row });
          statements.push(
            db
              .prepare("DELETE FROM chat_vector_shards WHERE attachment_id = ?")
              .bind(row.attachment_id),
          );
          resultsOrder.push({ kind: "dependent", row });
        }
        for (const row of failedRows) {
          const objectKey = abortObjectKey(row);
          if (!row.object_key && objectKey) {
            statements.push(
              db
                .prepare(
                  "UPDATE chat_upload_sessions SET state = 'deleting', lease_token = ?, lease_at = ? WHERE attachment_id = ? AND lease_token = ?",
                )
                .bind(
                  encodeUploadLeaseToken(token, objectKey),
                  now,
                  row.attachment_id,
                  token,
                ),
            );
          } else {
            statements.push(
              db
                .prepare(
                  "UPDATE chat_upload_sessions SET state = 'open', lease_token = NULL, lease_at = NULL WHERE attachment_id = ? AND lease_token = ?",
                )
                .bind(row.attachment_id, token),
            );
          }
          resultsOrder.push({ kind: "restore", row });
        }
        if (statements.length) {
          const results = await db.batch(statements);
          for (let index = 0; index < results.length; index++) {
            const order = resultsOrder[index];
            if (!order) continue;
            const changes = Number(results[index]?.meta.changes ?? 0);
            if (order.kind === "parts") partsDeleted += changes;
            else if (order.kind === "session") sessionsDeleted += changes;
            else if (order.kind === "attachment") attachmentsDeleted += changes;
          }
        }
      }
    }
  }

  const remaining = Math.max(0, limits.chatUploadLimit - abandonedCount);
  if (remaining > 0 && budget.remaining >= 3) {
    const maxOrphans = Math.max(
      0,
      Math.min(
        remaining,
        budget.remaining - 3,
        Math.max(1, Math.floor(limits.r2DeleteChunkSize)),
      ),
    );
    if (maxOrphans > 0 && budget.tryConsume(1)) {
      const { results: orphanAttachments } = await db
        .prepare(orphanSelectSql)
        .bind(cutoff, maxOrphans)
        .all<OrphanUploadingAttachmentRow>();
      if (orphanAttachments.length) {
        const keyed = orphanAttachments.filter(
          (row): row is { id: string; object_key: string } => Boolean(row.object_key),
        );
        const deletedKeys = new Set<string>();
        const reserveForDb = budget.remaining > 1 ? budget.fork(budget.remaining - 1) : null;
        if (keyed.length && reserveForDb) {
          const outcome = await deleteR2KeysInChunks(
            bucket,
            keyed.map((row) => row.object_key),
            limits.r2DeleteChunkSize,
            reserveForDb,
            (chunk, error) => {
              logger.warn("storage_gc_orphan_attachment_delete_failed", {
                keys: chunk,
                name: error instanceof Error ? error.name : "Unknown",
              });
            },
          );
          for (const key of outcome.deletedKeys) deletedKeys.add(key);
          errors += outcome.errors;
        }
        const ready = orphanAttachments.filter(
          (row) => !row.object_key || deletedKeys.has(row.object_key),
        );
        if (ready.length && budget.tryConsume(1)) {
          const statements: S[] = [];
          const order: Array<"attachment" | "parts" | "session" | "dependent"> = [];
          for (const row of ready) {
            statements.push(
              db
                .prepare(
                  "DELETE FROM chat_attachments WHERE id = ? AND status = 'uploading' AND created_at < ?",
                )
                .bind(row.id, cutoff),
            );
            order.push("attachment");
            statements.push(
              db.prepare("DELETE FROM chat_upload_parts WHERE attachment_id = ?").bind(row.id),
            );
            order.push("parts");
            statements.push(
              db.prepare("DELETE FROM chat_upload_sessions WHERE attachment_id = ?").bind(row.id),
            );
            order.push("session");
            statements.push(
              db.prepare("DELETE FROM chat_attachment_chunks WHERE attachment_id = ?").bind(row.id),
            );
            order.push("dependent");
            statements.push(
              db.prepare("DELETE FROM chat_vector_shards WHERE attachment_id = ?").bind(row.id),
            );
            order.push("dependent");
          }
          const results = await db.batch(statements);
          for (let index = 0; index < results.length; index++) {
            const changes = Number(results[index]?.meta.changes ?? 0);
            const kind = order[index];
            if (kind === "attachment") attachmentsDeleted += changes;
            else if (kind === "parts") partsDeleted += changes;
            else if (kind === "session") sessionsDeleted += changes;
          }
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
  budget: StorageGcBudget = new StorageGcBudget(resolveSubrequestBudget(limits)),
): Promise<{ snapshotsDeleted: number; proposalsDeleted: number }> {
  const cutoff = now - REPORT_RETENTION_GRACE_MS;
  const maxRows = limits.dbBatchSize * limits.maxDbBatches;

  if (dryRun) {
    if (!budget.tryConsume(1)) return { snapshotsDeleted: 0, proposalsDeleted: 0 };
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
    if (budget.remaining <= 0 || !budget.tryConsume(1)) break;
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

type ExpiredGuestThreadRow = {
  id: string;
  owner_id: string;
};

type ThreadObjectKeyRow = {
  thread_id: string;
  object_key: string | null;
};

type ThreadMultipartUploadRow = {
  thread_id: string;
  object_key: string | null;
  upload_id: string | null;
};

export async function sweepExpiredGuestChats<S extends StudyPreparedStatement>(
  db: StorageGcDb<S>,
  bucket: StorageGcBucket,
  now: number,
  dryRun: boolean,
  limits: StorageGcLimits,
  logger: StorageGcLogger,
  budget: StorageGcBudget = new StorageGcBudget(resolveSubrequestBudget(limits)),
): Promise<{
  threadsDeleted: number;
  skillsDeleted: number;
  objectsDeleted: number;
  errors: number;
}> {
  const threadCutoff = now - GUEST_CHAT_TTL_MS;
  const uploadCutoff = now - CHAT_UPLOAD_LEASE_MS;
  const threadLimit = Math.max(1, Math.floor(limits.guestChatThreadLimit ?? DEFAULT_STORAGE_GC_LIMITS.guestChatThreadLimit ?? 10));
  const skillLimit = Math.max(1, Math.floor(limits.dbBatchSize || 1));
  const activeUploadClause = `NOT EXISTS (
    SELECT 1
    FROM chat_attachments a
    LEFT JOIN chat_upload_sessions s ON s.attachment_id = a.id
    WHERE a.thread_id = chat_threads.id
      AND a.status = 'uploading'
      AND (
        (s.state IS NULL AND a.created_at >= ?)
        OR (s.state NOT IN ('open', 'complete') AND s.lease_at >= ?)
      )
  )`;

  if (dryRun) {
    if (!budget.tryConsume(1)) {
      return { threadsDeleted: 0, skillsDeleted: 0, objectsDeleted: 0, errors: 0 };
    }
    const [threadsResult, skillsResult] = await db.batch([
      db
        .prepare(
          `SELECT id, owner_id
           FROM chat_threads
           WHERE owner_id LIKE ?
             AND updated_at < ?
             AND (active_run_id IS NULL OR active_run_id = 'deleting')
             AND ${activeUploadClause}
           ORDER BY updated_at ASC, id ASC
           LIMIT ?`,
        )
        .bind(GUEST_CHAT_OWNER_LIKE, threadCutoff, uploadCutoff, uploadCutoff, threadLimit),
      db
        .prepare(
          `SELECT COUNT(*) AS count FROM (
             SELECT s.id
             FROM chat_skills s
             WHERE s.owner_id LIKE ?
               AND s.updated_at < ?
               AND NOT EXISTS (
                 SELECT 1
                 FROM chat_threads t
                 WHERE t.owner_id = s.owner_id
                   AND t.updated_at >= ?
                   AND t.thread_skill_ids LIKE '%' || s.id || '%'
               )
             LIMIT ?
           ) AS limited`,
        )
        .bind(GUEST_CHAT_OWNER_LIKE, threadCutoff, threadCutoff, skillLimit),
    ]);
    const threadIds = ((threadsResult?.results ?? []) as ExpiredGuestThreadRow[]).map((row) => row.id);
    const skillsDeleted = Number(
      (skillsResult?.results[0] as { count?: number | string } | undefined)?.count ?? 0,
    );
    let objectsDeleted = 0;
    if (threadIds.length && budget.tryConsume(1)) {
      const placeholders = threadIds.map(() => "?").join(", ");
      const [attResult, shardResult] = await db.batch<ThreadObjectKeyRow>([
        db
          .prepare(`SELECT thread_id, object_key FROM chat_attachments WHERE thread_id IN (${placeholders})`)
          .bind(...threadIds),
        db
          .prepare(
            `SELECT a.thread_id, v.object_key
             FROM chat_vector_shards v
             JOIN chat_attachments a ON a.id = v.attachment_id
             WHERE a.thread_id IN (${placeholders})`,
          )
          .bind(...threadIds),
      ]);
      const uniqueKeys = new Set<string>();
      for (const row of [...(attResult?.results ?? []), ...(shardResult?.results ?? [])]) {
        if (row.object_key) uniqueKeys.add(row.object_key);
      }
      objectsDeleted = uniqueKeys.size;
    }
    return {
      threadsDeleted: threadIds.length,
      skillsDeleted,
      objectsDeleted,
      errors: 0,
    };
  }

  let threadsDeleted = 0;
  let skillsDeleted = 0;
  let objectsDeleted = 0;
  let errors = 0;

  // Need at least 4 subrequests to select, lock, fetch objects/uploads, and commit DB batch.
  if (budget.remaining >= 4 && budget.tryConsume(1)) {
    const { results: candidates } = await db
      .prepare(
        `SELECT id, owner_id
         FROM chat_threads
         WHERE owner_id LIKE ?
           AND updated_at < ?
           AND (active_run_id IS NULL OR active_run_id = 'deleting')
           AND ${activeUploadClause}
         ORDER BY updated_at ASC, id ASC
         LIMIT ?`,
      )
      .bind(GUEST_CHAT_OWNER_LIKE, threadCutoff, uploadCutoff, uploadCutoff, threadLimit)
      .all<ExpiredGuestThreadRow>();

    if (candidates.length && budget.remaining >= 3 && budget.tryConsume(1)) {
      const candidateIds = candidates.map((row) => row.id);
      const placeholders = candidateIds.map(() => "?").join(", ");
      const locked = await db
        .prepare(
          `UPDATE chat_threads
           SET active_run_id = 'deleting'
           WHERE id IN (${placeholders})
             AND owner_id LIKE ?
             AND updated_at < ?
             AND (active_run_id IS NULL OR active_run_id = 'deleting')
             AND ${activeUploadClause}
           RETURNING id, owner_id`,
        )
        .bind(
          ...candidateIds,
          GUEST_CHAT_OWNER_LIKE,
          threadCutoff,
          uploadCutoff,
          uploadCutoff,
        )
        .all<ExpiredGuestThreadRow>();

      const lockedIds = locked.results.map((row) => row.id);
      if (lockedIds.length) {
        const lockedPlaceholders = lockedIds.map(() => "?").join(", ");
        const failedThreadIds = new Set<string>();
        const threadKeys = new Map<string, Set<string>>();
        let fetchedLinks = false;

        if (budget.remaining >= 2 && budget.tryConsume(1)) {
          const [attResult, shardResult, uploadsResult] = await db.batch([
            db
              .prepare(
                `SELECT thread_id, object_key FROM chat_attachments WHERE thread_id IN (${lockedPlaceholders})`,
              )
              .bind(...lockedIds),
            db
              .prepare(
                `SELECT a.thread_id, v.object_key
                 FROM chat_vector_shards v
                 JOIN chat_attachments a ON a.id = v.attachment_id
                 WHERE a.thread_id IN (${lockedPlaceholders})`,
              )
              .bind(...lockedIds),
            db
              .prepare(
                `SELECT a.thread_id, a.object_key, s.upload_id
                 FROM chat_upload_sessions s
                 JOIN chat_attachments a ON a.id = s.attachment_id
                 WHERE a.thread_id IN (${lockedPlaceholders})
                   AND s.state != 'complete'`,
              )
              .bind(...lockedIds),
          ]);
          fetchedLinks = true;

          for (const row of [
            ...((attResult?.results ?? []) as ThreadObjectKeyRow[]),
            ...((shardResult?.results ?? []) as ThreadObjectKeyRow[]),
          ]) {
            if (!row.object_key) continue;
            const set = threadKeys.get(row.thread_id) ?? new Set<string>();
            set.add(row.object_key);
            threadKeys.set(row.thread_id, set);
          }

          for (const upload of (uploadsResult?.results ?? []) as ThreadMultipartUploadRow[]) {
            if (!upload.object_key || !upload.upload_id) continue;
            if (failedThreadIds.has(upload.thread_id)) continue;
            // Always reserve at least 1 subrequest for the final DB batch.
            if (budget.remaining <= 1 || !budget.tryConsume(1)) {
              failedThreadIds.add(upload.thread_id);
              continue;
            }
            try {
              await abortMultipartUploadIdempotent(bucket, upload.object_key, upload.upload_id);
            } catch (error) {
              errors += 1;
              failedThreadIds.add(upload.thread_id);
              logger.warn("storage_gc_guest_chat_upload_abort_failed", {
                threadId: upload.thread_id,
                name: error instanceof Error ? error.name : "Unknown",
              });
            }
          }
        } else {
          for (const id of lockedIds) failedThreadIds.add(id);
        }

        if (fetchedLinks) {
          const keysToDelete: string[] = [];
          const seenKeys = new Set<string>();
          for (const threadId of lockedIds) {
            if (failedThreadIds.has(threadId)) continue;
            for (const key of threadKeys.get(threadId) ?? []) {
              if (seenKeys.has(key)) continue;
              seenKeys.add(key);
              keysToDelete.push(key);
            }
          }

          const deletedKeys = new Set<string>();
          if (keysToDelete.length) {
            const reserveForDb = budget.remaining > 1 ? budget.fork(budget.remaining - 1) : null;
            if (reserveForDb) {
              const outcome = await deleteR2KeysInChunks(
                bucket,
                keysToDelete,
                limits.r2DeleteChunkSize,
                reserveForDb,
                (chunk, error) => {
                  logger.warn("storage_gc_guest_chat_r2_delete_failed", {
                    keys: chunk,
                    name: error instanceof Error ? error.name : "Unknown",
                  });
                },
              );
              for (const key of outcome.deletedKeys) deletedKeys.add(key);
              objectsDeleted += outcome.deletedCount;
              errors += outcome.errors;
            }
          }

          for (const threadId of lockedIds) {
            if (failedThreadIds.has(threadId)) continue;
            for (const key of threadKeys.get(threadId) ?? []) {
              if (!deletedKeys.has(key)) {
                failedThreadIds.add(threadId);
                break;
              }
            }
          }
        }

        const successfulIds = lockedIds.filter((id) => !failedThreadIds.has(id));
        const failedIds = lockedIds.filter((id) => failedThreadIds.has(id));

        if ((successfulIds.length || failedIds.length) && budget.tryConsume(1)) {
          const statements: S[] = [];
          let threadsDeleteIndex = -1;

          if (successfulIds.length) {
            const okPlaceholders = successfulIds.map(() => "?").join(", ");
            statements.push(
              db
                .prepare(
                  `DELETE FROM chat_message_reasoning WHERE message_id IN (SELECT id FROM chat_messages WHERE thread_id IN (${okPlaceholders}))`,
                )
                .bind(...successfulIds),
              db
                .prepare(
                  `DELETE FROM chat_upload_parts WHERE attachment_id IN (SELECT id FROM chat_attachments WHERE thread_id IN (${okPlaceholders}))`,
                )
                .bind(...successfulIds),
              db
                .prepare(
                  `DELETE FROM chat_upload_sessions WHERE attachment_id IN (SELECT id FROM chat_attachments WHERE thread_id IN (${okPlaceholders}))`,
                )
                .bind(...successfulIds),
              db
                .prepare(
                  `DELETE FROM chat_vector_shards WHERE attachment_id IN (SELECT id FROM chat_attachments WHERE thread_id IN (${okPlaceholders}))`,
                )
                .bind(...successfulIds),
              db
                .prepare(
                  `DELETE FROM chat_attachment_chunks WHERE attachment_id IN (SELECT id FROM chat_attachments WHERE thread_id IN (${okPlaceholders}))`,
                )
                .bind(...successfulIds),
              db
                .prepare(
                  `DELETE FROM chat_quiz_attempts WHERE quiz_id IN (SELECT id FROM chat_quizzes WHERE thread_id IN (${okPlaceholders}))`,
                )
                .bind(...successfulIds),
              db
                .prepare(`DELETE FROM chat_history_vectors WHERE thread_id IN (${okPlaceholders})`)
                .bind(...successfulIds),
              db
                .prepare(`DELETE FROM chat_messages WHERE thread_id IN (${okPlaceholders})`)
                .bind(...successfulIds),
              db
                .prepare(`DELETE FROM chat_runs WHERE thread_id IN (${okPlaceholders})`)
                .bind(...successfulIds),
              db
                .prepare(`DELETE FROM chat_attachments WHERE thread_id IN (${okPlaceholders})`)
                .bind(...successfulIds),
              db
                .prepare(`DELETE FROM chat_quizzes WHERE thread_id IN (${okPlaceholders})`)
                .bind(...successfulIds),
              db
                .prepare(`DELETE FROM chat_checkpoints WHERE thread_id IN (${okPlaceholders})`)
                .bind(...successfulIds),
            );
            threadsDeleteIndex = statements.length;
            statements.push(
              db
                .prepare(
                  `DELETE FROM chat_threads WHERE id IN (${okPlaceholders}) AND owner_id LIKE ? AND active_run_id = 'deleting'`,
                )
                .bind(...successfulIds, GUEST_CHAT_OWNER_LIKE),
            );
          }

          if (failedIds.length) {
            const failPlaceholders = failedIds.map(() => "?").join(", ");
            statements.push(
              db
                .prepare(
                  `UPDATE chat_threads SET active_run_id = NULL WHERE id IN (${failPlaceholders}) AND active_run_id = 'deleting'`,
                )
                .bind(...failedIds),
            );
          }

          const results = await db.batch(statements);
          if (threadsDeleteIndex >= 0) {
            threadsDeleted += Number(results[threadsDeleteIndex]?.meta.changes ?? 0);
          }
        }
      }
    }
  }

  if (budget.remaining > 0 && budget.tryConsume(1)) {
    const skillResult = await db
      .prepare(
        `DELETE FROM chat_skills
         WHERE id IN (
           SELECT s.id
           FROM chat_skills s
           WHERE s.owner_id LIKE ?
             AND s.updated_at < ?
             AND NOT EXISTS (
               SELECT 1
               FROM chat_threads t
               WHERE t.owner_id = s.owner_id
                 AND t.thread_skill_ids LIKE '%' || s.id || '%'
             )
           ORDER BY s.updated_at ASC, s.id ASC
           LIMIT ?
         )`,
      )
      .bind(GUEST_CHAT_OWNER_LIKE, threadCutoff, skillLimit)
      .run();
    skillsDeleted += Number(skillResult.meta.changes ?? 0);
  }

  return { threadsDeleted, skillsDeleted, objectsDeleted, errors };
}

export interface ReconcileFinalsOptions {
  finalsAllowlist?: ReadonlySet<string>;
  finalsSnapshots?: ReadonlySet<string>;
  loadCatalogDocumentKeys?: CatalogDocumentLoader;
  catalog?: ActiveFinalsCatalogSource;
  now?: number;
}

export async function reconcileFinalsR2(
  bucket: StorageGcBucket,
  dryRun: boolean,
  limits: StorageGcLimits,
  logger: StorageGcLogger,
  options?: ReconcileFinalsOptions,
  budget: StorageGcBudget = new StorageGcBudget(resolveSubrequestBudget(limits)),
): Promise<{ deleted: number; snapshotsDeleted: number; skippedReason?: string; errors?: number }> {
  const now = options?.now ?? Date.now();
  let allowlist: Set<string>;
  const snapshots = new Set<string>(options?.finalsSnapshots ?? []);
  const verifiedSnapshotCourses = new Set<string>();
  const protectedPrefixes = new Set<string>();

  const registerSnapshot = (snapshotKey: string) => {
    snapshots.add(snapshotKey);
    allowlist.add(snapshotKey);
    const course = corpusSnapshotCourse(snapshotKey);
    if (course) verifiedSnapshotCourses.add(course);
  };

  if (options?.finalsAllowlist) {
    allowlist = new Set(options.finalsAllowlist);
    for (const key of snapshots) registerSnapshot(key);
    for (const key of allowlist) {
      if (isCorpusSnapshotKey(key)) registerSnapshot(key);
    }
  } else {
    const built = buildActiveFinalsPdfAllowlist(options?.catalog);
    allowlist = built.allowlist;
    for (const snapshot of [...snapshots, ...built.snapshots]) registerSnapshot(snapshot);
    for (const prefix of built.protectedPrefixes) protectedPrefixes.add(prefix);
    const unresolved = new Set(built.emptyCourses);

    if (unresolved.size > 0 && options?.loadCatalogDocumentKeys) {
      if (budget.tryConsume(CATALOG_LOADER_SUBREQUESTS)) {
        try {
          const snapshot = await options.loadCatalogDocumentKeys([...unresolved]);
          const resolved = await resolveLoadedCatalogKeys(snapshot, [...unresolved], logger);
          for (const [course, keys] of resolved.keys) {
            for (const key of keys) allowlist.add(key);
            const snapshotKey = resolved.snapshots.get(course);
            if (snapshotKey) registerSnapshot(snapshotKey);
            unresolved.delete(course);
            protectedPrefixes.delete(`finals/${course}/`);
          }
        } catch (error) {
          logger.warn("storage_gc_catalog_keys_load_failed", {
            courses: [...built.emptyCourses],
            name: error instanceof Error ? error.name : "Unknown",
          });
        }
      } else {
        logger.warn("storage_gc_catalog_keys_budget_exhausted", {
          courses: [...unresolved],
        });
      }
    }

    for (const course of unresolved) protectedPrefixes.add(`finals/${course}/`);
  }

  if (allowlist.size === 0) {
    logger.warn("storage_gc_finals_r2_skipped", { reason: "empty_allowlist" });
    return { deleted: 0, snapshotsDeleted: 0, skippedReason: "empty_allowlist" };
  }

  let deleted = 0;
  let snapshotsDeleted = 0;
  let errors = 0;
  let cursor: string | undefined;

  for (let pageIndex = 0; pageIndex < limits.maxR2ListPages && deleted < limits.maxR2Deletes; pageIndex++) {
    if (budget.remaining <= 0 || !budget.tryConsume(1)) break;
    const listed = await bucket.list({
      prefix: "finals/",
      limit: limits.r2ListPageSize,
      ...(cursor ? { cursor } : {}),
    });

    const staleKeys: string[] = [];
    const staleSnapshotKeys = new Set<string>();
    for (const object of listed.objects) {
      if (deleted + staleKeys.length >= limits.maxR2Deletes) break;
      if (!object.key.startsWith("finals/")) continue;
      if (snapshots.has(object.key) || allowlist.has(object.key)) continue;
      let protectedCourse = false;
      for (const prefix of protectedPrefixes) {
        if (object.key.startsWith(prefix)) {
          protectedCourse = true;
          break;
        }
      }
      if (protectedCourse) continue;
      if (isCorpusSnapshotKey(object.key)) {
        const course = corpusSnapshotCourse(object.key);
        if (!course || !verifiedSnapshotCourses.has(course)) continue;
        const uploadedAt =
          object.uploaded instanceof Date
            ? object.uploaded.getTime()
            : Number.NaN;
        if (!Number.isFinite(uploadedAt) || now - uploadedAt < CORPUS_SNAPSHOT_GRACE_MS) {
          continue;
        }
        staleSnapshotKeys.add(object.key);
      }
      staleKeys.push(object.key);
    }

    if (staleKeys.length) {
      if (dryRun) {
        deleted += staleKeys.length;
        snapshotsDeleted += staleSnapshotKeys.size;
      } else {
        const outcome = await deleteR2KeysInChunks(
          bucket,
          staleKeys,
          limits.r2DeleteChunkSize,
          budget,
          (chunk, error) => {
            logger.warn("storage_gc_finals_r2_delete_failed", {
              keys: chunk,
              name: error instanceof Error ? error.name : "Unknown",
            });
          },
        );
        deleted += outcome.deletedCount;
        for (const key of outcome.deletedKeys) {
          if (staleSnapshotKeys.has(key)) snapshotsDeleted += 1;
        }
        errors += outcome.errors;
      }
    }

    if (!listed.truncated || !listed.cursor) break;
    cursor = listed.cursor;
  }

  return { deleted, snapshotsDeleted, ...(errors ? { errors } : {}) };
}

export async function reconcileGuestStepsR2<S extends StudyPreparedStatement>(
  db: StorageGcDb<S>,
  bucket: StorageGcBucket,
  now: number,
  dryRun: boolean,
  limits: StorageGcLimits,
  budget: StorageGcBudget = new StorageGcBudget(resolveSubrequestBudget(limits)),
  logger?: StorageGcLogger,
): Promise<{ deleted: number; errors?: number }> {
  let deleted = 0;
  let errors = 0;
  let cursor: string | undefined;
  const queryChunkSize = Math.max(
    1,
    Math.min(250, Math.floor(limits.r2ListPageSize) || 1),
  );

  for (let pageIndex = 0; pageIndex < limits.maxR2ListPages && deleted < limits.maxR2Deletes; pageIndex++) {
    if (budget.remaining <= 0 || !budget.tryConsume(1)) break;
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
    const checkedKeys = new Set<string>();
    for (let i = 0; i < expiredCandidates.length; i += queryChunkSize) {
      const slice = expiredCandidates.slice(i, i + queryChunkSize);
      if (budget.remaining <= 0 || !budget.tryConsume(1)) break;
      try {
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
        for (const key of slice) checkedKeys.add(key);
      } catch (error) {
        errors += 1;
        logger?.warn("storage_gc_guest_steps_r2_active_check_failed", {
          name: error instanceof Error ? error.name : "Unknown",
        });
        break;
      }
    }

    const remainingBudget = limits.maxR2Deletes - deleted;
    const orphanKeys = expiredCandidates
      .filter((key) => checkedKeys.has(key) && !activeReferenced.has(key))
      .slice(0, remainingBudget);

    if (orphanKeys.length) {
      if (dryRun) {
        deleted += orphanKeys.length;
      } else {
        const outcome = await deleteR2KeysInChunks(
          bucket,
          orphanKeys,
          limits.r2DeleteChunkSize,
          budget,
          (chunk, error) => {
            logger?.warn("storage_gc_guest_steps_r2_delete_failed", {
              keys: chunk,
              name: error instanceof Error ? error.name : "Unknown",
            });
          },
        );
        deleted += outcome.deletedCount;
        errors += outcome.errors;
      }
    }

    if (!listed.truncated || !listed.cursor) break;
    cursor = listed.cursor;
  }

  return { deleted, ...(errors ? { errors } : {}) };
}

export async function reconcileChatAttachmentsR2<S extends StudyPreparedStatement>(
  db: StorageGcDb<S>,
  bucket: StorageGcBucket,
  now: number,
  dryRun: boolean,
  limits: StorageGcLimits,
  budget: StorageGcBudget = new StorageGcBudget(resolveSubrequestBudget(limits)),
  logger?: StorageGcLogger,
  graceMs = CHAT_UPLOAD_LEASE_MS,
): Promise<{ deleted: number; errors?: number }> {
  let deleted = 0;
  let errors = 0;
  const cutoff = now - graceMs;
  const queryChunkSize = Math.max(
    1,
    Math.min(250, Math.floor(limits.r2ListPageSize) || 1),
  );

  for (let prefixIndex = 0; prefixIndex < CHAT_ATTACHMENT_R2_PREFIXES.length; prefixIndex++) {
    const prefix = CHAT_ATTACHMENT_R2_PREFIXES[prefixIndex];
    if (budget.remaining <= 0 || deleted >= limits.maxR2Deletes) break;
    const remainingPrefixes = CHAT_ATTACHMENT_R2_PREFIXES.length - prefixIndex;
    const prefixBudget =
      remainingPrefixes > 1 && budget.remaining >= remainingPrefixes
        ? budget.fork(Math.ceil(budget.remaining / remainingPrefixes))
        : budget;
    let cursor: string | undefined;

    for (
      let pageIndex = 0;
      pageIndex < limits.maxR2ListPages && deleted < limits.maxR2Deletes;
      pageIndex++
    ) {
      if (prefixBudget.remaining <= 0 || !prefixBudget.tryConsume(1)) break;
      const listed = await bucket.list({
        prefix,
        limit: limits.r2ListPageSize,
        ...(cursor ? { cursor } : {}),
      });

      const candidates: string[] = [];
      for (const object of listed.objects) {
        if (!object.key.startsWith(prefix)) continue;
        if (!(object.uploaded instanceof Date)) continue;
        const uploadedMs = object.uploaded.getTime();
        if (!Number.isFinite(uploadedMs) || uploadedMs >= cutoff) continue;
        candidates.push(object.key);
      }

      const activeReferenced = new Set<string>();
      const checkedKeys = new Set<string>();
      for (let i = 0; i < candidates.length; i += queryChunkSize) {
        const slice = candidates.slice(i, i + queryChunkSize);
        if (prefixBudget.remaining <= 0 || !prefixBudget.tryConsume(1)) break;
        try {
          const placeholders = slice.map(() => "?").join(", ");
          const [attachments, shards] = await db.batch<{ object_key: string | null }>([
            db
              .prepare(
                `SELECT object_key FROM chat_attachments WHERE object_key IN (${placeholders})`,
              )
              .bind(...slice),
            db
              .prepare(
                `SELECT object_key FROM chat_vector_shards WHERE object_key IN (${placeholders})`,
              )
              .bind(...slice),
          ]);
          for (const row of attachments?.results ?? []) {
            if (row.object_key) activeReferenced.add(row.object_key);
          }
          for (const row of shards?.results ?? []) {
            if (row.object_key) activeReferenced.add(row.object_key);
          }
          for (const key of slice) checkedKeys.add(key);
        } catch (error) {
          errors += 1;
          logger?.warn("storage_gc_chat_attachments_r2_active_check_failed", {
            prefix,
            name: error instanceof Error ? error.name : "Unknown",
          });
          break;
        }
      }

      const remainingDeletes = limits.maxR2Deletes - deleted;
      const orphanKeys = candidates
        .filter((key) => checkedKeys.has(key) && !activeReferenced.has(key))
        .slice(0, remainingDeletes);

      if (orphanKeys.length) {
        if (dryRun) {
          deleted += orphanKeys.length;
        } else {
          const outcome = await deleteR2KeysInChunks(
            bucket,
            orphanKeys,
            limits.r2DeleteChunkSize,
            prefixBudget,
            (chunk, error) => {
              logger?.warn("storage_gc_chat_attachments_r2_delete_failed", {
                prefix,
                keys: chunk,
                name: error instanceof Error ? error.name : "Unknown",
              });
            },
          );
          deleted += outcome.deletedCount;
          errors += outcome.errors;
        }
      }

      if (!listed.truncated || !listed.cursor) break;
      cursor = listed.cursor;
    }
  }

  return { deleted, ...(errors ? { errors } : {}) };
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
  const rootBudget = new StorageGcBudget(resolveSubrequestBudget(limits));

  const counts: StorageGcCounts = {
    finalsAiAdmissions: 0,
    finalsAiActive: 0,
    finalsGuestStepsRows: 0,
    finalsGuestStepsObjects: 0,
    chatUploadSessionsAborted: 0,
    chatUploadPartsDeleted: 0,
    chatUploadSessionsDeleted: 0,
    chatAttachmentsDeleted: 0,
    guestChatThreadsDeleted: 0,
    guestChatSkillsDeleted: 0,
    guestChatObjectsDeleted: 0,
    finalsReportSnapshotsDeleted: 0,
    finalsReportProposalsDeleted: 0,
    finalsR2ObjectsDeleted: 0,
    finalsR2SnapshotsDeleted: 0,
    guestStepR2OrphansDeleted: 0,
    chatAttachmentR2OrphansDeleted: 0,
  };
  const skipped: StorageGcSummary["skipped"] = {};
  let errors = 0;

  const runHourly = mode === "hourly" || mode === "full";
  const runDaily = mode === "daily" || mode === "full";

  if (runHourly) {
    try {
      const aiResult = await sweepExpiredAiAdmissions(
        deps.db,
        startedAt,
        dryRun,
        limits,
        rootBudget.fork(STEP_SUBREQUEST_CAPS.ai),
      );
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
        rootBudget.fork(STEP_SUBREQUEST_CAPS.guestSteps),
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
        rootBudget.fork(STEP_SUBREQUEST_CAPS.chatUploads),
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
      const reportResult = await sweepResolvedReportArtifacts(
        deps.db,
        startedAt,
        dryRun,
        limits,
        rootBudget.fork(STEP_SUBREQUEST_CAPS.reports),
      );
      counts.finalsReportSnapshotsDeleted = reportResult.snapshotsDeleted;
      counts.finalsReportProposalsDeleted = reportResult.proposalsDeleted;
    } catch (error) {
      errors += 1;
      logger.error("storage_gc_step_error", {
        step: "finals_report_artifacts",
        name: error instanceof Error ? error.name : "Unknown",
      });
    }

    try {
      const guestChatResult = await sweepExpiredGuestChats(
        deps.db,
        deps.bucket,
        startedAt,
        dryRun,
        limits,
        logger,
        rootBudget.fork(STEP_SUBREQUEST_CAPS.guestChats),
      );
      counts.guestChatThreadsDeleted = guestChatResult.threadsDeleted;
      counts.guestChatSkillsDeleted = guestChatResult.skillsDeleted;
      counts.guestChatObjectsDeleted = guestChatResult.objectsDeleted;
      errors += guestChatResult.errors;
    } catch (error) {
      errors += 1;
      logger.error("storage_gc_step_error", {
        step: "guest_chats",
        name: error instanceof Error ? error.name : "Unknown",
      });
    }
  }

  if (runDaily) {
    try {
      const finalsResult = await reconcileFinalsR2(
        deps.bucket,
        dryRun,
        limits,
        logger,
        {
          finalsAllowlist: options.finalsAllowlist,
          finalsSnapshots: options.finalsSnapshots,
          loadCatalogDocumentKeys: deps.loadCatalogDocumentKeys,
          now: startedAt,
        },
        rootBudget.fork(STEP_SUBREQUEST_CAPS.finalsR2),
      );
      counts.finalsR2ObjectsDeleted = finalsResult.deleted;
      counts.finalsR2SnapshotsDeleted = finalsResult.snapshotsDeleted;
      if (finalsResult.skippedReason) {
        skipped.finalsR2 = finalsResult.skippedReason;
      }
      errors += finalsResult.errors ?? 0;
    } catch (error) {
      errors += 1;
      logger.error("storage_gc_step_error", {
        step: "finals_r2",
        name: error instanceof Error ? error.name : "Unknown",
      });
    }

    try {
      const guestR2Result = await reconcileGuestStepsR2(
        deps.db,
        deps.bucket,
        startedAt,
        dryRun,
        limits,
        rootBudget.fork(STEP_SUBREQUEST_CAPS.guestR2),
        logger,
      );
      counts.guestStepR2OrphansDeleted = guestR2Result.deleted;
      errors += guestR2Result.errors ?? 0;
    } catch (error) {
      errors += 1;
      logger.error("storage_gc_step_error", {
        step: "guest_steps_r2",
        name: error instanceof Error ? error.name : "Unknown",
      });
    }

    try {
      const chatR2Result = await reconcileChatAttachmentsR2(
        deps.db,
        deps.bucket,
        startedAt,
        dryRun,
        limits,
        rootBudget.fork(STEP_SUBREQUEST_CAPS.chatR2),
        logger,
      );
      counts.chatAttachmentR2OrphansDeleted = chatR2Result.deleted;
      errors += chatR2Result.errors ?? 0;
    } catch (error) {
      errors += 1;
      logger.error("storage_gc_step_error", {
        step: "chat_attachments_r2",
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
    subrequests: rootBudget.spent,
    counts,
    ...(Object.keys(skipped).length ? { skipped } : {}),
    errors,
  };
  logger.log("storage_gc_summary", summary);
  return summary;
}
