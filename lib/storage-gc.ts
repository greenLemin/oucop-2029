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
export const CHAT_RUN_LEASE_MS = 125_000;
export const GUEST_CHAT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const GUEST_CHAT_OWNER_LIKE = "tutor:%:guest:%";
export const ACCOUNT_HISTORY_VECTOR_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const REPORT_RETENTION_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
export const UNREVIEWED_REPORT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const CORPUS_SNAPSHOT_RETENTION_GRACE_MS = 24 * 60 * 60 * 1000;
// Keep each cron invocation safely below Cloudflare's 50 subrequest free-tier cap.
export const SAFE_SUBREQUEST_BUDGET = 45;
// The catalog fallback loader performs two Supabase queries in parallel.
export const CATALOG_LOADER_SUBREQUESTS = 2;
// The lightweight course-revision loader queries only courses(id, manifest, revision).
export const COURSE_REVISION_LOADER_SUBREQUESTS = 1;

export const STEP_SUBREQUEST_CAPS = {
  ai: 3,
  guestSteps: 5,
  chatUploads: 11,
  guestChats: 6,
  historyVectors: 1,
  reports: 2,
  finalsR2: 6,
  guestR2: 5,
  chatR2: 6,
} as const;

export const FINALS_R2_PREFIX = "finals/";
export const GUEST_STEPS_R2_PREFIX = "guest-ai-steps/";

export const CHAT_ATTACHMENT_R2_PREFIXES = [
  "guest-chat/",
  "private-chat/",
  "tutor-chat/",
] as const;

export const ALL_R2_GC_PREFIXES = [
  FINALS_R2_PREFIX,
  GUEST_STEPS_R2_PREFIX,
  ...CHAT_ATTACHMENT_R2_PREFIXES,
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

export type StorageGcBatchLock = { readonly lockKey: string };

export type StorageGcBatchItem<S extends StudyPreparedStatement = StudyPreparedStatement> =
  | S
  | StorageGcBatchLock;

export interface StorageGcDb<S extends StudyPreparedStatement = StudyPreparedStatement> {
  prepare(sql: string): S;
  batch<T = Record<string, unknown>>(
    items: StorageGcBatchItem<S>[],
  ): Promise<StudyStatementResult<T>[]>;
}

const GUEST_CHAT_QUOTA_LOCK: StorageGcBatchLock = { lockKey: "quota:guest-chat" };
const TUTOR_ACCOUNT_QUOTA_LOCK: StorageGcBatchLock = { lockKey: "quota:tutor-account" };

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
  guestChatLimit?: number;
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
  guestChatLimit: 10,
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

export type CatalogDocumentLoaderOptions = {
  revisionCourseIds?: string[];
};

export type CatalogDocumentLoader = (
  courseIds: string[],
  options?: CatalogDocumentLoaderOptions,
) => Promise<CatalogDocumentSnapshot | CatalogDocumentRecord[] | string[]>;

export type CourseRevisionRecord = {
  id?: unknown;
  course?: unknown;
  manifest?: unknown;
  revision?: unknown;
};

export type CourseRevisionSnapshot = {
  manifests: Record<string, string> | CatalogDocumentManifestRecord[];
  revisions: Record<string, string> | CatalogDocumentRevisionRecord[];
};

export type CourseRevisionLoader = (
  courseIds: string[],
) => Promise<CourseRevisionSnapshot | CourseRevisionRecord[]>;

export interface SweepExpiredAiAdmissionsParams {
  now: number;
  batchSize: number;
  dryRun: boolean;
  callsCutoffDay: string;
}

export interface SweepExpiredAiAdmissionsRpcResult {
  finalsAiAdmissions: number;
  finalsAiActive: number;
  finalsAiRateCounters: number;
  finalsAiCalls: number;
  hasMore?: boolean;
}

export type SweepExpiredAiAdmissionsRpc = (
  params: SweepExpiredAiAdmissionsParams,
) => Promise<SweepExpiredAiAdmissionsRpcResult>;

export interface StorageGcDeps<S extends StudyPreparedStatement = StudyPreparedStatement> {
  db: StorageGcDb<S>;
  bucket: StorageGcBucket;
  sweepExpiredAiAdmissions: SweepExpiredAiAdmissionsRpc;
  loadCatalogDocumentKeys?: CatalogDocumentLoader;
  loadCourseRevisions?: CourseRevisionLoader;
}

export interface StorageGcOptions {
  cron?: string;
  mode?: StorageGcMode;
  dryRun?: boolean;
  now?: number;
  limits?: Partial<StorageGcLimits>;
  accountHistoryVectorRetentionMs?: number;
  unreviewedReportRetentionMs?: number;
  finalsAllowlist?: ReadonlySet<string>;
  finalsSnapshots?: ReadonlySet<string>;
  logger?: StorageGcLogger;
}

export interface StorageGcCounts {
  finalsAiAdmissions: number;
  finalsAiActive: number;
  finalsAiRateCounters: number;
  finalsAiCalls: number;
  finalsGuestStepsRows: number;
  finalsGuestStepsObjects: number;
  chatUploadSessionsAborted: number;
  chatUploadPartsDeleted: number;
  chatUploadSessionsDeleted: number;
  chatAttachmentsDeleted: number;
  guestThreadsDeleted: number;
  guestThreadAttachmentsDeleted: number;
  guestThreadUploadsAborted: number;
  guestSkillsDeleted: number;
  chatHistoryVectorsDeleted: number;
  finalsReportSnapshotsDeleted: number;
  finalsReportProposalsDeleted: number;
  finalsReportsExpired: number;
  finalsR2ObjectsDeleted: number;
  guestStepR2OrphansDeleted: number;
  chatAttachmentR2OrphansDeleted: number;
}

export type StorageGcStepId =
  | "finals_ai_admissions"
  | "finals_guest_steps"
  | "chat_uploads"
  | "guest_chats"
  | "chat_history_vectors"
  | "finals_report_artifacts"
  | "finals_r2"
  | "guest_steps_r2"
  | "chat_attachments_r2";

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
  failedSteps: StorageGcStepId[];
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

type CatalogDocumentShape = { id?: unknown; sha256?: unknown; pages?: unknown };
type CatalogEntryShape = { data?: { documents?: unknown; revision?: unknown } };

export type BundledCourseManifestDocument = {
  id: string;
  sha256: string;
  pages: number;
};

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
  coursesMissingRevision: Set<string>;
  bundledManifestDocuments: Map<string, BundledCourseManifestDocument[]>;
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const SNAPSHOT_KEY_PATTERN = /^finals\/[^/]+\/corpus-[^/]+\.json$/;

export function activeFinalsSnapshotKey(course: string, revision: string): string {
  return `finals/${course}/corpus-${revision.toLowerCase()}.json`;
}

export function isCorpusSnapshotKey(key: string): boolean {
  return SNAPSHOT_KEY_PATTERN.test(key);
}

function corpusSnapshotCoursePrefix(key: string): string | null {
  if (!isCorpusSnapshotKey(key)) return null;
  const secondSlash = key.indexOf("/", FINALS_R2_PREFIX.length);
  return secondSlash > FINALS_R2_PREFIX.length ? key.slice(0, secondSlash + 1) : null;
}

export function buildActiveFinalsPdfAllowlist(
  catalog: ActiveFinalsCatalogSource = { courses, findCourse },
): FinalsPdfAllowlistResult {
  const allowlist = new Set<string>();
  const snapshots = new Set<string>();
  const emptyCourses = new Set<string>();
  const incompleteCourses = new Set<string>();
  const protectedPrefixes = new Set<string>();
  const coursesMissingRevision = new Set<string>();
  const bundledManifestDocuments = new Map<string, BundledCourseManifestDocument[]>();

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
    let manifestValid = true;
    const keys: string[] = [];
    const manifestDocs: BundledCourseManifestDocument[] = [];
    const seenIds = new Set<string>();
    for (const document of documents) {
      const id = typeof document.id === "string" ? document.id.trim() : "";
      const sha256 = typeof document.sha256 === "string" ? document.sha256.trim() : "";
      if (!id || id.includes("/") || !SHA256_PATTERN.test(sha256)) {
        complete = false;
        manifestValid = false;
        continue;
      }
      keys.push(`finals/${course.id}/${id}/${sha256}.pdf`);
      const pages = typeof document.pages === "number" ? document.pages : Number(document.pages);
      if (!Number.isInteger(pages) || pages <= 0 || seenIds.has(id)) {
        manifestValid = false;
      } else {
        seenIds.add(id);
        manifestDocs.push({ id, sha256, pages });
      }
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
    } else if (manifestValid && manifestDocs.length > 0) {
      coursesMissingRevision.add(course.id);
      bundledManifestDocuments.set(course.id, manifestDocs);
    }
  }

  return {
    allowlist,
    snapshots,
    emptyCourses,
    incompleteCourses,
    protectedPrefixes,
    coursesMissingRevision,
    bundledManifestDocuments,
  };
}

async function sha256HexText(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function computeCatalogManifestDigest(
  rows: ReadonlyArray<BundledCourseManifestDocument>,
): Promise<string> {
  const identity = [...rows]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((row) => [row.id, row.sha256, row.pages]);
  return sha256HexText(JSON.stringify(identity));
}

function parseManifestMap(rawManifests: unknown): Map<string, string> {
  const manifests = new Map<string, string>();
  if (Array.isArray(rawManifests)) {
    for (const item of rawManifests) {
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
  } else if (rawManifests && typeof rawManifests === "object") {
    for (const [course, value] of Object.entries(rawManifests as Record<string, unknown>)) {
      if (typeof value === "string" && value.trim()) manifests.set(course, value.trim().toLowerCase());
    }
  }
  return manifests;
}

function parseRevisionMap(rawRevisions: unknown): Map<string, string> {
  const revisions = new Map<string, string>();
  if (Array.isArray(rawRevisions)) {
    for (const item of rawRevisions) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const course =
        typeof record.id === "string"
          ? record.id
          : typeof record.course === "string"
            ? record.course
            : "";
      const revision = typeof record.revision === "string" ? record.revision.trim().toLowerCase() : "";
      if (course && SHA256_PATTERN.test(revision)) revisions.set(course, revision);
    }
  } else if (rawRevisions && typeof rawRevisions === "object") {
    for (const [course, value] of Object.entries(rawRevisions as Record<string, unknown>)) {
      if (typeof value === "string" && SHA256_PATTERN.test(value.trim())) {
        revisions.set(course, value.trim().toLowerCase());
      }
    }
  }
  return revisions;
}

async function resolveLoadedCourseRevisions(
  snapshot: unknown,
  courseIds: readonly string[],
  bundledManifestDocuments: ReadonlyMap<string, ReadonlyArray<BundledCourseManifestDocument>>,
  logger: StorageGcLogger,
): Promise<Map<string, string>> {
  const snapshots = new Map<string, string>();
  const requested = new Set(courseIds);
  if (requested.size === 0) return snapshots;

  if (!snapshot || typeof snapshot !== "object") {
    logger.warn("storage_gc_course_revisions_unverified", {
      reason: "unstructured_result",
      courses: [...requested],
    });
    return snapshots;
  }

  let manifests: Map<string, string>;
  let revisions: Map<string, string>;
  if (Array.isArray(snapshot)) {
    manifests = parseManifestMap(snapshot);
    revisions = parseRevisionMap(snapshot);
  } else {
    const raw = snapshot as { manifests?: unknown; revisions?: unknown };
    if (
      !raw.manifests ||
      typeof raw.manifests !== "object" ||
      !raw.revisions ||
      typeof raw.revisions !== "object"
    ) {
      logger.warn("storage_gc_course_revisions_unverified", {
        reason: "missing_manifests_or_revisions",
        courses: [...requested],
      });
      return snapshots;
    }
    manifests = parseManifestMap(raw.manifests);
    revisions = parseRevisionMap(raw.revisions);
  }

  for (const course of requested) {
    const rows = bundledManifestDocuments.get(course);
    if (!rows?.length) continue;
    const manifest = manifests.get(course);
    if (!manifest) continue;
    const revision = revisions.get(course);
    if (!revision) continue;
    const computed = await computeCatalogManifestDigest(rows);
    if (computed !== manifest) continue;
    snapshots.set(course, activeFinalsSnapshotKey(course, revision));
  }

  const unresolved = [...requested].filter((course) => !snapshots.has(course));
  if (unresolved.length) {
    logger.warn("storage_gc_course_revisions_unverified", {
      reason: "partial_or_mismatched_result",
      courses: unresolved,
    });
  }
  return snapshots;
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

  const manifests = parseManifestMap(raw.manifests);
  const revisions = parseRevisionMap(raw.revisions);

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
    const computed = await computeCatalogManifestDigest(rows);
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

const AI_CALLS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const aiCallsDayFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Chicago",
  dateStyle: "short",
});

export function aiCallsCutoffDay(now: number): string {
  return aiCallsDayFormat.format(new Date(now - AI_CALLS_RETENTION_MS));
}

export async function sweepExpiredAiAdmissions(
  sweepRpc: SweepExpiredAiAdmissionsRpc,
  now: number,
  dryRun: boolean,
  limits: StorageGcLimits,
  budget: StorageGcBudget = new StorageGcBudget(resolveSubrequestBudget(limits)),
): Promise<{
  finalsAiAdmissions: number;
  finalsAiActive: number;
  finalsAiRateCounters: number;
  finalsAiCalls: number;
}> {
  const callsCutoffDay = aiCallsCutoffDay(now);
  if (dryRun) {
    if (!budget.tryConsume(1)) {
      return {
        finalsAiAdmissions: 0,
        finalsAiActive: 0,
        finalsAiRateCounters: 0,
        finalsAiCalls: 0,
      };
    }
    const maxRows = limits.dbBatchSize * limits.maxDbBatches;
    const result = await sweepRpc({
      now,
      batchSize: maxRows,
      dryRun: true,
      callsCutoffDay,
    });
    return {
      finalsAiAdmissions: Number(result.finalsAiAdmissions ?? 0),
      finalsAiActive: Number(result.finalsAiActive ?? 0),
      finalsAiRateCounters: Number(result.finalsAiRateCounters ?? 0),
      finalsAiCalls: Number(result.finalsAiCalls ?? 0),
    };
  }

  let finalsAiAdmissions = 0;
  let finalsAiActive = 0;
  let finalsAiRateCounters = 0;
  let finalsAiCalls = 0;

  for (let batchIndex = 0; batchIndex < limits.maxDbBatches; batchIndex++) {
    if (budget.remaining <= 0 || !budget.tryConsume(1)) break;
    const result = await sweepRpc({
      now,
      batchSize: limits.dbBatchSize,
      dryRun: false,
      callsCutoffDay,
    });
    const admissions = Number(result.finalsAiAdmissions ?? 0);
    const active = Number(result.finalsAiActive ?? 0);
    const rateCounters = Number(result.finalsAiRateCounters ?? 0);
    const calls = Number(result.finalsAiCalls ?? 0);
    finalsAiAdmissions += admissions;
    finalsAiActive += active;
    finalsAiRateCounters += rateCounters;
    finalsAiCalls += calls;

    const hasMore =
      typeof result.hasMore === "boolean"
        ? result.hasMore
        : admissions >= limits.dbBatchSize ||
          active >= limits.dbBatchSize ||
          rateCounters >= limits.dbBatchSize ||
          calls >= limits.dbBatchSize;
    if (!hasMore) break;
  }

  return {
    finalsAiAdmissions,
    finalsAiActive,
    finalsAiRateCounters,
    finalsAiCalls,
  };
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
    Math.max(0, budget.remaining - 5),
  );
  let abandonedCount = 0;
  if (sessionBatchLimit > 0 && budget.tryConsume(1)) {
    const { results: candidates } = await db
      .prepare(abandonedSelectSql)
      .bind(cutoff, cutoff, cutoff, cutoff, sessionBatchLimit)
      .all<AbandonedUploadSessionRow>();
    abandonedCount = candidates.length;
    if (candidates.length && budget.tryConsume(1)) {
      const token = crypto.randomUUID();
      const claimedTokens = candidates.map((row) => {
        const objectKey = abortObjectKey(row);
        return !row.object_key && objectKey
          ? encodeUploadLeaseToken(token, objectKey)
          : token;
      });
      const claimStatements = candidates.map((row, index) =>
        db
          .prepare(
            `UPDATE chat_upload_sessions
             SET state = 'deleting', lease_token = ?, lease_at = ?
             WHERE attachment_id = ?
               AND (
                 (state = 'open' AND created_at < ?)
                 OR (state IN ('part', 'completing', 'deleting') AND (lease_at IS NULL OR lease_at < ?) AND created_at < ?)
               )
             RETURNING attachment_id`,
          )
          .bind(
            claimedTokens[index],
            now,
            row.attachment_id,
            cutoff,
            cutoff,
            cutoff,
          ),
      );
      const lockedResults = await db.batch<{ attachment_id: string }>([
        GUEST_CHAT_QUOTA_LOCK,
        TUTOR_ACCOUNT_QUOTA_LOCK,
        ...claimStatements,
      ]);
      const lockedRows: Array<{
        row: AbandonedUploadSessionRow;
        leaseToken: string;
      }> = [];
      for (let index = 0; index < candidates.length; index++) {
        const row = candidates[index];
        const result = lockedResults[index + 2];
        if (!row || !result?.results?.length) continue;
        lockedRows.push({ row, leaseToken: claimedTokens[index] ?? token });
      }

      const readyRows: Array<{
        row: AbandonedUploadSessionRow;
        leaseToken: string;
      }> = [];
      const failedRows: Array<{
        row: AbandonedUploadSessionRow;
        leaseToken: string;
      }> = [];
      for (const entry of lockedRows) {
        const { row } = entry;
        const objectKey = abortObjectKey(row);
        if (objectKey && row.upload_id) {
          if (!budget.tryConsume(1)) {
            failedRows.push(entry);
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
            failedRows.push(entry);
            continue;
          }
        }
        readyRows.push(entry);
      }

      const shardsByAttachment = new Map<string, string[]>();
      if (readyRows.length > 0) {
        if (budget.remaining >= 2 && budget.tryConsume(1)) {
          const attachmentIds = [...new Set(readyRows.map(({ row }) => row.attachment_id))];
          const placeholders = attachmentIds.map(() => "?").join(", ");
          const { results: shardRows } = await db
            .prepare(
              `SELECT attachment_id, object_key FROM chat_vector_shards WHERE attachment_id IN (${placeholders})`,
            )
            .bind(...attachmentIds)
            .all<{ attachment_id: string; object_key: string | null }>();
          for (const shard of shardRows) {
            if (!shard.object_key) continue;
            const existing = shardsByAttachment.get(shard.attachment_id);
            if (existing) existing.push(shard.object_key);
            else shardsByAttachment.set(shard.attachment_id, [shard.object_key]);
          }
        } else {
          for (const entry of readyRows) failedRows.push(entry);
          readyRows.length = 0;
        }
      }

      const rowKeysMap = new Map<string, string[]>();
      const objectKeysToDelete = new Set<string>();
      for (const { row } of readyRows) {
        const keys: string[] = [];
        if (row.object_key && row.attachment_status === "uploading") {
          keys.push(row.object_key);
        }
        const shardKeys = shardsByAttachment.get(row.attachment_id);
        if (shardKeys) {
          for (const key of shardKeys) keys.push(key);
        }
        const uniqueKeys = [...new Set(keys)];
        rowKeysMap.set(row.attachment_id, uniqueKeys);
        for (const key of uniqueKeys) objectKeysToDelete.add(key);
      }

      const deletedObjectKeys = new Set<string>();
      if (objectKeysToDelete.size > 0) {
        const reserveForDb = budget.remaining > 1 ? budget.fork(budget.remaining - 1) : null;
        if (reserveForDb) {
          const outcome = await deleteR2KeysInChunks(
            bucket,
            [...objectKeysToDelete],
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

      const successfulRows = readyRows.filter(({ row }) => {
        const keys = rowKeysMap.get(row.attachment_id) ?? [];
        return keys.every((key) => deletedObjectKeys.has(key));
      });
      for (const entry of readyRows) {
        if (!successfulRows.includes(entry)) failedRows.push(entry);
      }

      const statements: S[] = [];
      const resultsOrder: Array<{
        kind: "parts" | "session" | "attachment" | "restore" | "dependent";
        row: AbandonedUploadSessionRow;
      }> = [];
      for (const { row, leaseToken } of successfulRows) {
        statements.push(
          db.prepare("DELETE FROM chat_upload_parts WHERE attachment_id = ?").bind(row.attachment_id),
        );
        resultsOrder.push({ kind: "parts", row });
        statements.push(
          db
            .prepare("DELETE FROM chat_upload_sessions WHERE attachment_id = ? AND lease_token = ?")
            .bind(row.attachment_id, leaseToken),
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
      for (const { row, leaseToken } of failedRows) {
        const objectKey = abortObjectKey(row);
        if (!row.object_key && objectKey) {
          // Claimed deleting row already stores encodeUploadLeaseToken(token, objectKey) and lease_at = now.
          continue;
        }
        statements.push(
          db
            .prepare(
              "UPDATE chat_upload_sessions SET state = 'open', lease_token = NULL, lease_at = NULL WHERE attachment_id = ? AND lease_token = ?",
            )
            .bind(row.attachment_id, leaseToken),
        );
        resultsOrder.push({ kind: "restore", row });
      }
      if (statements.length && budget.tryConsume(1)) {
        const results = await db.batch([
          GUEST_CHAT_QUOTA_LOCK,
          TUTOR_ACCOUNT_QUOTA_LOCK,
          ...statements,
        ]);
        for (let index = 0; index < resultsOrder.length; index++) {
          const order = resultsOrder[index];
          if (!order) continue;
          const changes = Number(results[index + 2]?.meta.changes ?? 0);
          if (order.kind === "parts") partsDeleted += changes;
          else if (order.kind === "session") sessionsDeleted += changes;
          else if (order.kind === "attachment") attachmentsDeleted += changes;
        }
      }
    }
  }

  const remaining = Math.max(0, limits.chatUploadLimit - abandonedCount);
  if (remaining > 0 && budget.remaining >= 4) {
    const r2DeleteBudget = budget.remaining - 3;
    const maxOrphans = Math.max(
      0,
      Math.min(
        remaining,
        r2DeleteBudget * Math.max(1, Math.floor(limits.r2DeleteChunkSize)),
      ),
    );
    if (maxOrphans > 0 && budget.tryConsume(1)) {
      const { results: orphanAttachments } = await db
        .prepare(orphanSelectSql)
        .bind(cutoff, maxOrphans)
        .all<OrphanUploadingAttachmentRow>();
      if (orphanAttachments.length && budget.remaining >= 2 && budget.tryConsume(1)) {
        const orphanIds = [...new Set(orphanAttachments.map((row) => row.id))];
        const placeholders = orphanIds.map(() => "?").join(", ");
        const { results: shardRows } = await db
          .prepare(
            `SELECT attachment_id, object_key FROM chat_vector_shards WHERE attachment_id IN (${placeholders})`,
          )
          .bind(...orphanIds)
          .all<{ attachment_id: string; object_key: string | null }>();
        const shardsByAttachment = new Map<string, string[]>();
        for (const shard of shardRows) {
          if (!shard.object_key) continue;
          const existing = shardsByAttachment.get(shard.attachment_id);
          if (existing) existing.push(shard.object_key);
          else shardsByAttachment.set(shard.attachment_id, [shard.object_key]);
        }

        const rowKeysMap = new Map<string, string[]>();
        const allKeysToDelete = new Set<string>();
        for (const row of orphanAttachments) {
          const keys: string[] = [];
          if (row.object_key) keys.push(row.object_key);
          const shardKeys = shardsByAttachment.get(row.id);
          if (shardKeys) {
            for (const key of shardKeys) keys.push(key);
          }
          const uniqueKeys = [...new Set(keys)];
          rowKeysMap.set(row.id, uniqueKeys);
          for (const key of uniqueKeys) allKeysToDelete.add(key);
        }

        const deletedKeys = new Set<string>();
        const reserveForDb = budget.remaining > 1 ? budget.fork(budget.remaining - 1) : null;
        if (allKeysToDelete.size > 0 && reserveForDb) {
          const outcome = await deleteR2KeysInChunks(
            bucket,
            [...allKeysToDelete],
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
        const ready = orphanAttachments.filter((row) => {
          const keys = rowKeysMap.get(row.id) ?? [];
          return keys.every((key) => deletedKeys.has(key));
        });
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
          const results = await db.batch([
            GUEST_CHAT_QUOTA_LOCK,
            TUTOR_ACCOUNT_QUOTA_LOCK,
            ...statements,
          ]);
          for (let index = 0; index < order.length; index++) {
            const changes = Number(results[index + 2]?.meta.changes ?? 0);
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

type ExpiredGuestThreadRow = {
  id: string;
  owner_id: string;
};

type ThreadIncompleteUploadRow = {
  attachment_id: string;
  object_key: string;
  upload_id: string;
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
  attachmentsDeleted: number;
  uploadsAborted: number;
  skillsDeleted: number;
  errors: number;
}> {
  const cutoff = now - GUEST_CHAT_TTL_MS;
  const runLeaseCutoff = now - CHAT_RUN_LEASE_MS;
  const uploadLeaseCutoff = now - CHAT_UPLOAD_LEASE_MS;
  const threadBatchLimit = Math.max(
    0,
    Math.min(
      Math.floor(limits.guestChatLimit ?? DEFAULT_STORAGE_GC_LIMITS.guestChatLimit ?? 10),
      25,
    ),
  );

  const deleteOrphanSkillsSql = `DELETE FROM chat_skills
     WHERE owner_id LIKE ?
       AND updated_at < ?
       AND NOT EXISTS (
         SELECT 1 FROM chat_threads t
         WHERE t.owner_id = chat_skills.owner_id
           AND t.thread_skill_ids LIKE '%' || chat_skills.id || '%'
       )`;

  let threadsDeleted = 0;
  let attachmentsDeleted = 0;
  let uploadsAborted = 0;
  let skillsDeleted = 0;
  let errors = 0;

  if (dryRun) {
    if (!budget.tryConsume(1)) {
      return { threadsDeleted, attachmentsDeleted, uploadsAborted, skillsDeleted, errors };
    }
    const [threadsResult, skillsResult] = await db.batch<Record<string, unknown>>([
      db
        .prepare(
          `SELECT t.id, t.owner_id
           FROM chat_threads t
           WHERE t.owner_id LIKE ?
             AND t.updated_at < ?
             AND (
               t.active_run_id IS NULL
               OR t.active_run_id = 'deleting'
               OR NOT EXISTS (
                 SELECT 1 FROM chat_runs r
                 WHERE r.id = t.active_run_id
                   AND r.thread_id = t.id
                   AND r.status IN ('running', 'cancelling')
                   AND r.updated_at >= ?
               )
             )
             AND NOT EXISTS (
               SELECT 1 FROM chat_attachments a
               LEFT JOIN chat_upload_sessions s ON s.attachment_id = a.id
               WHERE a.thread_id = t.id
                 AND a.status = 'uploading'
                 AND (
                   (s.state IS NULL AND a.created_at >= ?)
                   OR (s.state = 'open' AND s.created_at >= ?)
                   OR (s.state IN ('part', 'completing', 'deleting') AND s.lease_at >= ?)
                 )
             )
           ORDER BY t.updated_at ASC, t.id ASC
           LIMIT ?`,
        )
        .bind(
          GUEST_CHAT_OWNER_LIKE,
          cutoff,
          runLeaseCutoff,
          uploadLeaseCutoff,
          uploadLeaseCutoff,
          uploadLeaseCutoff,
          threadBatchLimit,
        ),
      db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM chat_skills
           WHERE owner_id LIKE ?
             AND updated_at < ?
             AND NOT EXISTS (
               SELECT 1 FROM chat_threads t
               WHERE t.owner_id = chat_skills.owner_id
                 AND t.thread_skill_ids LIKE '%' || chat_skills.id || '%'
             )`,
        )
        .bind(GUEST_CHAT_OWNER_LIKE, cutoff),
    ]);
    const eligibleThreads = (threadsResult?.results ?? []) as ExpiredGuestThreadRow[];
    threadsDeleted = eligibleThreads.length;
    skillsDeleted = Number(
      (skillsResult?.results[0] as { count?: number | string } | undefined)?.count ?? 0,
    );
    if (eligibleThreads.length > 0 && budget.tryConsume(1)) {
      const placeholders = eligibleThreads.map(() => "?").join(", ");
      const threadIds = eligibleThreads.map((row) => row.id);
      const [attCountResult, uploadCountResult] = await db.batch<{ count: number | string }>([
        db
          .prepare(`SELECT COUNT(*) AS count FROM chat_attachments WHERE thread_id IN (${placeholders})`)
          .bind(...threadIds),
        db
          .prepare(
            `SELECT COUNT(*) AS count
             FROM chat_upload_sessions s
             JOIN chat_attachments a ON a.id = s.attachment_id
             WHERE a.thread_id IN (${placeholders}) AND s.state != 'complete'`,
          )
          .bind(...threadIds),
      ]);
      attachmentsDeleted = Number(attCountResult?.results[0]?.count ?? 0);
      uploadsAborted = Number(uploadCountResult?.results[0]?.count ?? 0);
    }
    return { threadsDeleted, attachmentsDeleted, uploadsAborted, skillsDeleted, errors };
  }

  let candidates: ExpiredGuestThreadRow[] = [];
  if (threadBatchLimit > 0 && budget.remaining >= 3 && budget.tryConsume(1)) {
    candidates = (
      await db
        .prepare(
          `SELECT id, owner_id
           FROM chat_threads
           WHERE owner_id LIKE ? AND updated_at < ?
           ORDER BY updated_at ASC, id ASC
           LIMIT ?`,
        )
        .bind(GUEST_CHAT_OWNER_LIKE, cutoff, threadBatchLimit)
        .all<ExpiredGuestThreadRow>()
    ).results;
  }

  type ClaimedThread = {
    id: string;
    ownerId: string;
    r2Keys: string[];
    uploads: Array<ThreadIncompleteUploadRow & { lease_token: string }>;
  };
  const claimed: ClaimedThread[] = [];
  if (candidates.length > 0 && budget.remaining >= 2 && budget.tryConsume(1)) {
    const prepareStatements: S[] = [];
    for (const candidate of candidates) {
      prepareStatements.push(
        db
          .prepare(
            `UPDATE chat_messages SET status = 'interrupted'
             WHERE thread_id = ? AND status = 'pending' AND id IN (
               SELECT assistant_id FROM chat_runs
               WHERE owner_id = ? AND thread_id = ? AND status IN ('running', 'cancelling') AND updated_at < ?
             )`,
          )
          .bind(candidate.id, candidate.owner_id, candidate.id, runLeaseCutoff),
        db
          .prepare(
            `UPDATE chat_runs SET status = 'interrupted'
             WHERE thread_id = ? AND owner_id = ? AND status IN ('running', 'cancelling') AND updated_at < ?`,
          )
          .bind(candidate.id, candidate.owner_id, runLeaseCutoff),
        db
          .prepare(
            `UPDATE chat_threads SET active_run_id = NULL
             WHERE id = ? AND owner_id = ? AND active_run_id IN (
               SELECT id FROM chat_runs WHERE thread_id = ? AND status NOT IN ('running', 'cancelling')
             )`,
          )
          .bind(candidate.id, candidate.owner_id, candidate.id),
        db
          .prepare(
            `UPDATE chat_threads SET active_run_id = 'deleting'
             WHERE id = ? AND owner_id = ? AND updated_at < ?
               AND (active_run_id IS NULL OR active_run_id = 'deleting')
               AND NOT EXISTS (
                 SELECT 1 FROM chat_attachments a
                 LEFT JOIN chat_upload_sessions s ON s.attachment_id = a.id
                 WHERE a.thread_id = chat_threads.id
                   AND a.status = 'uploading'
                   AND (
                     (s.state IS NULL AND a.created_at >= ?)
                     OR (s.state = 'open' AND s.created_at >= ?)
                     OR (s.state IN ('part', 'completing', 'deleting') AND s.lease_at >= ?)
                   )
               )
             RETURNING id, owner_id`,
          )
          .bind(
            candidate.id,
            candidate.owner_id,
            cutoff,
            uploadLeaseCutoff,
            uploadLeaseCutoff,
            uploadLeaseCutoff,
          ),
        db
          .prepare(
            `SELECT object_key FROM chat_attachments WHERE thread_id = ? AND user_id = ?
             UNION ALL
             SELECT v.object_key FROM chat_vector_shards v
             JOIN chat_attachments a ON a.id = v.attachment_id
             WHERE a.thread_id = ? AND a.user_id = ?`,
          )
          .bind(candidate.id, candidate.owner_id, candidate.id, candidate.owner_id),
        db
          .prepare(
            `SELECT a.id AS attachment_id, a.object_key, s.upload_id
             FROM chat_upload_sessions s
             JOIN chat_attachments a ON a.id = s.attachment_id
             WHERE a.thread_id = ? AND a.user_id = ? AND s.state != 'complete'`,
          )
          .bind(candidate.id, candidate.owner_id),
      );
    }
    const prepareResults = await db.batch<Record<string, unknown>>([
      GUEST_CHAT_QUOTA_LOCK,
      ...prepareStatements,
    ]);
    for (let index = 0; index < candidates.length; index++) {
      const candidate = candidates[index];
      const base = 1 + index * 6;
      const reserved = prepareResults[base + 3]?.results ?? [];
      if (!reserved.length) continue;
      const keyRows = (prepareResults[base + 4]?.results ?? []) as Array<{ object_key: string }>;
      const uploadRows = (prepareResults[base + 5]?.results ?? []) as ThreadIncompleteUploadRow[];
      claimed.push({
        id: candidate.id,
        ownerId: candidate.owner_id,
        r2Keys: [...new Set(keyRows.map((row) => row.object_key).filter(Boolean))],
        uploads: uploadRows.map((upload) => ({
          ...upload,
          lease_token: encodeUploadLeaseToken(crypto.randomUUID(), upload.object_key),
        })),
      });
    }
  }

  let skillsSwept = false;
  if (claimed.length > 0) {
    // Delete R2 objects before removing DB rows so transient R2 failures or
    // exhausted subrequest budget leave rows intact for a later GC retry.
    const allR2Keys = [...new Set(claimed.flatMap((thread) => thread.r2Keys))];
    const deletedObjectKeys = new Set<string>();
    if (allR2Keys.length > 0) {
      const reserveForDb = budget.remaining > 1 ? budget.fork(budget.remaining - 1) : null;
      if (reserveForDb) {
        const outcome = await deleteR2KeysInChunks(
          bucket,
          allR2Keys,
          limits.r2DeleteChunkSize,
          reserveForDb,
          (chunk, error) => {
            logger.warn("storage_gc_guest_thread_r2_delete_failed", {
              keys: chunk,
              name: error instanceof Error ? error.name : "Unknown",
            });
          },
        );
        for (const key of outcome.deletedKeys) deletedObjectKeys.add(key);
        errors += outcome.errors;
      }
    }
    const readyThreads = claimed.filter((thread) =>
      thread.r2Keys.every((key) => deletedObjectKeys.has(key)),
    );
    const restoreThreads = claimed.filter((thread) => !readyThreads.includes(thread));
    if (budget.tryConsume(1)) {
      const deleteStatements: StorageGcBatchItem<S>[] = [GUEST_CHAT_QUOTA_LOCK];
      const resultsOrder: Array<
        | { kind: "lock" | "other" | "attachments" | "skills" | "restore" }
        | { kind: "thread"; threadId: string }
      > = [{ kind: "lock" }];
      const ownedDeletingGuard =
        "AND EXISTS (SELECT 1 FROM chat_threads WHERE id = ? AND owner_id = ? AND active_run_id = 'deleting')";
      for (const thread of readyThreads) {
        deleteStatements.push(
          db
            .prepare(
              `DELETE FROM chat_message_reasoning WHERE message_id IN (SELECT id FROM chat_messages WHERE thread_id = ?) ${ownedDeletingGuard}`,
            )
            .bind(thread.id, thread.id, thread.ownerId),
        );
        resultsOrder.push({ kind: "other" });
        deleteStatements.push(
          db
            .prepare(
              `DELETE FROM chat_upload_parts WHERE attachment_id IN (SELECT id FROM chat_attachments WHERE thread_id = ?) ${ownedDeletingGuard}`,
            )
            .bind(thread.id, thread.id, thread.ownerId),
        );
        resultsOrder.push({ kind: "other" });
        deleteStatements.push(
          db
            .prepare(
              `DELETE FROM chat_upload_sessions WHERE attachment_id IN (SELECT id FROM chat_attachments WHERE thread_id = ?) AND state = 'complete' ${ownedDeletingGuard}`,
            )
            .bind(thread.id, thread.id, thread.ownerId),
        );
        resultsOrder.push({ kind: "other" });
        for (const upload of thread.uploads) {
          deleteStatements.push(
            db
              .prepare(
                `UPDATE chat_upload_sessions SET state = 'deleting', lease_token = ?, lease_at = ? WHERE attachment_id = ? AND upload_id = ? ${ownedDeletingGuard}`,
              )
              .bind(
                upload.lease_token,
                now,
                upload.attachment_id,
                upload.upload_id,
                thread.id,
                thread.ownerId,
              ),
          );
          resultsOrder.push({ kind: "other" });
        }
        deleteStatements.push(
          db
            .prepare(
              `DELETE FROM chat_vector_shards WHERE attachment_id IN (SELECT id FROM chat_attachments WHERE thread_id = ?) ${ownedDeletingGuard}`,
            )
            .bind(thread.id, thread.id, thread.ownerId),
        );
        resultsOrder.push({ kind: "other" });
        deleteStatements.push(
          db
            .prepare(
              `DELETE FROM chat_attachment_chunks WHERE attachment_id IN (SELECT id FROM chat_attachments WHERE thread_id = ?) ${ownedDeletingGuard}`,
            )
            .bind(thread.id, thread.id, thread.ownerId),
        );
        resultsOrder.push({ kind: "other" });
        deleteStatements.push(
          db
            .prepare(
              `DELETE FROM chat_quiz_attempts WHERE quiz_id IN (SELECT id FROM chat_quizzes WHERE thread_id = ?) ${ownedDeletingGuard}`,
            )
            .bind(thread.id, thread.id, thread.ownerId),
        );
        resultsOrder.push({ kind: "other" });
        for (const table of [
          "chat_history_vectors",
          "chat_messages",
          "chat_runs",
          "chat_attachments",
          "chat_quizzes",
          "chat_checkpoints",
        ] as const) {
          deleteStatements.push(
            db
              .prepare(`DELETE FROM ${table} WHERE thread_id = ? ${ownedDeletingGuard}`)
              .bind(thread.id, thread.id, thread.ownerId),
          );
          resultsOrder.push({ kind: table === "chat_attachments" ? "attachments" : "other" });
        }
        deleteStatements.push(
          db
            .prepare(
              "DELETE FROM chat_threads WHERE id = ? AND owner_id = ? AND active_run_id = 'deleting'",
            )
            .bind(thread.id, thread.ownerId),
        );
        resultsOrder.push({ kind: "thread", threadId: thread.id });
      }
      for (const thread of restoreThreads) {
        deleteStatements.push(
          db
            .prepare(
              "UPDATE chat_threads SET active_run_id = NULL WHERE id = ? AND owner_id = ? AND active_run_id = 'deleting'",
            )
            .bind(thread.id, thread.ownerId),
        );
        resultsOrder.push({ kind: "restore" });
      }
      deleteStatements.push(
        db.prepare(deleteOrphanSkillsSql).bind(GUEST_CHAT_OWNER_LIKE, cutoff),
      );
      resultsOrder.push({ kind: "skills" });

      const deletedThreadIds = new Set<string>();
      try {
        const deleteResults = await db.batch(deleteStatements);
        skillsSwept = true;
        for (let index = 0; index < deleteResults.length; index++) {
          const changes = Number(deleteResults[index]?.meta.changes ?? 0);
          const entry = resultsOrder[index];
          if (!entry) continue;
          if (entry.kind === "thread") {
            threadsDeleted += changes;
            if (changes > 0) deletedThreadIds.add(entry.threadId);
          } else if (entry.kind === "attachments") {
            attachmentsDeleted += changes;
          } else if (entry.kind === "skills") {
            skillsDeleted += changes;
          }
        }
      } catch (error) {
        if (budget.tryConsume(1)) {
          await db
            .batch([
              GUEST_CHAT_QUOTA_LOCK,
              ...claimed.map((thread) =>
                db
                  .prepare(
                    "UPDATE chat_threads SET active_run_id = NULL WHERE id = ? AND owner_id = ? AND active_run_id = 'deleting'",
                  )
                  .bind(thread.id, thread.ownerId),
              ),
            ])
            .catch(() => {});
        }
        throw error;
      }

      const allUploads = readyThreads
        .filter((thread) => deletedThreadIds.has(thread.id))
        .flatMap((thread) =>
          thread.uploads.map((upload) => ({ ...upload, threadId: thread.id })),
        );
      const abortedUploads: Array<{ attachment_id: string; lease_token: string }> = [];
      for (const upload of allUploads) {
        if (!budget.tryConsume(1)) break;
        try {
          await abortMultipartUploadIdempotent(bucket, upload.object_key, upload.upload_id);
          uploadsAborted += 1;
          abortedUploads.push({
            attachment_id: upload.attachment_id,
            lease_token: upload.lease_token,
          });
        } catch (error) {
          errors += 1;
          logger.warn("storage_gc_guest_thread_multipart_abort_failed", {
            threadId: upload.threadId,
            objectKey: upload.object_key,
            name: error instanceof Error ? error.name : "Unknown",
          });
        }
      }
      if (abortedUploads.length > 0 && budget.tryConsume(1)) {
        await db.batch(
          abortedUploads.map((upload) =>
            db
              .prepare(
                "DELETE FROM chat_upload_sessions WHERE attachment_id = ? AND lease_token = ?",
              )
              .bind(upload.attachment_id, upload.lease_token),
          ),
        );
      }
    }
  }

  if (!skillsSwept && budget.tryConsume(1)) {
    const [, skillResult] = await db.batch([
      GUEST_CHAT_QUOTA_LOCK,
      db.prepare(deleteOrphanSkillsSql).bind(GUEST_CHAT_OWNER_LIKE, cutoff),
    ]);
    skillsDeleted += Number(skillResult?.meta.changes ?? 0);
  }

  return { threadsDeleted, attachmentsDeleted, uploadsAborted, skillsDeleted, errors };
}

export async function sweepStaleChatHistoryVectors<S extends StudyPreparedStatement>(
  db: StorageGcDb<S>,
  now: number,
  dryRun: boolean,
  limits: StorageGcLimits,
  budget: StorageGcBudget = new StorageGcBudget(resolveSubrequestBudget(limits)),
  retentionMs = ACCOUNT_HISTORY_VECTOR_RETENTION_MS,
): Promise<{ vectorsDeleted: number }> {
  const cutoff = now - Math.max(0, retentionMs);
  const maxRows = limits.dbBatchSize * limits.maxDbBatches;

  if (dryRun) {
    if (!budget.tryConsume(1)) return { vectorsDeleted: 0 };
    const result = await db
      .prepare(
        `SELECT COUNT(*) AS count FROM (
           SELECT v.message_id
           FROM chat_history_vectors v
           LEFT JOIN chat_threads t ON t.id = v.thread_id
           WHERE t.id IS NULL OR (t.updated_at < ? AND t.active_run_id IS NULL)
           LIMIT ?
         ) AS limited`,
      )
      .bind(cutoff, maxRows)
      .first<{ count: number | string }>();
    return { vectorsDeleted: Number(result?.count ?? 0) };
  }

  let vectorsDeleted = 0;
  for (let batchIndex = 0; batchIndex < limits.maxDbBatches; batchIndex++) {
    if (budget.remaining <= 0 || !budget.tryConsume(1)) break;
    const result = await db
      .prepare(
        `DELETE FROM chat_history_vectors
         WHERE message_id IN (
           SELECT v.message_id
           FROM chat_history_vectors v
           LEFT JOIN chat_threads t ON t.id = v.thread_id
           WHERE t.id IS NULL OR (t.updated_at < ? AND t.active_run_id IS NULL)
           ORDER BY COALESCE(t.updated_at, 0) ASC, v.message_id ASC
           LIMIT ?
         )`,
      )
      .bind(cutoff, limits.dbBatchSize)
      .run();
    const changes = Number(result.meta.changes ?? 0);
    vectorsDeleted += changes;
    if (changes < limits.dbBatchSize) break;
  }

  return { vectorsDeleted };
}

export async function sweepResolvedReportArtifacts<S extends StudyPreparedStatement>(
  db: StorageGcDb<S>,
  now: number,
  dryRun: boolean,
  limits: StorageGcLimits,
  budget: StorageGcBudget = new StorageGcBudget(resolveSubrequestBudget(limits)),
  unreviewedRetentionMs = UNREVIEWED_REPORT_RETENTION_MS,
): Promise<{ snapshotsDeleted: number; proposalsDeleted: number; reportsExpired: number }> {
  const resolvedCutoff = now - REPORT_RETENTION_GRACE_MS;
  const unreviewedCutoff = now - Math.max(0, unreviewedRetentionMs);
  const maxRows = limits.dbBatchSize * limits.maxDbBatches;

  if (dryRun) {
    if (!budget.tryConsume(1)) {
      return { snapshotsDeleted: 0, proposalsDeleted: 0, reportsExpired: 0 };
    }
    const [snapshots, proposals, expiredReports] = await db.batch<{ count: number | string }>([
      db
        .prepare(
          `SELECT COUNT(*) AS count FROM (
             SELECT s.report_id
             FROM finals_report_snapshots s
             JOIN finals_question_reports r ON r.id = s.report_id
             WHERE (r.status IN ('corrected', 'no_change', 'rolled_back') AND r.updated_at < ?)
                OR (r.status = 'needs_owner' AND r.updated_at < ?)
                OR r.status = 'expired'
             LIMIT ?
           ) AS limited`,
        )
        .bind(resolvedCutoff, unreviewedCutoff, maxRows),
      db
        .prepare(
          `SELECT COUNT(*) AS count FROM (
             SELECT p.report_id
             FROM finals_report_proposals p
             JOIN finals_question_reports r ON r.id = p.report_id
             WHERE (r.status IN ('corrected', 'no_change', 'rolled_back') AND r.updated_at < ?)
                OR (r.status = 'needs_owner' AND r.updated_at < ?)
                OR r.status = 'expired'
             LIMIT ?
           ) AS limited`,
        )
        .bind(resolvedCutoff, unreviewedCutoff, maxRows),
      db
        .prepare(
          `SELECT COUNT(*) AS count FROM (
             SELECT r.id
             FROM finals_question_reports r
             WHERE r.status = 'needs_owner'
               AND r.updated_at < ?
             LIMIT ?
           ) AS limited`,
        )
        .bind(unreviewedCutoff, maxRows),
    ]);
    return {
      snapshotsDeleted: Number(snapshots?.results[0]?.count ?? 0),
      proposalsDeleted: Number(proposals?.results[0]?.count ?? 0),
      reportsExpired: Number(expiredReports?.results[0]?.count ?? 0),
    };
  }

  let snapshotsDeleted = 0;
  let proposalsDeleted = 0;
  let reportsExpired = 0;
  let moreSnapshots = true;
  let moreProposals = true;
  let moreExpiredReports = true;

  for (
    let batchIndex = 0;
    batchIndex < limits.maxDbBatches && (moreSnapshots || moreProposals || moreExpiredReports);
    batchIndex++
  ) {
    if (budget.remaining <= 0 || !budget.tryConsume(1)) break;
    const statements: S[] = [];
    const order: Array<"snapshots" | "proposals" | "expired"> = [];

    if (moreSnapshots) {
      statements.push(
        db
          .prepare(
            `DELETE FROM finals_report_snapshots
             WHERE report_id IN (
               SELECT s.report_id
               FROM finals_report_snapshots s
               JOIN finals_question_reports r ON r.id = s.report_id
               WHERE (r.status IN ('corrected', 'no_change', 'rolled_back') AND r.updated_at < ?)
                  OR (r.status = 'needs_owner' AND r.updated_at < ?)
                  OR r.status = 'expired'
               ORDER BY r.updated_at ASC, s.report_id ASC
               LIMIT ?
             )`,
          )
          .bind(resolvedCutoff, unreviewedCutoff, limits.dbBatchSize),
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
               WHERE (r.status IN ('corrected', 'no_change', 'rolled_back') AND r.updated_at < ?)
                  OR (r.status = 'needs_owner' AND r.updated_at < ?)
                  OR r.status = 'expired'
               ORDER BY r.updated_at ASC, p.report_id ASC
               LIMIT ?
             )`,
          )
          .bind(resolvedCutoff, unreviewedCutoff, limits.dbBatchSize),
      );
      order.push("proposals");
    }

    if (moreExpiredReports) {
      statements.push(
        db
          .prepare(
            `UPDATE finals_question_reports
             SET status = 'expired',
                 detail = 'Expired after retention window without owner review.',
                 updated_at = ?
             WHERE id IN (
               SELECT id
               FROM finals_question_reports
               WHERE status = 'needs_owner'
                 AND updated_at < ?
               ORDER BY updated_at ASC, id ASC
               LIMIT ?
             )`,
          )
          .bind(now, unreviewedCutoff, limits.dbBatchSize),
      );
      order.push("expired");
    }

    const results = await db.batch(statements);
    for (let i = 0; i < order.length; i++) {
      const changes = Number(results[i]?.meta.changes ?? 0);
      if (order[i] === "snapshots") {
        snapshotsDeleted += changes;
        if (changes < limits.dbBatchSize) moreSnapshots = false;
      } else if (order[i] === "proposals") {
        proposalsDeleted += changes;
        if (changes < limits.dbBatchSize) moreProposals = false;
      } else {
        reportsExpired += changes;
        if (changes < limits.dbBatchSize) moreExpiredReports = false;
      }
    }
  }

  return { snapshotsDeleted, proposalsDeleted, reportsExpired };
}

export interface StorageGcCursorRow {
  prefix: string;
  cursor: string | null;
  updated_at: number;
  last_completed_at: number | null;
  pages_scanned: number;
}

export interface StorageGcCursorUpdate {
  prefix: string;
  cursor: string | null;
  completed: boolean;
  pagesDelta: number;
  reset?: boolean;
}

export interface R2CursorContext {
  cursors: ReadonlyMap<string, StorageGcCursorRow>;
  pendingUpdates: Map<string, StorageGcCursorUpdate>;
}

export function isInvalidCursorError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return (
      typeof error === "string" &&
      /cursor|invalidargument|continuation.?token|expired.?token/i.test(error)
    );
  }
  const record = error as { name?: unknown; message?: unknown; code?: unknown };
  const text = [record.name, record.code, record.message]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" ");
  return /cursor|invalidargument|continuation.?token|expired.?token/i.test(text);
}

export async function loadStorageGcCursors<S extends StudyPreparedStatement>(
  db: StorageGcDb<S>,
  prefixes: readonly string[],
  budget: StorageGcBudget,
  logger?: StorageGcLogger,
): Promise<Map<string, StorageGcCursorRow>> {
  const map = new Map<string, StorageGcCursorRow>();
  if (!prefixes.length || budget.remaining <= 0 || !budget.tryConsume(1)) {
    return map;
  }
  try {
    const placeholders = prefixes.map(() => "?").join(", ");
    const { results } = await db
      .prepare(
        `SELECT prefix, cursor, updated_at, last_completed_at, pages_scanned FROM storage_gc_cursors WHERE prefix IN (${placeholders})`,
      )
      .bind(...prefixes)
      .all<{
        prefix: string;
        cursor: string | null;
        updated_at: number | string;
        last_completed_at: number | string | null;
        pages_scanned: number | string;
      }>();
    for (const row of results) {
      if (typeof row.prefix !== "string" || !row.prefix) continue;
      map.set(row.prefix, {
        prefix: row.prefix,
        cursor: typeof row.cursor === "string" && row.cursor.length > 0 ? row.cursor : null,
        updated_at: Number(row.updated_at ?? 0),
        last_completed_at:
          row.last_completed_at == null ? null : Number(row.last_completed_at),
        pages_scanned: Number(row.pages_scanned ?? 0),
      });
    }
  } catch (error) {
    logger?.warn("storage_gc_cursor_load_failed", {
      prefixes: [...prefixes],
      name: error instanceof Error ? error.name : "Unknown",
    });
  }
  return map;
}

export async function persistStorageGcCursors<S extends StudyPreparedStatement>(
  db: StorageGcDb<S>,
  updates: ReadonlyMap<string, StorageGcCursorUpdate>,
  now: number,
  dryRun: boolean,
  budget: StorageGcBudget,
  logger?: StorageGcLogger,
): Promise<boolean> {
  if (dryRun || updates.size === 0) return true;
  if (budget.remaining <= 0 || !budget.tryConsume(1)) return false;
  const statements: S[] = [];
  for (const update of updates.values()) {
    if (update.completed) {
      statements.push(
        db
          .prepare(
            `INSERT INTO storage_gc_cursors (prefix, cursor, updated_at, last_completed_at, pages_scanned)
             VALUES (?, NULL, ?, ?, ?)
             ON CONFLICT (prefix) DO UPDATE SET
               cursor = NULL,
               updated_at = EXCLUDED.updated_at,
               last_completed_at = EXCLUDED.last_completed_at,
               pages_scanned = storage_gc_cursors.pages_scanned + EXCLUDED.pages_scanned`,
          )
          .bind(update.prefix, now, now, update.pagesDelta),
      );
    } else if (update.cursor !== null) {
      statements.push(
        db
          .prepare(
            `INSERT INTO storage_gc_cursors (prefix, cursor, updated_at, last_completed_at, pages_scanned)
             VALUES (?, ?, ?, NULL, ?)
             ON CONFLICT (prefix) DO UPDATE SET
               cursor = EXCLUDED.cursor,
               updated_at = EXCLUDED.updated_at,
               pages_scanned = storage_gc_cursors.pages_scanned + EXCLUDED.pages_scanned`,
          )
          .bind(update.prefix, update.cursor, now, update.pagesDelta),
      );
    } else if (update.reset) {
      statements.push(
        db
          .prepare(
            `INSERT INTO storage_gc_cursors (prefix, cursor, updated_at, last_completed_at, pages_scanned)
             VALUES (?, NULL, ?, NULL, 0)
             ON CONFLICT (prefix) DO UPDATE SET
               cursor = NULL,
               updated_at = EXCLUDED.updated_at`,
          )
          .bind(update.prefix, now),
      );
    }
  }
  if (!statements.length) return true;
  try {
    await db.batch(statements);
    return true;
  } catch (error) {
    logger?.warn("storage_gc_cursor_save_failed", {
      prefixes: [...updates.keys()],
      name: error instanceof Error ? error.name : "Unknown",
    });
    return false;
  }
}

export function orderedChatPrefixes(
  cursors: ReadonlyMap<string, StorageGcCursorRow>,
  now: number,
): string[] {
  const count = CHAT_ATTACHMENT_R2_PREFIXES.length;
  const dayOffset = Math.floor(Math.max(0, now) / 86_400_000) % count;
  const rotated = CHAT_ATTACHMENT_R2_PREFIXES.map(
    (_, idx) => CHAT_ATTACHMENT_R2_PREFIXES[(idx + dayOffset) % count],
  );
  return rotated
    .map((prefix, rotatedIndex) => ({
      prefix,
      updatedAt: cursors.get(prefix)?.updated_at ?? 0,
      rotatedIndex,
    }))
    .sort((a, b) => a.updatedAt - b.updatedAt || a.rotatedIndex - b.rotatedIndex)
    .map((entry) => entry.prefix);
}

async function listR2PageWithCursorRecovery(
  bucket: StorageGcBucket,
  listOptions: Omit<StorageGcR2ListOptions, "cursor">,
  prefix: string,
  cursor: string | undefined,
  didResetCursor: boolean,
  budget: StorageGcBudget,
  logger?: StorageGcLogger,
): Promise<{ listed: R2Objects | null; cursorReset: boolean }> {
  if (budget.remaining <= 0 || !budget.tryConsume(1)) {
    return { listed: null, cursorReset: false };
  }
  try {
    const listed = await bucket.list({
      ...listOptions,
      ...(cursor ? { cursor } : {}),
    });
    return { listed, cursorReset: false };
  } catch (error) {
    if (cursor && !didResetCursor && isInvalidCursorError(error)) {
      logger?.warn("storage_gc_r2_cursor_reset", {
        prefix,
        name: error instanceof Error ? error.name : "Unknown",
      });
      return { listed: null, cursorReset: true };
    }
    throw error;
  }
}

export interface ReconcileFinalsOptions<S extends StudyPreparedStatement = StudyPreparedStatement> {
  finalsAllowlist?: ReadonlySet<string>;
  finalsSnapshots?: ReadonlySet<string>;
  loadCatalogDocumentKeys?: CatalogDocumentLoader;
  loadCourseRevisions?: CourseRevisionLoader;
  catalog?: ActiveFinalsCatalogSource;
  db?: StorageGcDb<S>;
  now?: number;
  cursorContext?: R2CursorContext;
}

export async function reconcileFinalsR2<S extends StudyPreparedStatement = StudyPreparedStatement>(
  bucket: StorageGcBucket,
  dryRun: boolean,
  limits: StorageGcLimits,
  logger: StorageGcLogger,
  options?: ReconcileFinalsOptions<S>,
  budget: StorageGcBudget = new StorageGcBudget(resolveSubrequestBudget(limits)),
): Promise<{ deleted: number; skippedReason?: string; errors?: number }> {
  let allowlist: Set<string>;
  const snapshots = new Set<string>(options?.finalsSnapshots ?? []);
  const protectedPrefixes = new Set<string>();

  if (options?.finalsAllowlist) {
    allowlist = new Set(options.finalsAllowlist);
    for (const key of snapshots) allowlist.add(key);
  } else {
    const built = buildActiveFinalsPdfAllowlist(options?.catalog);
    allowlist = built.allowlist;
    for (const snapshot of built.snapshots) snapshots.add(snapshot);
    for (const prefix of built.protectedPrefixes) protectedPrefixes.add(prefix);
    const unresolved = new Set(built.emptyCourses);
    const missingRevisions = new Set(built.coursesMissingRevision);

    if (unresolved.size > 0 && options?.loadCatalogDocumentKeys) {
      if (budget.tryConsume(CATALOG_LOADER_SUBREQUESTS)) {
        try {
          const snapshot = await options.loadCatalogDocumentKeys(
            [...unresolved],
            missingRevisions.size > 0 ? { revisionCourseIds: [...missingRevisions] } : undefined,
          );
          const resolved = await resolveLoadedCatalogKeys(snapshot, [...unresolved], logger);
          for (const [course, keys] of resolved.keys) {
            for (const key of keys) allowlist.add(key);
            const snapshotKey = resolved.snapshots.get(course);
            if (snapshotKey) {
              snapshots.add(snapshotKey);
              allowlist.add(snapshotKey);
            }
            unresolved.delete(course);
            protectedPrefixes.delete(`finals/${course}/`);
          }
          if (missingRevisions.size > 0) {
            const resolvedRevisions = await resolveLoadedCourseRevisions(
              snapshot,
              [...missingRevisions],
              built.bundledManifestDocuments,
              logger,
            );
            for (const snapshotKey of resolvedRevisions.values()) {
              snapshots.add(snapshotKey);
              allowlist.add(snapshotKey);
            }
          }
        } catch (error) {
          logger.warn("storage_gc_catalog_keys_load_failed", {
            courses: [...built.emptyCourses],
            name: error instanceof Error ? error.name : "Unknown",
          });
          if (missingRevisions.size > 0) {
            logger.warn("storage_gc_course_revisions_load_failed", {
              courses: [...missingRevisions],
              name: error instanceof Error ? error.name : "Unknown",
            });
          }
        }
      } else {
        logger.warn("storage_gc_catalog_keys_budget_exhausted", {
          courses: [...unresolved],
        });
        if (missingRevisions.size > 0) {
          logger.warn("storage_gc_course_revisions_budget_exhausted", {
            courses: [...missingRevisions],
          });
        }
      }
    } else if (missingRevisions.size > 0 && options?.loadCourseRevisions) {
      if (budget.tryConsume(COURSE_REVISION_LOADER_SUBREQUESTS)) {
        try {
          const revisionSnapshot = await options.loadCourseRevisions([...missingRevisions]);
          const resolvedRevisions = await resolveLoadedCourseRevisions(
            revisionSnapshot,
            [...missingRevisions],
            built.bundledManifestDocuments,
            logger,
          );
          for (const snapshotKey of resolvedRevisions.values()) {
            snapshots.add(snapshotKey);
            allowlist.add(snapshotKey);
          }
        } catch (error) {
          logger.warn("storage_gc_course_revisions_load_failed", {
            courses: [...missingRevisions],
            name: error instanceof Error ? error.name : "Unknown",
          });
        }
      } else {
        logger.warn("storage_gc_course_revisions_budget_exhausted", {
          courses: [...missingRevisions],
        });
      }
    }

    for (const course of unresolved) protectedPrefixes.add(`finals/${course}/`);
  }

  if (allowlist.size === 0) {
    logger.warn("storage_gc_finals_r2_skipped", { reason: "empty_allowlist" });
    return { deleted: 0, skippedReason: "empty_allowlist" };
  }

  const requestedNow = options?.now ?? Date.now();
  const nowIsFinite = Number.isFinite(requestedNow);
  const now = nowIsFinite ? requestedNow : Date.now();
  // Non-finite caller clocks must never bypass the snapshot age gate.
  const snapshotCutoff = nowIsFinite
    ? now - CORPUS_SNAPSHOT_RETENTION_GRACE_MS
    : Number.NaN;
  const verifiedSnapshotPrefixes = new Set<string>();
  for (const snapshotKey of snapshots) {
    const prefix = corpusSnapshotCoursePrefix(snapshotKey);
    if (prefix) verifiedSnapshotPrefixes.add(prefix);
  }

  const standaloneDb = !options?.cursorContext ? options?.db : undefined;
  const cursors = options?.cursorContext
    ? options.cursorContext.cursors
    : standaloneDb
      ? await loadStorageGcCursors(standaloneDb, [FINALS_R2_PREFIX], budget, logger)
      : new Map<string, StorageGcCursorRow>();
  const pendingUpdates =
    options?.cursorContext?.pendingUpdates ?? new Map<string, StorageGcCursorUpdate>();
  const workBudget =
    standaloneDb && !dryRun && budget.remaining >= 2
      ? budget.fork(budget.remaining - 1)
      : budget;

  let deleted = 0;
  let errors = 0;
  let cursor = cursors.get(FINALS_R2_PREFIX)?.cursor ?? undefined;
  let didResetCursor = false;
  let pagesScanned = 0;

  try {
    for (
      let pageIndex = 0;
      pageIndex < limits.maxR2ListPages && deleted < limits.maxR2Deletes;
    ) {
      const { listed, cursorReset } = await listR2PageWithCursorRecovery(
        bucket,
        {
          prefix: FINALS_R2_PREFIX,
          limit: limits.r2ListPageSize,
        },
        FINALS_R2_PREFIX,
        cursor,
        didResetCursor,
        workBudget,
        logger,
      );
      if (cursorReset) {
        didResetCursor = true;
        cursor = undefined;
        pendingUpdates.set(FINALS_R2_PREFIX, {
          prefix: FINALS_R2_PREFIX,
          cursor: null,
          completed: false,
          pagesDelta: pagesScanned,
          reset: true,
        });
        continue;
      }
      if (!listed) break;
      pageIndex += 1;

      const staleKeys: string[] = [];
      let hitDeleteCap = false;
      for (const object of listed.objects) {
        if (!object.key.startsWith(FINALS_R2_PREFIX)) continue;
        if (snapshots.has(object.key) || allowlist.has(object.key)) continue;
        if (isCorpusSnapshotKey(object.key)) {
          // Corpus snapshots are content-addressed and may be written just before
          // replace_corpus commits the new courses.revision. Only delete retired
          // snapshots for courses with a verified active snapshot once they are
          // older than CORPUS_SNAPSHOT_RETENTION_GRACE_MS.
          const coursePrefix = corpusSnapshotCoursePrefix(object.key);
          if (!coursePrefix || !verifiedSnapshotPrefixes.has(coursePrefix)) continue;
          if (!Number.isFinite(snapshotCutoff)) continue;
          if (!(object.uploaded instanceof Date)) continue;
          const uploadedMs = object.uploaded.getTime();
          if (!Number.isFinite(uploadedMs) || uploadedMs >= snapshotCutoff) continue;
        }
        let protectedCourse = false;
        for (const prefix of protectedPrefixes) {
          if (object.key.startsWith(prefix)) {
            protectedCourse = true;
            break;
          }
        }
        if (protectedCourse) continue;
        if (deleted + staleKeys.length >= limits.maxR2Deletes) {
          hitDeleteCap = true;
          break;
        }
        staleKeys.push(object.key);
      }

      let deleteComplete = true;
      if (staleKeys.length) {
        if (dryRun) {
          deleted += staleKeys.length;
        } else {
          const outcome = await deleteR2KeysInChunks(
            bucket,
            staleKeys,
            limits.r2DeleteChunkSize,
            workBudget,
            (chunk, error) => {
              logger.warn("storage_gc_finals_r2_delete_failed", {
                keys: chunk,
                name: error instanceof Error ? error.name : "Unknown",
              });
            },
          );
          deleted += outcome.deletedCount;
          errors += outcome.errors;
          if (outcome.deletedCount < staleKeys.length || outcome.errors > 0) {
            deleteComplete = false;
          }
        }
      }

      if (hitDeleteCap || !deleteComplete) break;

      pagesScanned += 1;
      if (!listed.truncated || !listed.cursor) {
        pendingUpdates.set(FINALS_R2_PREFIX, {
          prefix: FINALS_R2_PREFIX,
          cursor: null,
          completed: true,
          pagesDelta: pagesScanned,
        });
        break;
      }
      cursor = listed.cursor;
      pendingUpdates.set(FINALS_R2_PREFIX, {
        prefix: FINALS_R2_PREFIX,
        cursor,
        completed: false,
        pagesDelta: pagesScanned,
      });
    }
  } finally {
    if (standaloneDb && !dryRun && pendingUpdates.size > 0) {
      await persistStorageGcCursors(
        standaloneDb,
        pendingUpdates,
        now,
        dryRun,
        budget,
        logger,
      );
    }
  }

  return { deleted, ...(errors ? { errors } : {}) };
}

interface ReconcileR2OrphansOptions<S extends StudyPreparedStatement> {
  db: StorageGcDb<S>;
  bucket: StorageGcBucket;
  now: number;
  dryRun: boolean;
  limits: StorageGcLimits;
  budget: StorageGcBudget;
  logger?: StorageGcLogger;
  cursorContext?: R2CursorContext;
  cursorPrefixes: readonly string[];
  resolveScanPrefixes?: (cursors: ReadonlyMap<string, StorageGcCursorRow>) => readonly string[];
  listOptions?: Omit<StorageGcR2ListOptions, "prefix" | "limit" | "cursor">;
  isCandidate: (object: R2Object) => boolean;
  findActiveKeys: (slice: string[], activeReferenced: Set<string>) => Promise<void>;
  onActiveCheckError: (error: unknown, prefix: string) => void;
  onDeleteError: (chunk: string[], error: unknown, prefix: string) => void;
}

async function reconcileR2Orphans<S extends StudyPreparedStatement>(
  options: ReconcileR2OrphansOptions<S>,
): Promise<{ deleted: number; errors?: number }> {
  const {
    db,
    bucket,
    now,
    dryRun,
    limits,
    budget,
    logger,
    cursorContext,
    cursorPrefixes,
    resolveScanPrefixes,
    listOptions,
    isCandidate,
    findActiveKeys,
    onActiveCheckError,
    onDeleteError,
  } = options;

  const cursors = cursorContext
    ? cursorContext.cursors
    : await loadStorageGcCursors(db, cursorPrefixes, budget, logger);
  const pendingUpdates =
    cursorContext?.pendingUpdates ?? new Map<string, StorageGcCursorUpdate>();
  const workBudget =
    !cursorContext && !dryRun && budget.remaining >= 2
      ? budget.fork(budget.remaining - 1)
      : budget;

  let deleted = 0;
  let errors = 0;
  const queryChunkSize = Math.max(
    1,
    Math.min(250, Math.floor(limits.r2ListPageSize) || 1),
  );
  const prefixes = resolveScanPrefixes ? resolveScanPrefixes(cursors) : cursorPrefixes;

  try {
    for (let prefixIndex = 0; prefixIndex < prefixes.length; prefixIndex++) {
      const prefix = prefixes[prefixIndex];
      if (workBudget.remaining <= 0 || deleted >= limits.maxR2Deletes) break;
      const remainingPrefixes = prefixes.length - prefixIndex;
      const prefixBudget =
        remainingPrefixes > 1 && workBudget.remaining >= remainingPrefixes
          ? workBudget.fork(Math.ceil(workBudget.remaining / remainingPrefixes))
          : workBudget;
      let cursor = cursors.get(prefix)?.cursor ?? undefined;
      let didResetCursor = false;
      let pagesScanned = 0;

      for (
        let pageIndex = 0;
        pageIndex < limits.maxR2ListPages && deleted < limits.maxR2Deletes;
      ) {
        const { listed, cursorReset } = await listR2PageWithCursorRecovery(
          bucket,
          {
            prefix,
            limit: limits.r2ListPageSize,
            ...(listOptions ?? {}),
          },
          prefix,
          cursor,
          didResetCursor,
          prefixBudget,
          logger,
        );
        if (cursorReset) {
          didResetCursor = true;
          cursor = undefined;
          pendingUpdates.set(prefix, {
            prefix,
            cursor: null,
            completed: false,
            pagesDelta: pagesScanned,
            reset: true,
          });
          continue;
        }
        if (!listed) break;
        pageIndex += 1;

        const candidates: string[] = [];
        for (const object of listed.objects) {
          if (!object.key.startsWith(prefix) || !isCandidate(object)) continue;
          candidates.push(object.key);
        }

        const activeReferenced = new Set<string>();
        const checkedKeys = new Set<string>();
        let activeCheckComplete = true;
        for (let i = 0; i < candidates.length; i += queryChunkSize) {
          const slice = candidates.slice(i, i + queryChunkSize);
          if (prefixBudget.remaining <= 0 || !prefixBudget.tryConsume(1)) {
            activeCheckComplete = false;
            break;
          }
          try {
            await findActiveKeys(slice, activeReferenced);
            for (const key of slice) checkedKeys.add(key);
          } catch (error) {
            errors += 1;
            activeCheckComplete = false;
            onActiveCheckError(error, prefix);
            break;
          }
        }

        const remainingDeletes = limits.maxR2Deletes - deleted;
        const allOrphanKeys = candidates.filter(
          (key) => checkedKeys.has(key) && !activeReferenced.has(key),
        );
        const hitDeleteCap = allOrphanKeys.length > remainingDeletes;
        const orphanKeys = allOrphanKeys.slice(0, remainingDeletes);

        let deleteComplete = true;
        if (orphanKeys.length) {
          if (dryRun) {
            deleted += orphanKeys.length;
          } else {
            const outcome = await deleteR2KeysInChunks(
              bucket,
              orphanKeys,
              limits.r2DeleteChunkSize,
              prefixBudget,
              (chunk, error) => onDeleteError(chunk, error, prefix),
            );
            deleted += outcome.deletedCount;
            errors += outcome.errors;
            if (outcome.deletedCount < orphanKeys.length || outcome.errors > 0) {
              deleteComplete = false;
            }
          }
        }

        if (!activeCheckComplete || hitDeleteCap || !deleteComplete) break;

        pagesScanned += 1;
        if (!listed.truncated || !listed.cursor) {
          pendingUpdates.set(prefix, {
            prefix,
            cursor: null,
            completed: true,
            pagesDelta: pagesScanned,
          });
          break;
        }
        cursor = listed.cursor;
        pendingUpdates.set(prefix, {
          prefix,
          cursor,
          completed: false,
          pagesDelta: pagesScanned,
        });
      }
    }
  } finally {
    if (!cursorContext && !dryRun && pendingUpdates.size > 0) {
      await persistStorageGcCursors(db, pendingUpdates, now, dryRun, budget, logger);
    }
  }

  return { deleted, ...(errors ? { errors } : {}) };
}

export async function reconcileGuestStepsR2<S extends StudyPreparedStatement>(
  db: StorageGcDb<S>,
  bucket: StorageGcBucket,
  now: number,
  dryRun: boolean,
  limits: StorageGcLimits,
  budget: StorageGcBudget = new StorageGcBudget(resolveSubrequestBudget(limits)),
  logger?: StorageGcLogger,
  cursorContext?: R2CursorContext,
): Promise<{ deleted: number; errors?: number }> {
  return reconcileR2Orphans({
    db,
    bucket,
    now,
    dryRun,
    limits,
    budget,
    logger,
    cursorContext,
    cursorPrefixes: [GUEST_STEPS_R2_PREFIX],
    listOptions: { include: ["customMetadata"] },
    isCandidate: (object) => {
      const rawExpiresAt = object.customMetadata?.expiresAt;
      if (!rawExpiresAt) return false;
      const expiresAt = Number(rawExpiresAt);
      return Number.isFinite(expiresAt) && expiresAt <= now;
    },
    findActiveKeys: async (slice, activeReferenced) => {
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
    },
    onActiveCheckError: (error) => {
      logger?.warn("storage_gc_guest_steps_r2_active_check_failed", {
        name: error instanceof Error ? error.name : "Unknown",
      });
    },
    onDeleteError: (chunk, error) => {
      logger?.warn("storage_gc_guest_steps_r2_delete_failed", {
        keys: chunk,
        name: error instanceof Error ? error.name : "Unknown",
      });
    },
  });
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
  cursorContext?: R2CursorContext,
): Promise<{ deleted: number; errors?: number }> {
  const cutoff = now - graceMs;
  return reconcileR2Orphans({
    db,
    bucket,
    now,
    dryRun,
    limits,
    budget,
    logger,
    cursorContext,
    cursorPrefixes: CHAT_ATTACHMENT_R2_PREFIXES,
    resolveScanPrefixes: (cursors) => orderedChatPrefixes(cursors, now),
    isCandidate: (object) => {
      if (!(object.uploaded instanceof Date)) return false;
      const uploadedMs = object.uploaded.getTime();
      return Number.isFinite(uploadedMs) && uploadedMs < cutoff;
    },
    findActiveKeys: async (slice, activeReferenced) => {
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
    },
    onActiveCheckError: (error, prefix) => {
      logger?.warn("storage_gc_chat_attachments_r2_active_check_failed", {
        prefix,
        name: error instanceof Error ? error.name : "Unknown",
      });
    },
    onDeleteError: (chunk, error, prefix) => {
      logger?.warn("storage_gc_chat_attachments_r2_delete_failed", {
        prefix,
        keys: chunk,
        name: error instanceof Error ? error.name : "Unknown",
      });
    },
  });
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
    finalsAiRateCounters: 0,
    finalsAiCalls: 0,
    finalsGuestStepsRows: 0,
    finalsGuestStepsObjects: 0,
    chatUploadSessionsAborted: 0,
    chatUploadPartsDeleted: 0,
    chatUploadSessionsDeleted: 0,
    chatAttachmentsDeleted: 0,
    guestThreadsDeleted: 0,
    guestThreadAttachmentsDeleted: 0,
    guestThreadUploadsAborted: 0,
    guestSkillsDeleted: 0,
    chatHistoryVectorsDeleted: 0,
    finalsReportSnapshotsDeleted: 0,
    finalsReportProposalsDeleted: 0,
    finalsReportsExpired: 0,
    finalsR2ObjectsDeleted: 0,
    guestStepR2OrphansDeleted: 0,
    chatAttachmentR2OrphansDeleted: 0,
  };
  const skipped: StorageGcSummary["skipped"] = {};
  let errors = 0;
  const failedStepSet = new Set<StorageGcStepId>();
  const recordStepErrors = (step: StorageGcStepId, count: number) => {
    if (count > 0) {
      errors += count;
      failedStepSet.add(step);
    }
  };

  const runHourly = mode === "hourly" || mode === "full";
  const runDaily = mode === "daily" || mode === "full";

  if (runHourly) {
    try {
      const aiResult = await sweepExpiredAiAdmissions(
        deps.sweepExpiredAiAdmissions,
        startedAt,
        dryRun,
        limits,
        rootBudget.fork(STEP_SUBREQUEST_CAPS.ai),
      );
      counts.finalsAiAdmissions = aiResult.finalsAiAdmissions;
      counts.finalsAiActive = aiResult.finalsAiActive;
      counts.finalsAiRateCounters = aiResult.finalsAiRateCounters;
      counts.finalsAiCalls = aiResult.finalsAiCalls;
    } catch (error) {
      recordStepErrors("finals_ai_admissions", 1);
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
      recordStepErrors("finals_guest_steps", guestResult.errors);
    } catch (error) {
      recordStepErrors("finals_guest_steps", 1);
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
      recordStepErrors("chat_uploads", chatResult.errors);
    } catch (error) {
      recordStepErrors("chat_uploads", 1);
      logger.error("storage_gc_step_error", {
        step: "chat_uploads",
        name: error instanceof Error ? error.name : "Unknown",
      });
    }

    try {
      const guestChatsResult = await sweepExpiredGuestChats(
        deps.db,
        deps.bucket,
        startedAt,
        dryRun,
        limits,
        logger,
        rootBudget.fork(STEP_SUBREQUEST_CAPS.guestChats),
      );
      counts.guestThreadsDeleted = guestChatsResult.threadsDeleted;
      counts.guestThreadAttachmentsDeleted = guestChatsResult.attachmentsDeleted;
      counts.guestThreadUploadsAborted = guestChatsResult.uploadsAborted;
      counts.guestSkillsDeleted = guestChatsResult.skillsDeleted;
      recordStepErrors("guest_chats", guestChatsResult.errors);
    } catch (error) {
      recordStepErrors("guest_chats", 1);
      logger.error("storage_gc_step_error", {
        step: "guest_chats",
        name: error instanceof Error ? error.name : "Unknown",
      });
    }

    try {
      const vectorResult = await sweepStaleChatHistoryVectors(
        deps.db,
        startedAt,
        dryRun,
        limits,
        rootBudget.fork(STEP_SUBREQUEST_CAPS.historyVectors),
        options.accountHistoryVectorRetentionMs ?? ACCOUNT_HISTORY_VECTOR_RETENTION_MS,
      );
      counts.chatHistoryVectorsDeleted = vectorResult.vectorsDeleted;
    } catch (error) {
      recordStepErrors("chat_history_vectors", 1);
      logger.error("storage_gc_step_error", {
        step: "chat_history_vectors",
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
        options.unreviewedReportRetentionMs ?? UNREVIEWED_REPORT_RETENTION_MS,
      );
      counts.finalsReportSnapshotsDeleted = reportResult.snapshotsDeleted;
      counts.finalsReportProposalsDeleted = reportResult.proposalsDeleted;
      counts.finalsReportsExpired = reportResult.reportsExpired;
    } catch (error) {
      recordStepErrors("finals_report_artifacts", 1);
      logger.error("storage_gc_step_error", {
        step: "finals_report_artifacts",
        name: error instanceof Error ? error.name : "Unknown",
      });
    }
  }

  if (runDaily) {
    const loadedCursors = await loadStorageGcCursors(
      deps.db,
      ALL_R2_GC_PREFIXES,
      rootBudget,
      logger,
    );
    const cursorContext: R2CursorContext = {
      cursors: loadedCursors,
      pendingUpdates: new Map<string, StorageGcCursorUpdate>(),
    };
    const writeReserve = !dryRun && rootBudget.remaining >= 2 ? 1 : 0;
    const availableForDaily = () => Math.max(0, rootBudget.remaining - writeReserve);

    try {
      const finalsAvail = availableForDaily();
      const finalsCap =
        mode === "daily"
          ? finalsAvail > 0
            ? Math.min(
                finalsAvail,
                Math.max(STEP_SUBREQUEST_CAPS.finalsR2, Math.floor(finalsAvail * 0.25)),
              )
            : 0
          : Math.min(finalsAvail, STEP_SUBREQUEST_CAPS.finalsR2);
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
            loadCourseRevisions: deps.loadCourseRevisions,
            db: deps.db,
            now: startedAt,
            cursorContext,
          },
          rootBudget.fork(finalsCap),
        );
        counts.finalsR2ObjectsDeleted = finalsResult.deleted;
        if (finalsResult.skippedReason) {
          skipped.finalsR2 = finalsResult.skippedReason;
        }
        recordStepErrors("finals_r2", finalsResult.errors ?? 0);
      } catch (error) {
        recordStepErrors("finals_r2", 1);
        logger.error("storage_gc_step_error", {
          step: "finals_r2",
          name: error instanceof Error ? error.name : "Unknown",
        });
      }

      const guestAvail = availableForDaily();
      const guestCap =
        mode === "daily"
          ? guestAvail > 0
            ? Math.min(
                guestAvail,
                Math.max(STEP_SUBREQUEST_CAPS.guestR2, Math.floor(guestAvail * 0.35)),
              )
            : 0
          : Math.min(guestAvail, STEP_SUBREQUEST_CAPS.guestR2);
      try {
        const guestR2Result = await reconcileGuestStepsR2(
          deps.db,
          deps.bucket,
          startedAt,
          dryRun,
          limits,
          rootBudget.fork(guestCap),
          logger,
          cursorContext,
        );
        counts.guestStepR2OrphansDeleted = guestR2Result.deleted;
        recordStepErrors("guest_steps_r2", guestR2Result.errors ?? 0);
      } catch (error) {
        recordStepErrors("guest_steps_r2", 1);
        logger.error("storage_gc_step_error", {
          step: "guest_steps_r2",
          name: error instanceof Error ? error.name : "Unknown",
        });
      }

      const chatAvail = availableForDaily();
      const chatCap =
        mode === "daily"
          ? chatAvail
          : Math.min(chatAvail, STEP_SUBREQUEST_CAPS.chatR2);
      try {
        const chatR2Result = await reconcileChatAttachmentsR2(
          deps.db,
          deps.bucket,
          startedAt,
          dryRun,
          limits,
          rootBudget.fork(chatCap),
          logger,
          CHAT_UPLOAD_LEASE_MS,
          cursorContext,
        );
        counts.chatAttachmentR2OrphansDeleted = chatR2Result.deleted;
        recordStepErrors("chat_attachments_r2", chatR2Result.errors ?? 0);
      } catch (error) {
        recordStepErrors("chat_attachments_r2", 1);
        logger.error("storage_gc_step_error", {
          step: "chat_attachments_r2",
          name: error instanceof Error ? error.name : "Unknown",
        });
      }
    } finally {
      if (!dryRun && cursorContext.pendingUpdates.size > 0) {
        await persistStorageGcCursors(
          deps.db,
          cursorContext.pendingUpdates,
          startedAt,
          dryRun,
          rootBudget,
          logger,
        );
      }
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
    failedSteps: [...failedStepSet],
  };
  logger.log("storage_gc_summary", summary);
  return summary;
}
