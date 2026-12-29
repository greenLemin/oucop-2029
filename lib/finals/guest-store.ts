import { answerComplete, gradeAnswer, sanitizeAnswer, writtenValues } from "@/lib/finals/answers";
import { scorePercent } from "./decimal-compare";
import type { Answer, Attempt, AttemptSummary, CourseReadiness, Objective, Question, QuestionReview } from "@/lib/finals/types";
import type { CalculationImportItem } from "./calculation-templates";
import type { DrillQuestionProgress } from "./drill-pool";
import type { GuestDrillExportRecord } from "./guest-drill-contract";
import { guestBankDigest, guestDrillRevisionKey, type GuestBank, type GuestDrillBank } from "./guest-practice";
import { isGuestDraftContinuationExpired } from "./guest-merge";
import { computeObjectiveCoverage } from "./objective-coverage";
import { versionTitle } from "./premade";
import { objectiveScores, publicQuestion, reviewAnswer } from "./question-review";
import { isMixedCourse, MIXED_COURSE_ID, reviewQuestionIdFor } from "./mixed";
import { dueDrillTitle } from "./review-constants";

const dbName = "p2-finals-guest-v1";
const storeName = "attempts";
const readinessStoreName = "guest-readiness";
const readinessMetaStoreName = "guest-readiness-meta";
const readinessBackfillKey = "backfill";
const reviewFlagStoreName = "guest-review-flags";
const aiStoreName = "guest-ai";
const tutorStoreName = "guest-tutor";
const writtenSyncGraceMs = 2_000;
type ReadinessMetaRecord = { key: string; complete: boolean };
export type GuestReviewFlagRecord = {
  key: string;
  course: string;
  questionId: string;
  flagged: boolean;
  flaggedAt: number;
};
export type GuestRecord = {
  id: string; course: string; version: string | null; kind?: "premade" | "drill" | "ai"; drillType?: "catalog" | "calculation"; title?: string; dueDrill?: boolean; guestAIId?: string;
  mode: "exam" | "study"; createdAt: number; updatedAt: number;
  deadline: number | null; submittedAt: number | null; answers: Record<string, Answer>; flags: string[]; checked: string[]; cursor: number;
  questions: Question[];
  bankRevision?: string;
  reviewSources?: string[];
};
export type GuestExportRecord = Pick<GuestRecord, "id" | "course" | "version" | "mode" | "createdAt" | "updatedAt" | "deadline" | "submittedAt" | "answers" | "flags" | "checked" | "cursor"> & { version: string };
export type GuestAIRecord = {
  id: string; course: string; title: string; createdAt: number; updatedAt: number;
  continuation?: string; artifact?: string; status: string; build?: unknown; settings?: unknown; lastError?: string; manualPause?: boolean; lease?: { owner: string; until: number };
  pendingStep?: { id: string; action: "advance" | "resume"; createdAt: number };
};
export type GuestAIImportAttempt = {
  id: string; guestAIId: string; mode: "exam" | "study"; createdAt: number; updatedAt: number;
  deadline: number | null; submittedAt: number | null; answers: Record<string, Answer>; flags: string[]; checked: string[]; cursor: number;
};
export type GuestAIImportBatch = { id: string; course: string; title?: string; updatedAt: number; artifact: string; attempts: GuestAIImportAttempt[] };
export type GuestAIDraftExport = { id: string; course: string; title: string; updatedAt: number; continuation: string };
export type GuestTutorChat = { id: string; course: string; title: string; createdAt: number; updatedAt: number; messages: import("./types").TutorMessage[] };
export type GuestTutorAttemptContext = { id: string; title: string; mode: "exam" | "study"; version: string | null; guestAIId?: string;
  submittedAt: number | null; questions: { id: string; stem: string; correct: boolean; answered: Answer | null }[];
  objectives: { id: string; correct: number; total: number }[] };
export type GuestReviewItem = { dueAt?:number; question: Question; review: QuestionReview; attemptId: string; flagged: boolean; missed: boolean; unsure?: boolean; updatedAt: number };
export type GuestAttemptSummary = AttemptSummary & { needsRefresh?: boolean; guestAIId?: string };

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("IndexedDB is unavailable in this browser."));
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, 6);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(storeName)) {
        const store = db.createObjectStore(storeName, { keyPath: "id" });
        store.createIndex("course", "course", { unique: false });
        store.createIndex("updatedAt", "updatedAt", { unique: false });
      }
      const attemptStore = request.transaction!.objectStore(storeName);
      if (!attemptStore.indexNames.contains("guestAIId")) attemptStore.createIndex("guestAIId", "guestAIId", { unique: false });
      if (!db.objectStoreNames.contains(aiStoreName)) {
        const store = db.createObjectStore(aiStoreName, { keyPath: "id" });
        store.createIndex("course", "course", { unique: false });
        store.createIndex("updatedAt", "updatedAt", { unique: false });
      }
      if (!db.objectStoreNames.contains(tutorStoreName)) {
        const store = db.createObjectStore(tutorStoreName, { keyPath: "id" });
        store.createIndex("course", "course", { unique: false });
        store.createIndex("updatedAt", "updatedAt", { unique: false });
      }
      const createdReadiness = !db.objectStoreNames.contains(readinessStoreName);
      if (createdReadiness) {
        const readiness = db.createObjectStore(readinessStoreName, { keyPath: "id" });
        readiness.createIndex("course", "course", { unique: false });
      }
      if (!db.objectStoreNames.contains(readinessMetaStoreName)) {
        db.createObjectStore(readinessMetaStoreName, { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains(reviewFlagStoreName)) {
        const flags = db.createObjectStore(reviewFlagStoreName, { keyPath: "key" });
        flags.createIndex("course", "course", { unique: false });
      }
      if (createdReadiness) {
        const readiness = request.transaction!.objectStore(readinessStoreName);
        const meta = request.transaction!.objectStore(readinessMetaStoreName);
        // One-time projection backfill for existing guest attempts. Readiness
        // queries afterwards read only the compact projection store; failures
        // leave the complete marker unset so guestCourseReadiness can retry.
        try {
          backfillReadinessRecords(attemptStore, readiness, meta);
        } catch {
          // Keep the upgrade successful; readiness falls back safely later.
        }
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open browser storage."));
    request.onblocked = () => reject(new Error("Browser storage is blocked by another tab."));
  });
}

async function transact<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    let request: IDBRequest<T>;
    let value: T;
    try { request = operation(tx.objectStore(storeName)); }
    catch (error) { db.close(); reject(error); return; }
    request.onsuccess = () => { value = request.result; };
    request.onerror = () => reject(request.error ?? new Error("Browser storage request failed."));
    tx.oncomplete = () => { db.close(); resolve(value); };
    tx.onerror = () => { db.close(); reject(tx.error ?? new Error("Browser storage transaction failed.")); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error("Browser storage transaction was interrupted.")); };
  });
}

type GradedAttempt = {
  score: number | null;
  correctFor(index: number, question: Question): boolean;
  reviewFor(index: number, question: Question): QuestionReview;
};
type GradedAttemptMap = ReadonlyMap<GuestRecord, GradedAttempt>;

function gradeGuestAttempt(item: GuestRecord): GradedAttempt {
  const correctByIndex: (boolean | undefined)[] = new Array(item.questions.length);
  const reviewByIndex: (QuestionReview | undefined)[] = new Array(item.questions.length);
  let score: number | null = null;
  if (item.submittedAt !== null) {
    let totalCorrect = 0;
    for (let index = 0; index < item.questions.length; index++) {
      const question = item.questions[index]!;
      const ok = gradeAnswer(question, item.answers[question.id]);
      correctByIndex[index] = ok;
      if (ok) totalCorrect++;
    }
    score = totalCorrect;
  }
  const correctFor = (index: number, question: Question): boolean => {
    const cached = correctByIndex[index];
    if (cached !== undefined) return cached;
    const ok = gradeAnswer(question, item.answers[question.id]);
    correctByIndex[index] = ok;
    return ok;
  };
  const reviewFor = (index: number, question: Question): QuestionReview => {
    const cached = reviewByIndex[index];
    if (cached !== undefined) return cached;
    const result = reviewAnswer(question, item.answers[question.id], correctByIndex[index]);
    correctByIndex[index] = result.correct;
    reviewByIndex[index] = result;
    return result;
  };
  return { score, correctFor, reviewFor };
}

function summary(item: GuestRecord, needsRefresh = false, graded?: Pick<GradedAttempt, "score">): GuestAttemptSummary {
  const score = graded !== undefined
    ? graded.score
    : item.submittedAt === null ? null : item.questions.filter((q) => gradeAnswer(q, item.answers[q.id])).length;
  return { id: item.id, version: item.version, kind: item.kind ?? (item.version ? "premade" : "drill"),
    ...(item.guestAIId ? { guestAIId: item.guestAIId } : {}),
    title: item.title ?? (item.version ? versionTitle(item.version) : "Quick drill"), mode: item.mode, createdAt: item.createdAt,
    updatedAt: item.updatedAt, deadline: item.deadline, submittedAt: item.submittedAt, score,
    total: item.questions.length, answered: item.questions.filter((q) => answerComplete(q, item.answers[q.id])).length, ...(needsRefresh ? { needsRefresh: true } : {}) };
}

export function summarizeGuestAIAttempts(
  attempts: GuestAttemptSummary[],
  guestAIId: string,
  now = Date.now(),
): { openAttemptId?: string; latestSubmittedAttemptId?: string; hasAttempts: boolean } {
  const matching = attempts.filter((item) => item.guestAIId === guestAIId);
  let openAttempt: GuestAttemptSummary | undefined;
  let latestSubmitted: GuestAttemptSummary | undefined;
  for (const item of matching) {
    if (item.submittedAt !== null) {
      if (
        !latestSubmitted ||
        item.submittedAt > latestSubmitted.submittedAt! ||
        (item.submittedAt === latestSubmitted.submittedAt && item.updatedAt > latestSubmitted.updatedAt)
      ) {
        latestSubmitted = item;
      }
    } else if (item.deadline === null || item.deadline > now) {
      if (
        !openAttempt ||
        item.updatedAt > openAttempt.updatedAt ||
        (item.updatedAt === openAttempt.updatedAt && item.createdAt > openAttempt.createdAt)
      ) {
        openAttempt = item;
      }
    }
  }
  return {
    ...(openAttempt ? { openAttemptId: openAttempt.id } : {}),
    ...(latestSubmitted ? { latestSubmittedAttemptId: latestSubmitted.id } : {}),
    hasAttempts: matching.length > 0,
  };
}
export function latestExpiredGuestAttempt(attempts: GuestAttemptSummary[]): GuestAttemptSummary | undefined {
  let latestSubmitted: GuestAttemptSummary | undefined;
  for (const item of attempts) {
    if (item.submittedAt === null) continue;
    if (
      !latestSubmitted ||
      item.submittedAt > latestSubmitted.submittedAt! ||
      (item.submittedAt === latestSubmitted.submittedAt &&
        (item.updatedAt > latestSubmitted.updatedAt ||
          (item.updatedAt === latestSubmitted.updatedAt && item.id > latestSubmitted.id)))
    ) {
      latestSubmitted = item;
    }
  }
  if (
    latestSubmitted &&
    latestSubmitted.deadline !== null &&
    latestSubmitted.submittedAt !== null &&
    latestSubmitted.submittedAt >= latestSubmitted.deadline
  ) {
    return latestSubmitted;
  }
  return undefined;
}

export function latestStaleExpiredGuestAttempt(
  attempts: GuestAttemptSummary[],
  now = Date.now(),
): GuestAttemptSummary | undefined {
  if (now <= 0) return undefined;
  let latest: GuestAttemptSummary | undefined;
  for (const item of attempts) {
    if (!item.needsRefresh || item.submittedAt !== null || item.deadline === null || item.deadline > now) continue;
    if (
      !latest ||
      item.updatedAt > latest.updatedAt ||
      (item.updatedAt === latest.updatedAt && item.createdAt > latest.createdAt)
    ) {
      latest = item;
    }
  }
  return latest;
}
export type GuestReadinessProjection = {
  id: string;
  course: string;
  submittedAt: number | null;
  updatedAt: number;
  dueDrill: boolean;
  flags: string[];
  questions: { id: string; correct: boolean }[];
};
function isDueDrillRecord(item: GuestRecord): boolean {
  return (item.dueDrill === true || item.title === dueDrillTitle) && !item.version && item.kind !== "ai";
}
export function guestReadinessProjection(item: GuestRecord): GuestReadinessProjection {
  return {
    id: item.id,
    course: item.course,
    submittedAt: item.submittedAt,
    updatedAt: item.updatedAt,
    dueDrill: isDueDrillRecord(item),
    flags: [...item.flags],
    questions: item.questions.map((question) => ({
      id: question.id,
      correct: gradeAnswer(question, item.answers[question.id]),
    })),
  };
}
function syncReadiness(store: IDBObjectStore, item: GuestRecord) {
  if (item.submittedAt === null) return;
  store.put(guestReadinessProjection(item));
}
function preventStorageError(event: Event | undefined): void {
  try {
    event?.preventDefault?.();
    event?.stopPropagation?.();
  } catch {
    // Older/partial IndexedDB implementations may not expose callable guards.
  }
}
function backfillReadinessRecords(
  attemptStore: IDBObjectStore,
  readinessStore: IDBObjectStore,
  metaStore: IDBObjectStore | null,
  byCourse = new Map<string, GuestReadinessProjection[]>(),
): Map<string, GuestReadinessProjection[]> {
  let pendingWrites = 0;
  let scanDone = false;
  let failed = false;
  let fallbackStarted = false;
  const maybeComplete = () => {
    if (!scanDone || pendingWrites > 0 || failed || !metaStore) return;
    try {
      const request = metaStore.put({ key: readinessBackfillKey, complete: true } satisfies ReadinessMetaRecord);
      request.onerror = (event) => preventStorageError(event);
    } catch {
      // Marker is optional; a later startup retries backfill.
    }
  };
  const addRecord = (record: GuestRecord) => {
    if (!record || typeof record !== "object" || record.submittedAt === null || typeof record.submittedAt !== "number") return;
    let projection: GuestReadinessProjection;
    try {
      projection = guestReadinessProjection(record);
    } catch {
      return;
    }
    const courseRows = byCourse.get(projection.course);
    if (courseRows) courseRows.push(projection);
    else byCourse.set(projection.course, [projection]);
    try {
      pendingWrites += 1;
      const request = readinessStore.put(projection);
      request.onsuccess = () => {
        pendingWrites -= 1;
        maybeComplete();
      };
      request.onerror = (event) => {
        preventStorageError(event);
        failed = true;
        pendingWrites -= 1;
        maybeComplete();
      };
    } catch {
      failed = true;
    }
  };
  const finishScan = (records: GuestRecord[]) => {
    for (const record of records ?? []) addRecord(record);
    scanDone = true;
    maybeComplete();
  };
  const fallbackGetAll = () => {
    if (fallbackStarted) return;
    fallbackStarted = true;
    failed = false;
    byCourse.clear();
    try {
      const request = attemptStore.getAll();
      request.onsuccess = () => finishScan(request.result as GuestRecord[]);
      request.onerror = (event) => {
        preventStorageError(event);
        failed = true;
        finishScan([]);
      };
    } catch {
      failed = true;
      finishScan([]);
    }
  };
  try {
    if (typeof attemptStore.openCursor !== "function") {
      fallbackGetAll();
      return byCourse;
    }
    const request = attemptStore.openCursor();
    request.onerror = (event) => {
      preventStorageError(event);
      if (!scanDone) fallbackGetAll();
    };
    request.onsuccess = (event) => {
      try {
        const cursor = request.result;
        if (!cursor) {
          scanDone = true;
          maybeComplete();
          return;
        }
        addRecord(cursor.value as GuestRecord);
        cursor.continue();
      } catch {
        preventStorageError(event);
        if (!scanDone) fallbackGetAll();
      }
    };
  } catch {
    fallbackGetAll();
  }
  return byCourse;
}
function reviewFlagKey(course: string, questionId: string): string {
  return `${course}\u0000${questionId}`;
}
type GuestReviewFlagMap = Map<string, Map<string, GuestReviewFlagRecord>>;
function groupReviewFlags(rows: GuestReviewFlagRecord[] | undefined): GuestReviewFlagMap {
  const byCourse: GuestReviewFlagMap = new Map();
  for (const row of rows ?? []) {
    if (!row || typeof row.course !== "string" || typeof row.questionId !== "string" ||
        typeof row.flagged !== "boolean" || typeof row.flaggedAt !== "number") continue;
    let overrides = byCourse.get(row.course);
    if (!overrides) { overrides = new Map(); byCourse.set(row.course, overrides); }
    overrides.set(row.questionId, row);
  }
  return byCourse;
}
function flagsForCourse(flagsByCourse: GuestReviewFlagMap, course: string) {
  return flagsByCourse.get(course) ?? new Map<string, GuestReviewFlagRecord>();
}
function indexReviewFlags(rows: GuestReviewFlagRecord[] | undefined): Map<string, GuestReviewFlagRecord> {
  const overrides = new Map<string, GuestReviewFlagRecord>();
  for (const row of rows ?? []) {
    if (row && typeof row.questionId === "string" && typeof row.flagged === "boolean" && typeof row.flaggedAt === "number") {
      overrides.set(row.questionId, row);
    }
  }
  return overrides;
}
function overlayAttemptFlags<T extends GuestRecord>(item: T, overrides: ReadonlyMap<string, Pick<GuestReviewFlagRecord, "flagged">>): T {
  if (item.submittedAt === null || !overrides.size) return item;
  const flags = new Set(item.flags);
  let changed = false;
  for (const { id: qid } of item.questions) {
    const override = overrides.get(qid);
    if (!override) continue;
    if (override.flagged) {
      if (!flags.has(qid)) { flags.add(qid); changed = true; }
    } else if (flags.delete(qid)) {
      changed = true;
    }
  }
  return changed ? { ...item, flags: [...flags] } : item;
}
function resolvedFlags(
  rows: Pick<GuestReadinessProjection, "submittedAt" | "flags">[],
  overrides?: ReadonlyMap<string, Pick<GuestReviewFlagRecord, "flagged">>,
): Set<string> {
  const flags = new Set(rows.filter(({ submittedAt }) => submittedAt !== null).flatMap(({ flags: rowFlags }) => rowFlags));
  if (overrides) {
    for (const [qid, override] of overrides) {
      if (override.flagged) flags.add(qid);
      else flags.delete(qid);
    }
  }
  return flags;
}
async function readReviewFlags(course: string): Promise<Map<string, GuestReviewFlagRecord>> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    if (!db.objectStoreNames.contains(reviewFlagStoreName)) {
      db.close();
      resolve(new Map());
      return;
    }
    const tx = db.transaction(reviewFlagStoreName, "readonly");
    const request = tx.objectStore(reviewFlagStoreName).index("course").getAll(course);
    let rows: GuestReviewFlagRecord[] = [];
    request.onsuccess = () => { rows = (request.result as GuestReviewFlagRecord[] | undefined) ?? []; };
    request.onerror = () => reject(request.error ?? new Error("Could not read guest review flags."));
    tx.oncomplete = () => { db.close(); resolve(indexReviewFlags(rows)); };
    tx.onerror = () => { db.close(); reject(tx.error ?? new Error("Could not read guest review flags.")); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error("Guest review flag read was interrupted.")); };
  });
}
async function readAttemptsWithFlags(): Promise<{ attempts: GuestRecord[]; flagsByCourse: GuestReviewFlagMap }> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const hasFlags = db.objectStoreNames.contains(reviewFlagStoreName);
    const tx = db.transaction(hasFlags ? [storeName, reviewFlagStoreName] : [storeName], "readonly");
    const store = tx.objectStore(storeName);
    const flagStore = hasFlags ? tx.objectStore(reviewFlagStoreName) : null;
    let attempts: GuestRecord[] = [];
    let flagRows: GuestReviewFlagRecord[] = [];
    let failed: DOMException | null = null;
    const attemptRequest = store.getAll();
    attemptRequest.onsuccess = () => { attempts = (attemptRequest.result as GuestRecord[] | undefined) ?? []; };
    attemptRequest.onerror = () => { failed = attemptRequest.error; };
    if (flagStore) {
      const flagRequest = flagStore.getAll();
      flagRequest.onsuccess = () => { flagRows = (flagRequest.result as GuestReviewFlagRecord[] | undefined) ?? []; };
      flagRequest.onerror = () => { failed = flagRequest.error; };
    }
    tx.oncomplete = () => {
      db.close();
      if (failed) { reject(failed); return; }
      resolve({ attempts, flagsByCourse: groupReviewFlags(flagRows) });
    };
    tx.onerror = () => { db.close(); reject(tx.error ?? failed ?? new Error("Could not read guest attempts.")); };
    tx.onabort = () => { db.close(); reject(tx.error ?? failed ?? new Error("Guest attempt read was interrupted.")); };
  });
}

function pruneOrphanReviewFlags(
  flagStore: IDBObjectStore | null,
  attempts: GuestRecord[],
  removedIds: ReadonlySet<string>,
  flagRows: GuestReviewFlagRecord[],
) {
  if (!flagStore) return;
  const attached = new Set<string>();
  for (const item of attempts) {
    if (!item || removedIds.has(item.id) || item.submittedAt === null) continue;
    for (const question of item.questions ?? []) {
      if (question && typeof question.id === "string") attached.add(reviewFlagKey(item.course, question.id));
    }
  }
  for (const row of flagRows) {
    if (!row || typeof row.key !== "string" || typeof row.course !== "string" || typeof row.questionId !== "string") continue;
    if (!attached.has(reviewFlagKey(row.course, row.questionId))) flagStore.delete(row.key);
  }
}

async function mutateAttemptsWithFlags<T>(
  operation: (context: {
    attemptStore: IDBObjectStore;
    readinessStore: IDBObjectStore;
    flagStore: IDBObjectStore | null;
    attempts: GuestRecord[];
    flagRows: GuestReviewFlagRecord[];
    flagsByCourse: GuestReviewFlagMap;
  }) => T,
): Promise<T> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const hasFlags = db.objectStoreNames.contains(reviewFlagStoreName);
    const names = hasFlags ? [storeName, readinessStoreName, reviewFlagStoreName] : [storeName, readinessStoreName];
    const tx = db.transaction(names, "readwrite");
    const attemptStore = tx.objectStore(storeName);
    const readinessStore = tx.objectStore(readinessStoreName);
    const flagStore = hasFlags ? tx.objectStore(reviewFlagStoreName) : null;
    let attempts: GuestRecord[] | undefined;
    let flagRows: GuestReviewFlagRecord[] | undefined;
    let result: T;
    let ran = false;
    let failed: Error | DOMException | null = null;
    const run = () => {
      if (ran || !attempts || !flagRows) return;
      ran = true;
      try {
        result = operation({ attemptStore, readinessStore, flagStore, attempts, flagRows, flagsByCourse: groupReviewFlags(flagRows) });
      } catch (error) {
        failed = error instanceof Error ? error : new Error(String(error));
      }
    };
    const attemptRequest = attemptStore.getAll();
    attemptRequest.onsuccess = () => { attempts = (attemptRequest.result as GuestRecord[] | undefined) ?? []; run(); };
    attemptRequest.onerror = () => { failed = attemptRequest.error; };
    if (flagStore) {
      const flagRequest = flagStore.getAll();
      flagRequest.onsuccess = () => { flagRows = (flagRequest.result as GuestReviewFlagRecord[] | undefined) ?? []; run(); };
      flagRequest.onerror = () => { failed = flagRequest.error; };
    } else {
      flagRows = [];
    }
    tx.oncomplete = () => {
      db.close();
      if (failed) { reject(failed); return; }
      if (!ran) { reject(new Error("Could not read guest attempts.")); return; }
      resolve(result);
    };
    tx.onerror = () => { db.close(); reject(tx.error ?? failed ?? new Error("Could not update guest attempts.")); };
    tx.onabort = () => { db.close(); reject(tx.error ?? failed ?? new Error("Guest attempt update was interrupted.")); };
  });
}

async function readReadinessSnapshot(database: IDBDatabase, ids: string[]) {
  const hasMeta = database.objectStoreNames.contains(readinessMetaStoreName);
  const hasFlags = database.objectStoreNames.contains(reviewFlagStoreName);
  const storeNames = [
    readinessStoreName,
    ...(hasMeta ? [readinessMetaStoreName] : []),
    ...(hasFlags ? [reviewFlagStoreName] : []),
  ];
  return new Promise<{
    complete: boolean;
    byCourse: Map<string, GuestReadinessProjection[]>;
    flagsByCourse: Map<string, Map<string, GuestReviewFlagRecord>>;
  }>((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = database.transaction(storeNames, "readonly");
    } catch (error) {
      reject(error);
      return;
    }
    const store = tx.objectStore(readinessStoreName);
    const flagStore = hasFlags ? tx.objectStore(reviewFlagStoreName) : null;
    const results = new Map<string, GuestReadinessProjection[]>();
    const flagResults = new Map<string, Map<string, GuestReviewFlagRecord>>();
    let complete = !hasMeta;
    let failed: DOMException | null = null;
    if (hasMeta) {
      const metaRequest = tx.objectStore(readinessMetaStoreName).get(readinessBackfillKey);
      metaRequest.onsuccess = () => {
        complete = (metaRequest.result as ReadinessMetaRecord | undefined)?.complete === true;
      };
      metaRequest.onerror = () => {
        failed = metaRequest.error;
      };
    }
    for (const course of ids) {
      const request = store.index("course").getAll(course);
      request.onsuccess = () => {
        const rows = (request.result ?? []) as GuestReadinessProjection[];
        results.set(course, rows.filter((row) => row && typeof row.id === "string" && row.course === course));
      };
      request.onerror = () => {
        failed = request.error;
      };
      if (flagStore) {
        const flagRequest = flagStore.index("course").getAll(course);
        flagRequest.onsuccess = () => {
          flagResults.set(course, indexReviewFlags(flagRequest.result as GuestReviewFlagRecord[] | undefined));
        };
        flagRequest.onerror = () => {
          failed = flagRequest.error;
        };
      }
    }
    tx.oncomplete = () => {
      if (failed) {
        reject(failed);
        return;
      }
      const byCourse = new Map<string, GuestReadinessProjection[]>();
      const flagsByCourse = new Map<string, Map<string, GuestReviewFlagRecord>>();
      for (const id of ids) {
        byCourse.set(id, results.get(id) ?? []);
        flagsByCourse.set(id, flagResults.get(id) ?? new Map());
      }
      resolve({ complete, byCourse, flagsByCourse });
    };
    tx.onerror = () => reject(tx.error ?? failed ?? new Error("Could not read guest readiness."));
    tx.onabort = () => reject(tx.error ?? failed ?? new Error("Guest readiness was interrupted."));
  });
}
async function rebuildReadiness(database: IDBDatabase): Promise<Map<string, GuestReadinessProjection[]>> {
  const hasMeta = database.objectStoreNames.contains(readinessMetaStoreName);
  const storeNames = hasMeta
    ? [storeName, readinessStoreName, readinessMetaStoreName]
    : [storeName, readinessStoreName];
  return new Promise((resolve) => {
    let tx: IDBTransaction;
    try {
      tx = database.transaction(storeNames, "readwrite");
    } catch {
      resolve(new Map());
      return;
    }
    const byCourse = new Map<string, GuestReadinessProjection[]>();
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(byCourse);
    };
    tx.oncomplete = finish;
    tx.onerror = finish;
    tx.onabort = finish;
    try {
      const attemptStore = tx.objectStore(storeName);
      const readinessStore = tx.objectStore(readinessStoreName);
      const metaStore = hasMeta ? tx.objectStore(readinessMetaStoreName) : null;
      backfillReadinessRecords(attemptStore, readinessStore, metaStore, byCourse);
    } catch {
      finish();
    }
  });
}
function toAttempt(item: GuestRecord, objectives: Objective[], gradingDeferred = false): Attempt {
  const shown = item.submittedAt !== null ? null : new Set(item.checked);
  const feedbackEntries: [string, QuestionReview][] = [];
  let submittedScore = 0;
  for (const q of item.questions) {
    if (shown && !shown.has(q.id)) continue;
    const result = reviewAnswer(q, item.answers[q.id]);
    feedbackEntries.push([q.id, result]);
    if (item.submittedAt !== null && result.correct) submittedScore++;
  }
  const feedback = Object.fromEntries(feedbackEntries);
  const results = Object.values(feedback);
  const scores = item.submittedAt === null ? [] : objectiveScores(objectives, results);
  return { ...summary(item, false, item.submittedAt !== null ? { score: submittedScore } : undefined), ...(gradingDeferred ? { gradingDeferred: true } : {}), serverTime: Date.now(), revision: 0, questions: item.questions.map(publicQuestion), answers: item.answers,
    flags: item.flags, cursor: item.cursor, feedback, objectives: scores };
}

function preset(item: GuestRecord) { return item.kind === "premade" || item.kind === undefined && typeof item.version === "string"; }
function archivePreset(item: GuestRecord): GuestRecord {
  const version = item.version ? " " + item.version : "";
  return {
    ...item,
    kind: "drill",
    drillType: "catalog",
    version: null,
    title: item.title || "Practice exam" + version,
  };
}
function reconcilableDrill(item: GuestRecord): boolean {
  return !preset(item) && item.kind !== "ai" && item.version === null && item.drillType !== "calculation" && !isMixedCourse(item.course);
}
export function reconcileGuestDrill(item: GuestRecord, pool: Question[]): GuestRecord {
  if (!reconcilableDrill(item)) return item;
  const byId = new Map(pool.map((question) => [question.id, question]));
  let changed = false;
  const questions = item.questions.map((question) => {
    if (question.calculationSource) return question;
    const current = byId.get(question.id);
    if (!current) return question;
    changed = true;
    return { ...current, number: question.number };
  });
  return changed ? { ...item, questions } : item;
}
export function reconcileGuestPreset(item: GuestRecord, banks?: Record<string, Question[]>): GuestRecord | undefined {
  if (!preset(item) || !item.version || !banks) return item;
  const current = banks[item.version];
  if (!current) return;
  const byId = new Map(current.map((question) => [question.id, question]));
  if (item.questions.length !== current.length || item.questions.some(({ id }) => !byId.has(id)))
    return archivePreset(item);
  return { ...item, kind: "premade", questions: item.questions.map(({ id }) => byId.get(id)!) };
}
// Read newest first so opening the launcher never loads or regrades the full exam history.
export async function latestGuestResult(courses: string[]) {
  const database = await openDb();
  try {
    return await new Promise<{ id: string; course: string; title: string } | null>((resolve, reject) => {
      const tx = database.transaction(storeName, "readonly");
      const request = tx.objectStore(storeName).index("updatedAt").openCursor(null, "prev");
      let latest: GuestRecord | undefined;
      tx.onabort = () => reject(tx.error);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor || (latest?.submittedAt && Number(cursor.key) < latest.submittedAt)) {
          return resolve(latest ? { id: latest.id, course: latest.course, title: summary(latest).title } : null);
        }
        const item = cursor.value as GuestRecord;
        if (courses.includes(item.course) && (item.submittedAt ?? 0) > (latest?.submittedAt ?? 0)) latest = item;
        cursor.continue();
      };
    });
  } finally { database.close(); }
}

export async function latestGuestPractice(courses: string[]) {
  const db = await openDb();
  try {
    return await new Promise<{ course: string; attempt: GuestAttemptSummary; serverTime: number } | null>((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const request = tx.objectStore(storeName).index("updatedAt").openCursor(null, "prev");
      tx.onabort = () => reject(tx.error);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return resolve(null);
        const item = cursor.value as GuestRecord;
        const now = Date.now();
        if (item.submittedAt !== null || (item.deadline !== null && item.deadline <= now) || !courses.includes(item.course)) {
          cursor.continue();
          return;
        }
        resolve({ course: item.course, attempt: summary(item), serverTime: now });
      };
    });
  } finally {
    db.close();
  }
}

export async function guestCourseReadiness(courses: string[]): Promise<Record<string, CourseReadiness>> {
  const ids = [...new Set(courses)];
  if (!ids.length) return {};
  const database = await openDb();
  try {
    const snapshot = await readReadinessSnapshot(database, ids);
    let byCourse = snapshot.byCourse;
    if (!snapshot.complete) {
      const rebuilt = await rebuildReadiness(database);
      const merged = new Map<string, GuestReadinessProjection[]>();
      for (const id of ids) {
        const rows = rebuilt.get(id);
        merged.set(id, rows && rows.length ? rows : snapshot.byCourse.get(id) ?? []);
      }
      byCourse = merged;
    }
    const now = Date.now();
    const readiness: Record<string, CourseReadiness> = {};
    for (const course of ids) {
      const entry = computeGuestCourseReadiness(byCourse.get(course) ?? [], now, snapshot.flagsByCourse.get(course));
      if (entry) readiness[course] = entry;
    }
    return readiness;
  } finally {
    database.close();
  }
}

export type GuestBanks = {
  revisions: Record<string, string> | null;
  load: (version: string) => Promise<GuestBank>;
  loadDrills?: () => Promise<GuestDrillBank>;
};

// A fetch can overlap another tab's save or an account import. Apply only the
// refreshed questions to the latest record and never recreate a deleted row.
async function persistBank(item: GuestRecord, revision: string, questions?: Question[]) {
  const db = await openDb();
  return new Promise<GuestRecord | undefined>((resolve, reject) => {
    const tx = db.transaction([storeName, readinessStoreName], "readwrite");
    const store = tx.objectStore(storeName);
    const readinessStore = tx.objectStore(readinessStoreName);
    const request = store.get(item.id);
    let result: GuestRecord | undefined;
    request.onsuccess = () => {
      const latest = request.result as GuestRecord | undefined;
      if (!latest || latest.course !== item.course || latest.version !== item.version) return;
      if (latest.bankRevision === revision) { result = latest; return; }
      if (latest.bankRevision !== item.bankRevision) return;
      if (latest.version) {
        const next = questions ? reconcileGuestPreset(latest, { [latest.version]: questions }) : latest;
        if (next) {
          result = { ...next, bankRevision: next.version ? revision : undefined };
          store.put(result);
          syncReadiness(readinessStore, result);
        }
        return;
      }
      if (!reconcilableDrill(latest)) return;
      const next = questions ? reconcileGuestDrill(latest, questions) : latest;
      result = { ...next, bankRevision: revision };
      store.put(result);
      syncReadiness(readinessStore, result);
    };
    tx.oncomplete = () => { db.close(); resolve(result); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error("Could not refresh the saved questions.")); };
  });
}

async function currentRecord(item: GuestRecord, banks: GuestBanks) {
  if (preset(item) && item.version) {
    const revision = banks.revisions?.[item.version];
    if (!revision) return;
    if (item.bankRevision === revision) return item;
    // Existing v124 attempts have a full snapshot but no fingerprint.
    if (!item.bankRevision && await guestBankDigest(item.questions) === revision)
      return persistBank(item, revision);
    const bank = await banks.load(item.version).catch(() => undefined);
    if (!bank) return;
    return persistBank(item, bank.revision, bank.questions);
  }
  if (!reconcilableDrill(item)) return item;
  const revision = banks.revisions?.[guestDrillRevisionKey];
  if (!revision) return item;
  if (item.bankRevision === revision) return item;
  if (!banks.loadDrills) return item;
  const bank = await banks.loadDrills().catch(() => undefined);
  if (!bank) return;
  return persistBank(item, bank.revision, bank.questions);
}

async function readGuestUnsureIds(course: string): Promise<Set<string>> {
  try {
    const entries = await listGuestStudyEntries();
    const ids = new Set<string>();
    for (const entry of entries) {
      if (
        entry.course === course &&
        !entry.item.deleted &&
        entry.item.id.startsWith("confidence:") &&
        entry.item.confidence === 1
      ) {
        ids.add(entry.item.id.slice(11));
      }
    }
    return ids;
  } catch {
    return new Set();
  }
}

async function finalizeExpiredGuestAttempts(
  course: string,
  ids: string[],
  now: number,
): Promise<{
  records: Map<string, GuestRecord | null>;
  flagOverrides?: Map<string, GuestReviewFlagRecord>;
}> {
  const uniqueIds = [...new Set(ids)];
  if (!uniqueIds.length) return { records: new Map() };
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const hasFlags = db.objectStoreNames.contains(reviewFlagStoreName);
    const names = hasFlags ? [storeName, readinessStoreName, reviewFlagStoreName] : [storeName, readinessStoreName];
    const tx = db.transaction(names, "readwrite");
    const attemptStore = tx.objectStore(storeName);
    const readinessStore = tx.objectStore(readinessStoreName);
    const flagStore = hasFlags ? tx.objectStore(reviewFlagStoreName) : null;
    const latestById = new Map<string, GuestRecord | undefined>();
    let flagRows: GuestReviewFlagRecord[] = [];
    let pendingReads = uniqueIds.length + (flagStore ? 1 : 0);
    let ran = false;
    let failed: Error | DOMException | null = null;
    const records = new Map<string, GuestRecord | null>();
    let overrides: Map<string, GuestReviewFlagRecord> | undefined;

    const finishReads = () => {
      pendingReads -= 1;
      if (pendingReads > 0 || ran || failed) return;
      ran = true;
      try {
        overrides = flagStore ? indexReviewFlags(flagRows) : undefined;
        for (const id of uniqueIds) {
          const latest = latestById.get(id);
          if (!latest || latest.course !== course) {
            records.set(id, null);
            continue;
          }
          if (latest.submittedAt !== null || latest.deadline === null || latest.deadline + writtenSyncGraceMs > now) {
            records.set(id, latest);
            continue;
          }
          const next: GuestRecord = { ...latest, submittedAt: now, updatedAt: now };
          attemptStore.put(next);
          syncReadiness(readinessStore, next);
          if (flagStore && overrides && next.flags.length) {
            const questionIds = new Set(next.questions.map(({ id: qid }) => qid));
            for (const qid of next.flags) {
              if (!questionIds.has(qid)) continue;
              const override = overrides.get(qid);
              if (override && !override.flagged) {
                flagStore.delete(override.key);
                overrides.delete(qid);
              }
            }
          }
          records.set(id, next);
        }
      } catch (error) {
        failed = error instanceof Error ? error : new Error(String(error));
      }
    };

    for (const id of uniqueIds) {
      const request = attemptStore.get(id);
      request.onsuccess = () => {
        latestById.set(id, request.result as GuestRecord | undefined);
        finishReads();
      };
      request.onerror = () => {
        failed = request.error;
        finishReads();
      };
    }

    if (flagStore) {
      const flagRequest = flagStore.index("course").getAll(course);
      flagRequest.onsuccess = () => {
        flagRows = (flagRequest.result as GuestReviewFlagRecord[] | undefined) ?? [];
        finishReads();
      };
      flagRequest.onerror = () => {
        failed = flagRequest.error;
        finishReads();
      };
    }

    tx.oncomplete = () => {
      db.close();
      if (failed) { reject(failed); return; }
      resolve({ records, ...(overrides ? { flagOverrides: overrides } : {}) });
    };
    tx.onerror = () => { db.close(); reject(tx.error ?? failed ?? new Error("Could not finalize expired guest attempts.")); };
    tx.onabort = () => { db.close(); reject(tx.error ?? failed ?? new Error("Guest attempt finalization was interrupted.")); };
  });
}

export async function guestDashboard(course: string, objectives: Objective[], banks: GuestBanks) {
  const [rows, initialFlagOverrides, unsureIds] = await Promise.all([
    transact("readonly", (store) => store.index("course").getAll(course)) as Promise<GuestRecord[]>,
    readReviewFlags(course),
    readGuestUnsureIds(course),
  ]);
  const attempts: GuestAttemptSummary[] = [];
  const reconciled: GuestRecord[] = [];
  const graded = new Map<GuestRecord, GradedAttempt>();
  let staleCount = 0;
  const current = await Promise.all(rows.map(row => currentRecord(row, banks)));
  const now = Date.now();
  const expiredIds: string[] = [];
  for (const item of current) {
    if (item && item.submittedAt === null && item.deadline !== null && item.deadline + writtenSyncGraceMs <= now) {
      expiredIds.push(item.id);
    }
  }
  const finalized = expiredIds.length
    ? await finalizeExpiredGuestAttempts(course, expiredIds, now)
    : undefined;
  const flagOverrides = finalized?.flagOverrides ?? initialFlagOverrides;
  for (const [index, row] of rows.entries()) {
    let item = current[index];
    if (item) {
      if (finalized?.records.has(item.id)) {
        const latest = finalized.records.get(item.id);
        if (!latest) continue;
        item = latest;
      }
      const gradedAttempt = gradeGuestAttempt(item);
      graded.set(item, gradedAttempt);
      reconciled.push(item);
      attempts.push(summary(item, false, gradedAttempt));
    } else {
      attempts.push(summary(row, true));
      if (row.submittedAt !== null || (row.deadline !== null && row.deadline + writtenSyncGraceMs <= now)) staleCount++;
    }
  }
  const submitted = reconciled.filter(({ submittedAt }) => submittedAt !== null);
  const activeFlags = resolvedFlags(submitted, flagOverrides);
  const drillProgress = new Map<string, DrillQuestionProgress>();
  const chronologicalSubmitted = [...submitted].sort(
    (a, b) => (a.submittedAt ?? 0) - (b.submittedAt ?? 0) || a.id.localeCompare(b.id),
  );
  for (const attempt of chronologicalSubmitted) {
    const gradedAttempt = graded.get(attempt);
    for (let index = 0; index < attempt.questions.length; index++) {
      const question = attempt.questions[index];
      const answered = attempt.answers[question.id] !== undefined;
      const correct = gradedAttempt
        ? gradedAttempt.correctFor(index, question)
        : gradeAnswer(question, attempt.answers[question.id]);
      const prior = drillProgress.get(question.id);
      drillProgress.set(question.id, {
        answered: Boolean(prior?.answered || answered),
        missed: !correct,
        flagged: activeFlags.has(question.id),
      });
    }
  }
  for (const qid of activeFlags) {
    const prior = drillProgress.get(qid);
    if (prior) {
      prior.flagged = true;
    } else {
      drillProgress.set(qid, { answered: false, missed: false, flagged: true });
    }
  }
  return {
    attempts: attempts.sort((a, b) => b.updatedAt - a.updatedAt),
    review: computeGuestReviewItemsWithCache(
      reconciled,
      activeFlags,
      Date.now(),
      flagOverrides,
      graded,
      unsureIds,
    ),
    drillProgress,
    coverage: computeObjectiveCoverage(objectives, submitted, {
      correctFor: (attempt, index, question) => {
        const gradedAttempt = graded.get(attempt);
        return gradedAttempt
          ? gradedAttempt.correctFor(index, question)
          : gradeAnswer(question, attempt.answers[question.id]);
      },
    }),
    staleCount,
    contexts: tutorContexts(reconciled, objectives, undefined, graded),
  };
}

async function readMixedReviewFlags(item: GuestRecord): Promise<Map<string, GuestReviewFlagRecord>> {
  const courses = [...new Set(item.questions.map((q) => q.sourceCourse).filter((c): c is string => Boolean(c && !isMixedCourse(c))))];
  const byCourse = new Map<string, Map<string, GuestReviewFlagRecord>>();
  await Promise.all(courses.map(async (c) => {
    byCourse.set(c, await readReviewFlags(c));
  }));
  const mapped = new Map<string, GuestReviewFlagRecord>();
  for (const question of item.questions) {
    if (!question.sourceCourse) continue;
    const override = byCourse.get(question.sourceCourse)?.get(reviewQuestionIdFor(question));
    if (override) mapped.set(question.id, { ...override, questionId: question.id });
  }
  return mapped;
}

export async function guestCourseDrillProgress(
  courseIds: readonly string[],
): Promise<Record<string, Map<string, DrillQuestionProgress>>> {
  const uniqueCourses = [...new Set(courseIds.filter((c) => Boolean(c) && !isMixedCourse(c)))];
  const result: Record<string, Map<string, DrillQuestionProgress>> = Object.fromEntries(
    uniqueCourses.map((c) => [c, new Map<string, DrillQuestionProgress>()]),
  );
  if (!uniqueCourses.length) return result;
  const courseSet = new Set(uniqueCourses);
  const db = await openDb();
  try {
    const { attemptsByCourse, mixedAttempts, flagsByCourse } = await new Promise<{
      attemptsByCourse: Map<string, GuestRecord[]>;
      mixedAttempts: GuestRecord[];
      flagsByCourse: Map<string, Map<string, GuestReviewFlagRecord>>;
    }>((resolve, reject) => {
      const tx = db.transaction([storeName, reviewFlagStoreName], "readonly");
      const attemptsStore = tx.objectStore(storeName).index("course");
      const flagsStore = tx.objectStore(reviewFlagStoreName).index("course");
      const attemptsMap = new Map<string, GuestRecord[]>();
      const flagsMap = new Map<string, Map<string, GuestReviewFlagRecord>>();
      let mixed: GuestRecord[] = [];
      for (const c of uniqueCourses) {
        const aReq = attemptsStore.getAll(c);
        aReq.onsuccess = () => { attemptsMap.set(c, (aReq.result as GuestRecord[] | undefined) ?? []); };
        const fReq = flagsStore.getAll(c);
        fReq.onsuccess = () => { flagsMap.set(c, indexReviewFlags(fReq.result as GuestReviewFlagRecord[] | undefined)); };
      }
      const mReq = attemptsStore.getAll(MIXED_COURSE_ID);
      mReq.onsuccess = () => { mixed = (mReq.result as GuestRecord[] | undefined) ?? []; };
      tx.oncomplete = () => resolve({ attemptsByCourse: attemptsMap, mixedAttempts: mixed, flagsByCourse: flagsMap });
      tx.onerror = () => reject(tx.error ?? new Error("Could not read guest progress."));
      tx.onabort = () => reject(tx.error ?? new Error("Guest progress read was interrupted."));
    });

    const submittedMixed = mixedAttempts.filter((a) => a.submittedAt !== null);
    for (const c of uniqueCourses) {
      const singleSubmitted = (attemptsByCourse.get(c) ?? []).filter((a) => a.submittedAt !== null);
      const relevantMixed = submittedMixed.filter((a) => a.questions.some((q) => q.sourceCourse === c));
      const allSubmitted = [...singleSubmitted, ...relevantMixed].sort(
        (a, b) => (a.submittedAt ?? 0) - (b.submittedAt ?? 0) || a.id.localeCompare(b.id),
      );
      const overrides = flagsByCourse.get(c) ?? new Map<string, GuestReviewFlagRecord>();
      const progress = result[c]!;
      const flaggedSet = new Set<string>();
      for (const attempt of allSubmitted) {
        const isMixed = isMixedCourse(attempt.course);
        const flagLookup = new Set(attempt.flags);
        for (const question of attempt.questions) {
          if (isMixed && question.sourceCourse !== c) continue;
          if (!isMixed && !courseSet.has(attempt.course)) continue;
          const qid = isMixed ? reviewQuestionIdFor(question) : question.id;
          const answered = attempt.answers[question.id] !== undefined;
          const correct = gradeAnswer(question, attempt.answers[question.id]);
          const attemptFlagged = flagLookup.has(question.id);
          if (attemptFlagged) flaggedSet.add(qid);
          const prior = progress.get(qid);
          progress.set(qid, {
            answered: Boolean(prior?.answered || answered),
            missed: !correct,
            flagged: flaggedSet.has(qid),
          });
        }
      }
      for (const [qid, override] of overrides) {
        const prior = progress.get(qid);
        if (override.flagged) {
          if (prior) prior.flagged = true;
          else progress.set(qid, { answered: false, missed: false, flagged: true });
        } else if (prior) {
          prior.flagged = false;
        }
      }
    }
    return result;
  } finally {
    db.close();
  }
}

export async function getGuestAttempt(course: string, id: string, objectives: Objective[], banks: GuestBanks): Promise<Attempt | undefined> {
  const saved = await transact("readonly", (store) => store.get(id)) as GuestRecord | undefined;
  if (!saved || saved.course !== course) return;
  const current = await currentRecord(saved, banks);
  const item = current ?? saved;
  if (current && item.submittedAt === null && item.deadline !== null && item.deadline + writtenSyncGraceMs <= Date.now())
    return updateGuestAttempt(course, id, { submit: true }, objectives);
  const overrides = item.submittedAt !== null
    ? (isMixedCourse(course) ? await readMixedReviewFlags(item) : await readReviewFlags(course))
    : undefined;
  return toAttempt(overrides ? overlayAttemptFlags(item, overrides) : item, objectives, !current);
}

export async function verifyGuestAttempt(course: string, id: string, objectives: Objective[], banks: GuestBanks): Promise<Attempt | undefined> {
  const saved = await transact("readonly", (store) => store.get(id)) as GuestRecord | undefined;
  if (!saved || saved.course !== course) return;
  const overrides = saved.submittedAt !== null ? await readReviewFlags(course) : undefined;
  const overlay = (item: GuestRecord) => (overrides ? overlayAttemptFlags(item, overrides) : item);
  if (preset(saved) && saved.version) {
    const bank = await banks.load(saved.version);
    if (saved.bankRevision === bank.revision) return toAttempt(overlay(saved), objectives, false);
    const updated = await persistBank(saved, bank.revision, bank.questions);
    return toAttempt(overlay(updated ?? saved), objectives, !updated);
  }
  if (!reconcilableDrill(saved) || !banks.loadDrills) return toAttempt(overlay(saved), objectives, false);
  const bank = await banks.loadDrills();
  if (saved.bankRevision === bank.revision) return toAttempt(overlay(saved), objectives, false);
  const updated = await persistBank(saved, bank.revision, bank.questions);
  return toAttempt(overlay(updated ?? saved), objectives, !updated);
}

export async function guestQuestionReportSource(course: string, attemptId: string, questionId: string) {
  let current = await transact("readonly", (store) => store.get(attemptId)) as GuestRecord | undefined;
  if (!current || current.course !== course) return;
  let questionIndex = current.questions.findIndex(({ id }) => id === questionId);
  if (questionIndex === -1) return;

  const visited = new Set<string>();
  const maxHops = 20;
  let hops = 0;
  while (true) {
    visited.add(current.id);
    const nextId = current.reviewSources?.[questionIndex];
    if (nextId && !visited.has(nextId) && hops < maxHops) {
      const next = await transact("readonly", (store) => store.get(nextId)) as GuestRecord | undefined;
      const nextIndex = next?.course === course ? next.questions.findIndex(({ id }) => id === questionId) : -1;
      if (next && next.course === course && nextIndex !== -1) {
        current = next;
        questionIndex = nextIndex;
        hops++;
        continue;
      }
    }
    break;
  }

  if (current.kind === "ai") {
    if (!current.guestAIId) return;
    const generated = await getGuestAI(current.guestAIId);
    if (!generated?.artifact) return;
    return { kind: "ai" as const, artifact: generated.artifact, artifactId: current.guestAIId, qid: questionId };
  }
  if (current.version) return { kind: "premade" as const, version: current.version, qid: questionId };
  const question = current.questions[questionIndex];
  if (question?.calculationSource) {
    return {
      kind: "calculation" as const,
      calculation: {
        id: question.id,
        templateId: question.calculationSource.templateId,
        inputs: { ...question.calculationSource.inputs },
        objectiveIds: [...question.objectiveIds],
      } satisfies CalculationImportItem,
    };
  }
  return { kind: "drill" as const, qid: questionId };
}
export async function startGuestAttempt(course: string, version: string, questions: Question[], mode: "exam" | "study", minutes?: number, bankRevision?: string): Promise<AttemptSummary> {
  const item = newGuestRecord(course, version, "premade", versionTitle(version), questions, mode, minutes);
  item.bankRevision = bankRevision;
  await transact("readwrite", (store) => store.add(item));
  return summary(item);
}
export async function startGuestDrill(
  course: string,
  title: string,
  questions: Question[],
  drillType: "catalog" | "calculation" = "catalog",
  options?: { mode?: "exam" | "study"; minutes?: number; bankRevision?: string },
): Promise<AttemptSummary> {
  const mode = options?.mode ?? "study";
  const minutes = options?.minutes;
  const item = newGuestRecord(course, null, "drill", title, questions, mode, minutes, undefined, drillType);
  if (drillType !== "calculation" && options?.bankRevision) item.bankRevision = options.bankRevision;
  await transact("readwrite", (store) => store.add(item));
  return summary(item);
}
export async function startGuestMixedPractice(
  title: string,
  questions: Question[],
  options?: { mode?: "exam" | "study"; minutes?: number },
): Promise<AttemptSummary> {
  const mode = options?.mode ?? "study";
  const minutes = mode === "exam" ? options?.minutes : undefined;
  const item = newGuestRecord(MIXED_COURSE_ID, null, "drill", title, questions, mode, minutes, undefined, "catalog");
  await transact("readwrite", (store) => store.add(item));
  return summary(item);
}
// Rebuild a study set from the original submissions, including AI and written questions.
export async function startGuestReview(course: string, sources: { attemptId: string; qid?: string }[],
  banks: GuestBanks, options: { dueDrill?: boolean } = {}) {
  const records = new Map<string, GuestRecord>();
  const questions: Question[] = [];
  const reviewSources: string[] = [];
  for (const { attemptId, qid } of sources) {
    let source = records.get(attemptId);
    if (!source) {
      const saved = await transact("readonly", store => store.get(attemptId)) as GuestRecord | undefined;
      source = saved?.course === course ? await currentRecord(saved, banks) : undefined;
      if (!source || source.course !== course || !source.submittedAt) throw new Error("Open a completed session to retry questions.");
      records.set(attemptId, source);
    }
    const selected = source.questions.filter(question => qid ? question.id === qid : !gradeAnswer(question, source.answers[question.id]));
    if (qid && !selected.length) throw new Error("This question is no longer available.");
    for (const question of selected) {
      questions.push({ ...question, number: questions.length + 1 });
      reviewSources.push(source.id);
    }
  }
  if (!questions.length) throw new Error("There are no missed questions to retry.");
  const item = newGuestRecord(course, null, "drill",
    options.dueDrill ? dueDrillTitle : sources[0].qid ? "Review drill" : "Retry missed questions", questions, "study");
  if (options.dueDrill) item.dueDrill = true;
  item.reviewSources = reviewSources;
  const drillRevision = banks.revisions?.[guestDrillRevisionKey];
  if (drillRevision && banks.loadDrills) item.bankRevision = drillRevision;
  await transact("readwrite", store => store.add(item));
  return summary(item);
}

export async function startGuestAIExam(course: string, title: string, questions: Question[], mode: "exam" | "study", minutes?: number, guestAIId?: string): Promise<GuestAttemptSummary> {
  if (!guestAIId) return startGuestSession(course, null, "ai", title, questions, mode, minutes);
  const item = newGuestRecord(course, null, "ai", title, questions, mode, minutes, guestAIId);
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([aiStoreName, storeName], "readwrite");
    let validationError: Error | undefined;
    const request = tx.objectStore(aiStoreName).get(guestAIId);
    request.onsuccess = () => {
      const ai = request.result as GuestAIRecord | undefined;
      if (!ai?.artifact) { validationError = new Error("This generated exam is no longer available to import. Rebuild it before starting another attempt."); return; }
      tx.objectStore(storeName).add(item);
    };
    request.onerror = () => { validationError = new Error("Could not verify the generated exam artifact."); };
    tx.oncomplete = () => { db.close(); if (validationError) reject(validationError); else resolve(summary(item)); };
    tx.onerror = () => { db.close(); reject(validationError ?? tx.error ?? new Error("Generated guest exam could not be saved.")); };
    tx.onabort = () => { db.close(); reject(validationError ?? tx.error ?? new Error("Generated guest exam could not be saved.")); };
  });
}
async function startGuestSession(course: string, version: string | null, kind: "premade" | "drill" | "ai", title: string, questions: Question[], mode: "exam" | "study", minutes?: number, guestAIId?: string, drillType?: "catalog" | "calculation"): Promise<AttemptSummary> {
  const item = newGuestRecord(course, version, kind, title, questions, mode, minutes, guestAIId, drillType);
  await transact("readwrite", (store) => store.add(item));
  return summary(item);
}
function newGuestRecord(course: string, version: string | null, kind: "premade" | "drill" | "ai", title: string, questions: Question[], mode: "exam" | "study", minutes?: number, guestAIId?: string, drillType?: "catalog" | "calculation"): GuestRecord {
  const now = Date.now();
  const compactQuestions = questions.map((q) => ({ ...q, figures: q.figures?.map((figure) => ({ ...figure, image: "" })) }));
  return { id: crypto.randomUUID(), course, version, kind, ...(drillType ? { drillType } : {}), title, ...(guestAIId ? { guestAIId } : {}), mode, createdAt: now, updatedAt: now,
    deadline: minutes ? now + minutes * 60_000 : null, submittedAt: null, answers: {}, flags: [], checked: [], cursor: 0, questions: compactQuestions };
}
export async function updateGuestAttempt(course: string, id: string, changes: { qid?: string; answer?: Answer; flagged?: boolean; cursor?: number; check?: boolean; submit?: boolean; finalSync?: boolean }, objectives: Objective[], correctionsUnavailable = false): Promise<Attempt | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([storeName, readinessStoreName, reviewFlagStoreName], "readwrite");
    const store = tx.objectStore(storeName);
    const readinessStore = tx.objectStore(readinessStoreName);
    const reviewFlagStore = tx.objectStore(reviewFlagStoreName);
    let result: Attempt | undefined;
    const request = store.get(id);
    request.onsuccess = () => {
      const item = request.result as GuestRecord | undefined;
      if (!item || item.course !== course) return;
      if (item.submittedAt !== null) {
        const gradingDeferred = correctionsUnavailable && (preset(item) || reconcilableDrill(item));
        const targetQuestion = changes.qid ? item.questions.find(({ id: qid }) => qid === changes.qid) : undefined;
        if (targetQuestion && changes.flagged !== undefined) {
          const targetCourse = isMixedCourse(course) && targetQuestion.sourceCourse ? targetQuestion.sourceCourse : course;
          const targetQid = isMixedCourse(course) ? reviewQuestionIdFor(targetQuestion) : targetQuestion.id;
          const override: GuestReviewFlagRecord = {
            key: reviewFlagKey(targetCourse, targetQid),
            course: targetCourse,
            questionId: targetQid,
            flagged: changes.flagged,
            flaggedAt: Date.now(),
          };
          reviewFlagStore.put(override);
        }
        if (isMixedCourse(course)) {
          const sourceCourses = [...new Set(item.questions.map((q) => q.sourceCourse).filter((c): c is string => Boolean(c && !isMixedCourse(c))))];
          if (!sourceCourses.length) {
            result = toAttempt(item, objectives, gradingDeferred);
            return;
          }
          const byCourse = new Map<string, Map<string, GuestReviewFlagRecord>>();
          let remaining = sourceCourses.length;
          for (const sourceCourse of sourceCourses) {
            const flagRequest = reviewFlagStore.index("course").getAll(sourceCourse);
            flagRequest.onsuccess = () => {
              byCourse.set(sourceCourse, indexReviewFlags(flagRequest.result as GuestReviewFlagRecord[] | undefined));
              remaining -= 1;
              if (remaining === 0) {
                const mapped = new Map<string, GuestReviewFlagRecord>();
                for (const q of item.questions) {
                  if (!q.sourceCourse) continue;
                  const ov = byCourse.get(q.sourceCourse)?.get(reviewQuestionIdFor(q));
                  if (ov) mapped.set(q.id, { ...ov, questionId: q.id });
                }
                result = toAttempt(overlayAttemptFlags(item, mapped), objectives, gradingDeferred);
              }
            };
          }
          return;
        }
        const flagRequest = reviewFlagStore.index("course").getAll(course);
        flagRequest.onsuccess = () => {
          const overrides = indexReviewFlags(flagRequest.result as GuestReviewFlagRecord[] | undefined);
          result = toAttempt(overlayAttemptFlags(item, overrides), objectives, gradingDeferred);
        };
        return;
      }
      const now = Date.now();
      const gradingDeferred = correctionsUnavailable && preset(item);
      const pastDeadline = item.deadline !== null && item.deadline <= now;
      const graceExpired = item.deadline !== null && item.deadline + writtenSyncGraceMs <= now;
      const isWrittenFinalSync = Boolean(
        changes.finalSync &&
        changes.qid &&
        typeof changes.answer === "object" &&
        changes.answer !== null &&
        changes.cursor === undefined &&
        changes.flagged === undefined &&
        !changes.check &&
        !changes.submit &&
        !graceExpired &&
        item.questions.some((q) => q.id === changes.qid && q.fields?.length),
      );
      const shouldSubmit = !gradingDeferred && (Boolean(changes.submit) || graceExpired);
      if (pastDeadline && !isWrittenFinalSync && !shouldSubmit) {
        result = toAttempt(item, objectives, gradingDeferred);
        return;
      }
      const next: GuestRecord = { ...item, answers: { ...item.answers }, flags: [...item.flags], checked: [...item.checked], updatedAt: now };
      if (!pastDeadline || isWrittenFinalSync) {
        if (changes.qid && changes.answer !== undefined && next.questions.some((q) => q.id === changes.qid) &&
            !(next.mode === "study" && next.checked.includes(changes.qid))) {
          const q = next.questions.find(({ id: qid }) => qid === changes.qid)!;
          const answer = sanitizeAnswer(q, typeof changes.answer === "object" ? writtenValues(changes.answer) : changes.answer);
          if (answer === undefined) delete next.answers[changes.qid]; else next.answers[changes.qid] = answer;
        }
        if (!pastDeadline) {
          if (changes.qid && changes.flagged !== undefined) next.flags = changes.flagged ? [...new Set([...next.flags, changes.qid])] : next.flags.filter((qid) => qid !== changes.qid);
          if (!gradingDeferred && changes.qid && changes.check && next.mode === "study") {
            const question = next.questions.find(({ id: qid }) => qid === changes.qid);
            if (question && answerComplete(question, next.answers[question.id])) next.checked = [...new Set([...next.checked, changes.qid])];
          }
          if (typeof changes.cursor === "number") next.cursor = Math.max(0, Math.min(next.questions.length - 1, changes.cursor));
        }
      }
      if (shouldSubmit) next.submittedAt = now;
      store.put(next);
      syncReadiness(readinessStore, next);
      if (next.submittedAt !== null) {
        const flagRequest = reviewFlagStore.index("course").getAll(course);
        flagRequest.onsuccess = () => {
          const overrides = indexReviewFlags(flagRequest.result as GuestReviewFlagRecord[] | undefined);
          if (next.flags.length) {
            const questionIds = new Set(next.questions.map(({ id: qid }) => qid));
            for (const qid of next.flags) {
              if (!questionIds.has(qid)) continue;
              const override = overrides.get(qid);
              if (override && !override.flagged) {
                reviewFlagStore.delete(override.key);
                overrides.delete(qid);
              }
            }
          }
          result = toAttempt(overlayAttemptFlags(next, overrides), objectives, gradingDeferred);
        };
      } else {
        result = toAttempt(next, objectives, gradingDeferred);
      }
    };
    request.onerror = () => reject(request.error ?? new Error("Could not read guest attempt."));
    tx.oncomplete = () => { db.close(); resolve(result); };
    tx.onerror = () => { db.close(); reject(tx.error ?? new Error("Could not save guest attempt.")); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error("Could not save guest attempt.")); };
  });
}

const dayMs = 86_400_000;

type ReviewQuestionState = {
  missed: boolean;
  streak: number;
  dueAt: number | undefined;
  dueFromFlag: boolean;
};

function applyReviewOutcome(
  states: Map<string, ReviewQuestionState>,
  qid: string,
  correct: boolean,
  submittedAt: number,
  isDueDrill: boolean,
  rowFlagged: boolean,
) {
  const current = states.get(qid) ?? { missed: false, streak: 0, dueAt: undefined, dueFromFlag: false };
  if (!correct) {
    current.missed = true;
    current.streak = 0;
    current.dueAt = submittedAt + (isDueDrill ? dayMs : 0);
    current.dueFromFlag = false;
  } else {
    const shouldAdvance = current.missed
      || (!current.dueFromFlag && current.dueAt !== undefined && current.dueAt <= submittedAt)
      || (isDueDrill && (current.dueAt === undefined || current.dueAt <= submittedAt));
    current.missed = false;
    if (shouldAdvance) {
      const nextDays = current.streak <= 0 ? 3 : current.streak === 1 ? 7 : current.streak === 2 ? 14 : 30;
      current.dueAt = submittedAt + nextDays * dayMs;
      current.streak = Math.min(current.streak + 1, 4);
      current.dueFromFlag = false;
    } else if (current.dueAt === undefined && rowFlagged) {
      current.dueAt = submittedAt;
      current.dueFromFlag = true;
    }
  }
  states.set(qid, current);
}

function resolveReviewDueAt(
  state: ReviewQuestionState,
  flagged: boolean,
  updatedAt: number,
  override?: Pick<GuestReviewFlagRecord, "flaggedAt">,
): number | undefined {
  if (flagged) {
    if (state.dueAt === undefined) return override ? override.flaggedAt : updatedAt;
    if (state.dueFromFlag && override) return override.flaggedAt;
    return state.dueAt;
  }
  if (state.dueFromFlag) return undefined;
  return state.dueAt;
}

function computeGuestReviewSchedule(
  rows: GuestReadinessProjection[],
  globalFlags: Set<string>,
  flagOverrides?: ReadonlyMap<string, Pick<GuestReviewFlagRecord, "flagged" | "flaggedAt">>,
) {  const submitted = rows.filter(({ submittedAt }) => submittedAt !== null)
    .sort((a, b) => (a.submittedAt ?? 0) - (b.submittedAt ?? 0) || a.id.localeCompare(b.id));
  const latest = new Map<string, GuestReadinessProjection>();
  const states = new Map<string, ReviewQuestionState>();
  for (const item of submitted) {
    const submittedAt = item.submittedAt ?? item.updatedAt;
    const isDueDrill = item.dueDrill;
    const rowFlags = item.flags.length ? new Set(item.flags) : null;
    const seenInAttempt = new Set<string>();
    for (const entry of item.questions) {
      const qid = entry.id;
      latest.set(qid, item);
      if (seenInAttempt.has(qid)) continue;
      seenInAttempt.add(qid);
      applyReviewOutcome(
        states,
        qid,
        entry.correct,
        submittedAt,
        isDueDrill,
        rowFlags !== null && rowFlags.has(qid),
      );
    }
  }
  const schedule = new Map<string, { missed: boolean; flagged: boolean; dueAt: number | undefined }>();
  for (const [qid, item] of latest) {
    const state = states.get(qid)!;
    const override = flagOverrides?.get(qid);
    const flagged = override ? override.flagged : globalFlags.has(qid);
    const dueAt = resolveReviewDueAt(state, flagged, item.submittedAt ?? item.updatedAt, override);
    schedule.set(qid, { missed: state.missed, flagged, dueAt });
  }
  return { latest, schedule };
}

function computeGuestReviewItemsWithCache(
  rows: GuestRecord[],
  globalFlags: Set<string>,
  now = Date.now(),
  flagOverrides?: ReadonlyMap<string, Pick<GuestReviewFlagRecord, "flagged" | "flaggedAt">>,
  graded?: GradedAttemptMap,
  unsureIds?: ReadonlySet<string>,
): GuestReviewItem[] {
  const submittedRows = rows.filter(({ submittedAt }) => submittedAt !== null)
    .sort((a, b) => (a.submittedAt ?? 0) - (b.submittedAt ?? 0) || a.id.localeCompare(b.id));
  const latest = new Map<string, { question: Question; item: GuestRecord; index: number }>();
  const states = new Map<string, ReviewQuestionState>();
  for (const item of submittedRows) {
    const submittedAt = item.submittedAt ?? item.updatedAt;
    const isDueDrill = isDueDrillRecord(item);
    const rowFlags = item.flags.length ? new Set(item.flags) : null;
    const seenInAttempt = new Set<string>();
    const gradedAttempt = graded?.get(item);
    for (let index = 0; index < item.questions.length; index++) {
      const question = item.questions[index]!;
      const qid = question.id;
      latest.set(qid, { question, item, index });
      if (seenInAttempt.has(qid)) continue;
      seenInAttempt.add(qid);
      const correct = gradedAttempt ? gradedAttempt.correctFor(index, question) : gradeAnswer(question, item.answers[qid]);
      applyReviewOutcome(
        states,
        qid,
        correct,
        submittedAt,
        isDueDrill,
        rowFlags !== null && rowFlags.has(qid),
      );
    }
  }
  const items: GuestReviewItem[] = [];
  for (const [qid, { question, item, index }] of latest) {
    const state = states.get(qid)!;
    const override = flagOverrides?.get(qid);
    const flagged = override ? override.flagged : globalFlags.has(qid);
    const unsure = Boolean(unsureIds?.has(qid));
    const updatedAt = item.submittedAt ?? item.updatedAt;
    const dueAt = resolveReviewDueAt(state, flagged, updatedAt, override);
    if (!state.missed && !flagged && !unsure && (dueAt === undefined || dueAt > now)) continue;
    const gradedAttempt = graded?.get(item);
    items.push({
      question,
      dueAt,
      review: gradedAttempt ? gradedAttempt.reviewFor(index, question) : reviewAnswer(question, item.answers[qid]),
      attemptId: item.id,
      flagged,
      missed: state.missed,
      unsure,
      updatedAt,
    });
  }
  return items.sort((a, b) => Number(b.flagged) - Number(a.flagged) || b.updatedAt - a.updatedAt);
}

export function computeGuestReviewItems(
  rows: GuestRecord[],
  globalFlags: Set<string>,
  now = Date.now(),
  flagOverrides?: ReadonlyMap<string, Pick<GuestReviewFlagRecord, "flagged" | "flaggedAt">>,
  unsureIds?: ReadonlySet<string>,
): GuestReviewItem[] {
  return computeGuestReviewItemsWithCache(
    rows,
    globalFlags,
    now,
    flagOverrides,
    undefined,
    unsureIds,
  );
}

export function computeGuestCourseReadiness(
  records: GuestReadinessProjection[],
  now = Date.now(),
  flagOverrides?: ReadonlyMap<string, Pick<GuestReviewFlagRecord, "flagged" | "flaggedAt">>,
): CourseReadiness | undefined {
  if (!records.length) return undefined;
  const submitted = records.filter(({ submittedAt }) => submittedAt !== null);
  if (!submitted.length) return undefined;
  const globalFlags = resolvedFlags(submitted, flagOverrides);
  const { schedule } = computeGuestReviewSchedule(records, globalFlags, flagOverrides);
  let due = 0;
  for (const entry of schedule.values()) {
    if (entry.dueAt !== undefined && entry.dueAt <= now) due++;
  }
  const latest = [...submitted].sort((a, b) =>
    (b.submittedAt ?? 0) - (a.submittedAt ?? 0) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))[0];
  let latestPercent: number | null = null;
  if (latest && latest.questions.length > 0) {
    const score = latest.questions.filter(({ correct }) => correct).length;
    latestPercent = scorePercent(score, latest.questions.length);
  }
  if (due === 0 && latestPercent === null) return undefined;
  return { due, latestPercent };
}

export function reviewItems(
  rows: GuestRecord[],
  globalFlags: Set<string>,
  now = Date.now(),
  flagOverrides?: ReadonlyMap<string, Pick<GuestReviewFlagRecord, "flagged" | "flaggedAt">>,
  unsureIds?: ReadonlySet<string>,
): GuestReviewItem[] {
  return computeGuestReviewItems(rows, globalFlags, now, flagOverrides, unsureIds);
}
export async function acknowledgeUnchangedGuestAttempts(records: GuestExportRecord[]): Promise<string[]> {
  if (!records.length) return [];
  return mutateAttemptsWithFlags(({ attemptStore, readinessStore, flagStore, attempts, flagRows, flagsByCourse }) => {
    const deleted: string[] = [];
    const removed = new Set<string>();
    const byId = new Map(attempts.map((item) => [item.id, item]));
    for (const expected of records) {
      if (removed.has(expected.id)) continue;
      const current = byId.get(expected.id);
      if (!current || !isImportableGuestExam(current)) continue;
      const currentExport = toExportRecord(overlayAttemptFlags(current, flagsForCourse(flagsByCourse, current.course)));
      if (JSON.stringify(stableValue(currentExport)) !== JSON.stringify(stableValue(expected))) continue;
      attemptStore.delete(expected.id);
      readinessStore.delete(expected.id);
      deleted.push(expected.id);
      removed.add(expected.id);
    }
    pruneOrphanReviewFlags(flagStore, attempts, removed, flagRows);
    return deleted;
  });
}
function toExportRecord(row: GuestRecord & { version: string }): GuestExportRecord {
  return { id: row.id, course: row.course, version: row.version, mode: row.mode,
    createdAt: row.createdAt, updatedAt: row.updatedAt, deadline: row.deadline, submittedAt: row.submittedAt,
    answers: row.answers, flags: row.flags, checked: row.checked, cursor: row.cursor };
}
function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, child]) => [key, stableValue(child)]));
  return value;
}
function toGuestDrillExport(row: GuestRecord): GuestDrillExportRecord | undefined {
  if (row.kind !== "drill" || !row.questions.length) return;
  const common = { id: row.id, course: row.course, title: (row.title ?? "Quick drill").slice(0, 100), ...(row.dueDrill ? { dueDrill: true } : {}), mode: row.mode,
    createdAt: row.createdAt, updatedAt: row.updatedAt, deadline: row.deadline, submittedAt: row.submittedAt,
    answers: row.answers, flags: row.flags, checked: row.checked, cursor: row.cursor };
  if (row.reviewSources) return { ...common, kind: "review", questionIds: row.questions.map(q => q.id), reviewSources: row.reviewSources };
  if (row.questions.length > 10) return;
  if (row.drillType === "calculation") {
    const calculations = row.questions.map((question) => question.calculationSource && ({
      id: question.id, templateId: question.calculationSource.templateId, inputs: question.calculationSource.inputs,
      objectiveIds: question.objectiveIds,
    }));
    if (calculations.some((item) => !item)) return;
    return { ...common, kind: "calculation", calculations: calculations as CalculationImportItem[] };
  }
  return { ...common, kind: "catalog", questionIds: row.questions.map(({ id }) => id) };
}
export async function acknowledgeUnchangedGuestDrills(records: GuestDrillExportRecord[]): Promise<string[]> {
  if (!records.length) return [];
  return mutateAttemptsWithFlags(({ attemptStore, readinessStore, flagStore, attempts, flagRows, flagsByCourse }) => {
    const deleted: string[] = [];
    const removed = new Set<string>();
    const byId = new Map(attempts.map((item) => [item.id, item]));
    for (const expected of records) {
      if (removed.has(expected.id)) continue;
      const current = byId.get(expected.id);
      if (!current) continue;
      const currentExport = toGuestDrillExport(overlayAttemptFlags(current, flagsForCourse(flagsByCourse, current.course)));
      if (!currentExport || JSON.stringify(stableValue(currentExport)) !== JSON.stringify(stableValue(expected))) continue;
      attemptStore.delete(expected.id);
      readinessStore.delete(expected.id);
      deleted.push(expected.id);
      removed.add(expected.id);
    }
    pruneOrphanReviewFlags(flagStore, attempts, removed, flagRows);
    return deleted;
  });
}
function countUnimportableAttemptsFromRows(attempts: GuestRecord[], ai: GuestAIRecord[]): number {
  const validArtifacts = new Set(ai.filter(({ artifact }) => typeof artifact === "string" && artifact.length > 0).map(({ id }) => id));
  return attempts.filter((row) => !isImportableGuestExam(row) && !toGuestDrillExport(row) && !(row.kind === "ai" && row.guestAIId && validArtifacts.has(row.guestAIId))).length;
}
function countUnimportableAIRecordsFromRows(rows: GuestAIRecord[], now = Date.now()): number {
  return rows.filter(({ artifact, continuation }) => !artifact && (!continuation || isGuestDraftContinuationExpired(continuation, now))).length;
}
export async function countUnimportableGuestAIRecords(now = Date.now()): Promise<number> {
  const rows = await listAllGuestAI();
  return countUnimportableAIRecordsFromRows(rows, now);
}
function isImportableGuestExam(item: GuestRecord): item is GuestRecord & { version: string } {
  return preset(item) && typeof item.version === "string";
}

function aiTransact<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>, name = aiStoreName): Promise<T> {
  return openDb().then((db) => new Promise<T>((resolve, reject) => {
    const tx = db.transaction(name, mode);
    let result: T;
    let request: IDBRequest<T>;
    try { request = operation(tx.objectStore(name)); }
    catch (error) { db.close(); reject(error); return; }
    request.onsuccess = () => { result = request.result; };
    tx.oncomplete = () => { db.close(); resolve(result); };
    tx.onerror = () => { db.close(); reject(tx.error ?? new Error("Guest study data could not be saved.")); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error("Guest study data could not be saved.")); };
  }));
}
export async function listGuestAI(course: string): Promise<GuestAIRecord[]> {
  const rows = await aiTransact("readonly", (store) => store.index("course").getAll(course));
  return (rows as GuestAIRecord[]).sort((a, b) => b.updatedAt - a.updatedAt);
}
export async function listAllGuestAI(): Promise<GuestAIRecord[]> {
  const rows = await aiTransact("readonly", (store) => store.getAll());
  return (rows as GuestAIRecord[]).sort((a, b) => b.updatedAt - a.updatedAt);
}
export async function getGuestAI(id: string): Promise<GuestAIRecord | undefined> {
  return aiTransact("readonly", (store) => store.get(id)) as Promise<GuestAIRecord | undefined>;
}
export async function putGuestAI(record: GuestAIRecord): Promise<void> { await aiTransact("readwrite", (store) => store.put(record)); }
// Compare the input continuation in the same IndexedDB transaction as the write.
// A delayed response must never replace newer progress or resurrect a deleted draft.
export async function guestAILease(id: string, owner: string, release = false): Promise<boolean> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(aiStoreName, "readwrite");
    const store = tx.objectStore(aiStoreName);
    let claimed = false;
    const request = store.get(id);
    request.onsuccess = () => {
      const current = request.result as GuestAIRecord | undefined;
      if (!current) return;
      const held = current.lease && current.lease.owner !== owner && current.lease.until > Date.now();
      if (release) {
        if (current.lease?.owner === owner) { delete current.lease; store.put(current); }
      } else if (!held) {
        current.lease = { owner, until: Date.now() + 105_000 };
        store.put(current); claimed = true;
      }
    };
    tx.oncomplete = () => { db.close(); resolve(claimed); };
    tx.onerror = () => { db.close(); reject(tx.error ?? new Error("Could not coordinate guest drafts.")); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error("Guest coordination was interrupted.")); };
  });
}
export async function setGuestAIManualPause(id: string, paused: boolean): Promise<GuestAIRecord | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(aiStoreName, "readwrite");
    const store = tx.objectStore(aiStoreName);
    let saved: GuestAIRecord | undefined;
    const request = store.get(id);
    request.onsuccess = () => {
      const current = request.result as GuestAIRecord | undefined;
      if (current) {
        const build = current.build && typeof current.build === "object"
          ? current.build as Record<string, unknown> : undefined;
        const pause = build?.pause && typeof build.pause === "object" ? build.pause as Record<string, unknown> : undefined;
        const nextBuild = build ? {
          ...build,
          status: paused ? "paused" : build.status === "ready" ? "ready" : "building",
          ...(paused ? { pause: { kind: "user" }, issue: null }
            : pause?.kind === "user" ? { pause: undefined } : {}),
        } : current.build;
        saved = { ...current, manualPause: paused, build: nextBuild, updatedAt: Date.now() };
        store.put(saved);
      }
    };
    tx.oncomplete = () => { db.close(); resolve(saved); };
    tx.onerror = () => { db.close(); reject(tx.error ?? new Error("Guest pause could not be saved.")); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error("Guest pause was interrupted.")); };
  });
}
export async function saveGuestAIResponse(expected: GuestAIRecord, next: GuestAIRecord): Promise<GuestAIRecord | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(aiStoreName, "readwrite");
    const store = tx.objectStore(aiStoreName);
    let saved: GuestAIRecord | undefined;
    const request = store.get(expected.id);
    request.onsuccess = () => {
      const current = request.result as GuestAIRecord | undefined;
      if (!current || current.continuation !== expected.continuation || current.artifact) { saved = current; return; }
      const nextBuild = next.build && typeof next.build === "object" ? next.build as Record<string, unknown> : undefined;
      const nextPause = nextBuild?.pause && typeof nextBuild.pause === "object" ? nextBuild.pause as Record<string, unknown> : undefined;
      if (current.manualPause && nextPause?.kind !== "user") { saved = current; return; }
      const localTitle = current.title.trim() || next.title;
      const mergedBuild = nextBuild ? { ...nextBuild, title: localTitle } : next.build;
      saved = {
        ...next,
        title: localTitle,
        build: mergedBuild,
        manualPause: current.manualPause,
        lease: current.lease,
        pendingStep: undefined,
      };
      store.put(saved);
    };
    tx.oncomplete = () => { db.close(); resolve(saved); };
    tx.onerror = () => { db.close(); reject(tx.error ?? new Error("Guest progress could not be saved.")); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error("Guest progress save was interrupted.")); };
  });
}

export async function renameGuestAI(id: string, title: string): Promise<GuestAIRecord> {
  const cleanTitle = title.trim();
  if (!cleanTitle || cleanTitle.length > 80) {
    throw new Error("Exam title must be between 1 and 80 characters.");
  }
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([aiStoreName, storeName], "readwrite");
    const aiStore = tx.objectStore(aiStoreName);
    const attemptStore = tx.objectStore(storeName);
    let updated: GuestAIRecord | undefined;
    let missingError: Error | undefined;
    const recordRequest = aiStore.get(id);
    recordRequest.onsuccess = () => {
      const current = recordRequest.result as GuestAIRecord | undefined;
      if (!current) {
        missingError = new Error("This saved AI exam could not be found.");
        return;
      }
      const nextBuild = current.build && typeof current.build === "object"
        ? { ...(current.build as Record<string, unknown>), title: cleanTitle }
        : current.build;
      updated = { ...current, title: cleanTitle, build: nextBuild, updatedAt: Date.now() };
      aiStore.put(updated);
      const attemptsRequest = attemptStore.index("guestAIId").getAll(id);
      attemptsRequest.onsuccess = () => {
        for (const attempt of attemptsRequest.result as GuestRecord[]) {
          if (attempt.kind === "ai" && attempt.guestAIId === id) {
            attemptStore.put({ ...attempt, title: cleanTitle });
          }
        }
      };
    };
    tx.oncomplete = () => {
      db.close();
      if (missingError || !updated) reject(missingError ?? new Error("This saved AI exam could not be found."));
      else resolve(updated);
    };
    tx.onerror = () => { db.close(); reject(missingError ?? tx.error ?? new Error("Could not rename this saved AI exam.")); };
    tx.onabort = () => { db.close(); reject(missingError ?? tx.error ?? new Error("Could not rename this saved AI exam.")); };
  });
}

export async function deleteGuestAI(id: string): Promise<void> { await aiTransact("readwrite", (store) => store.delete(id)); }

export async function listGuestTutorChats(course: string): Promise<GuestTutorChat[]> {
  const rows = await aiTransact("readonly", (store) => store.index("course").getAll(course), tutorStoreName);
  return (rows as GuestTutorChat[]).sort((a, b) => b.updatedAt - a.updatedAt);
}
export async function acknowledgeGuestTutorChats(records: Pick<GuestTutorChat, "id" | "updatedAt" | "messages">[]): Promise<string[]> {
  if (!records.length) return [];
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(tutorStoreName, "readwrite");
    const store = tx.objectStore(tutorStoreName);
    const deleted: string[] = [];
    for (const expected of records) {
      const request = store.get(expected.id);
      request.onsuccess = () => {
        const current = request.result as GuestTutorChat | undefined;
        if (current && current.updatedAt === expected.updatedAt && JSON.stringify(stableValue(current.messages)) === JSON.stringify(stableValue(expected.messages))) {
          store.delete(expected.id); deleted.push(expected.id);
        }
      };
    }
    tx.oncomplete = () => { db.close(); resolve(deleted); };
    tx.onerror = () => { db.close(); reject(tx.error ?? new Error("Could not remove imported guest tutor chats.")); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error("Could not remove imported guest tutor chats.")); };
  });
}
export async function listGuestTutorAttemptContexts(course: string, objectives: Objective[], banks?: Record<string, Question[]>): Promise<GuestTutorAttemptContext[]> {
  const rows = await transact("readonly", (store) => store.index("course").getAll(course)) as GuestRecord[];
  return tutorContexts(rows, objectives, banks);
}
// Expose only feedback already available to the learner, never the saved answer key.
export async function getGuestTutorAttempt(course: string, id: string, objectives: Objective[]): Promise<Attempt | undefined> {
  const item = await transact("readonly", (store) => store.get(id)) as GuestRecord | undefined;
  if (!item || item.course !== course) return undefined;
  return toAttempt(item, objectives);
}
function tutorContexts(rows: GuestRecord[], objectives: Objective[], banks?: Record<string, Question[]>, graded?: GradedAttemptMap) {
  const objectiveIds = new Set(objectives.map(({ id }) => id));
  const contexts: GuestTutorAttemptContext[] = [];
  for (const saved of rows) {
    const item = reconcileGuestPreset(saved, banks);
    if (!item || item.kind === "ai" && !item.guestAIId) continue;
    const visible = item.submittedAt !== null ? null : new Set(item.checked);
    if (visible ? !visible.size : !item.questions.length) continue;
    const gradedAttempt = graded?.get(item);
    const questions: GuestTutorAttemptContext["questions"] = [];
    const objectiveTotals = new Map<string, { correct: number; total: number }>();
    for (let index = 0; index < item.questions.length; index++) {
      const question = item.questions[index]!;
      if (visible && !visible.has(question.id)) continue;
      const correct = gradedAttempt ? gradedAttempt.correctFor(index, question) : gradeAnswer(question, item.answers[question.id]);
      const answered = item.answers[question.id] ?? null;
      questions.push({ id: question.id, stem: question.stem, correct, answered });
      for (const objectiveId of question.objectiveIds) {
        const current = objectiveTotals.get(objectiveId) ?? { correct: 0, total: 0 };
        current.total++;
        if (correct) current.correct++;
        objectiveTotals.set(objectiveId, current);
      }
    }
    contexts.push({ id: item.id, title: item.title ?? (item.version ? versionTitle(item.version) : "Quick drill"),
      mode: item.mode, version: item.version, ...(item.guestAIId ? { guestAIId: item.guestAIId } : {}), submittedAt: item.submittedAt,
      questions,
      objectives: [...objectiveTotals].flatMap(([id, score]) => objectiveIds.has(id) ? [{ id, ...score }] : []),
    });
  }
  return contexts.sort((a, b) => (b.submittedAt ?? 0) - (a.submittedAt ?? 0));
}
export async function getGuestTutorChat(id: string): Promise<GuestTutorChat | undefined> {
  return aiTransact("readonly", (store) => store.get(id), tutorStoreName) as Promise<GuestTutorChat | undefined>;
}
export async function deleteGuestTutorChat(id: string): Promise<void> { await aiTransact("readwrite", (store) => store.delete(id), tutorStoreName); }

function buildGuestAIImports(aiRecords: GuestAIRecord[], attempts: GuestRecord[], flagsByCourse?: GuestReviewFlagMap): GuestAIImportBatch[] {
  return aiRecords.flatMap((record) => {
    if (!record.artifact) return [];
    const linked = attempts.filter((item) => item.kind === "ai" && item.guestAIId === record.id).map((item) => {
      const overlaid = overlayAttemptFlags(item, flagsByCourse ? flagsForCourse(flagsByCourse, item.course) : new Map());
      return {
        id: overlaid.id, guestAIId: record.id, mode: overlaid.mode, createdAt: overlaid.createdAt, updatedAt: overlaid.updatedAt,
        deadline: overlaid.deadline, submittedAt: overlaid.submittedAt, answers: overlaid.answers, flags: overlaid.flags,
        checked: overlaid.checked, cursor: overlaid.cursor,
      };
    });
    return [{ id: record.id, course: record.course, title: record.title, updatedAt: record.updatedAt, artifact: record.artifact, attempts: linked }];
  });
}
function buildGuestAIDrafts(records: GuestAIRecord[], now = Date.now()): GuestAIDraftExport[] {
  return records.flatMap((record) => {
    if (!record.continuation || record.artifact) return [];
    if (isGuestDraftContinuationExpired(record.continuation, now)) return [];
    const build = record.build && typeof record.build === "object" ? record.build as Record<string, unknown> : undefined;
    const pause = build?.pause && typeof build.pause === "object" ? build.pause as Record<string, unknown> : undefined;
    if (record.manualPause && pause?.kind !== "user") return [];
    return [{ id: record.id, course: record.course, title: record.title, updatedAt: record.updatedAt, continuation: record.continuation }];
  });
}
export async function acknowledgeUnchangedGuestAIDrafts(records: GuestAIDraftExport[]): Promise<string[]> {
  if (!records.length) return [];
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([aiStoreName, storeName], "readwrite");
    const stored = tx.objectStore(aiStoreName);
    const attempts = tx.objectStore(storeName);
    const deleted: string[] = [];
    for (const expected of records) {
      let current: GuestAIRecord | undefined;
      let linked: GuestRecord[] | undefined;
      const maybeDelete = () => {
        if (!current || !linked) return;
        if (current.continuation === expected.continuation && current.updatedAt === expected.updatedAt && linked.length === 0) {
          stored.delete(expected.id);
          deleted.push(expected.id);
        }
      };
      const recordRequest = stored.get(expected.id);
      recordRequest.onsuccess = () => { current = recordRequest.result as GuestAIRecord | undefined; maybeDelete(); };
      const attemptRequest = attempts.index("guestAIId").getAll(expected.id);
      attemptRequest.onsuccess = () => { linked = attemptRequest.result as GuestRecord[]; maybeDelete(); };
    }
    tx.oncomplete = () => { db.close(); resolve(deleted); };
    tx.onerror = () => { db.close(); reject(tx.error ?? new Error("Could not remove imported guest AI drafts.")); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error("Could not remove imported guest AI drafts.")); };
  });
}
export async function acknowledgeGuestAIArtifact(id: string, expectedArtifact: string): Promise<boolean> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([aiStoreName, storeName], "readwrite");
    const store = tx.objectStore(aiStoreName);
    const attemptStore = tx.objectStore(storeName);
    let acknowledged = false;
    let artifactRead = false;
    let current: GuestAIRecord | undefined;
    let linkedAttempts: GuestRecord[] | undefined;
    const maybeDelete = () => {
      if (!linkedAttempts || !artifactRead) return;
      if (current?.artifact === expectedArtifact && linkedAttempts.length === 0) {
        store.delete(id);
        acknowledged = true;
      }
    };
    const artifactRequest = store.get(id);
    artifactRequest.onsuccess = () => { current = artifactRequest.result as GuestAIRecord | undefined; artifactRead = true; maybeDelete(); };
    const attemptsRequest = attemptStore.index("guestAIId").getAll(id);
    attemptsRequest.onsuccess = () => { linkedAttempts = attemptsRequest.result as GuestRecord[]; maybeDelete(); };
    tx.oncomplete = () => { db.close(); resolve(acknowledged); };
    tx.onerror = () => { db.close(); reject(tx.error ?? new Error("Could not remove imported guest exam.")); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error("Could not remove imported guest exam.")); };
  });
}
export async function remapGuestTutorChats(attemptIdMap: Record<string, string>): Promise<string[]> {
  const map = new Map(Object.entries(attemptIdMap).filter(([sourceId, targetId]) => sourceId && targetId && sourceId !== targetId));
  if (!map.size) return [];
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(tutorStoreName, "readwrite");
    const store = tx.objectStore(tutorStoreName);
    const updated: string[] = [];
    const request = store.getAll();
    request.onsuccess = () => {
      for (const chat of request.result as GuestTutorChat[]) {
        let changed = false;
        const messages = chat.messages.map((message) => {
          const attemptId = message.explanation?.attemptId;
          if (!attemptId) return message;
          const mapped = map.get(attemptId);
          if (!mapped || mapped === attemptId) return message;
          changed = true;
          return { ...message, explanation: { ...message.explanation!, attemptId: mapped } };
        });
        if (!changed) continue;
        store.put({ ...chat, messages });
        updated.push(chat.id);
      }
    };
    request.onerror = () => reject(request.error ?? new Error("Could not update guest tutor chat links."));
    tx.oncomplete = () => { db.close(); resolve(updated); };
    tx.onerror = () => { db.close(); reject(tx.error ?? new Error("Could not update guest tutor chat links.")); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error("Guest tutor chat link update was interrupted.")); };
  });
}
export async function remapGuestReviewSources(attemptIdMap: Record<string, string>): Promise<string[]> {
  const map = new Map(Object.entries(attemptIdMap).filter(([sourceId, targetId]) => sourceId && targetId && sourceId !== targetId));
  if (!map.size) return [];
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    const updated: string[] = [];
    const request = store.getAll();
    request.onsuccess = () => {
      for (const record of request.result as GuestRecord[]) {
        if (record.kind !== "drill" || !record.reviewSources?.length) continue;
        let changed = false;
        const reviewSources = record.reviewSources.map((sourceId) => {
          const mapped = map.get(sourceId);
          if (!mapped || mapped === sourceId) return sourceId;
          changed = true;
          return mapped;
        });
        if (!changed) continue;
        store.put({ ...record, reviewSources });
        updated.push(record.id);
      }
    };
    request.onerror = () => reject(request.error ?? new Error("Could not update guest review drill sources."));
    tx.oncomplete = () => { db.close(); resolve(updated); };
    tx.onerror = () => { db.close(); reject(tx.error ?? new Error("Could not update guest review drill sources.")); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error("Guest review drill source update was interrupted.")); };
  });
}
export async function acknowledgeGuestAIImports(records: GuestAIImportAttempt[]): Promise<string[]> {
  if (!records.length) return [];
  return mutateAttemptsWithFlags(({ attemptStore, readinessStore, flagStore, attempts, flagRows, flagsByCourse }) => {
    const deleted: string[] = [];
    const removed = new Set<string>();
    const byId = new Map(attempts.map((item) => [item.id, item]));
    for (const expected of records) {
      if (removed.has(expected.id)) continue;
      const current = byId.get(expected.id);
      if (!current || current.kind !== "ai" || current.guestAIId !== expected.guestAIId) continue;
      const overlaid = overlayAttemptFlags(current, flagsForCourse(flagsByCourse, current.course));
      const snapshot: GuestAIImportAttempt = {
        id: overlaid.id, guestAIId: overlaid.guestAIId!, mode: overlaid.mode, createdAt: overlaid.createdAt, updatedAt: overlaid.updatedAt,
        deadline: overlaid.deadline, submittedAt: overlaid.submittedAt, answers: overlaid.answers, flags: overlaid.flags,
        checked: overlaid.checked, cursor: overlaid.cursor,
      };
      if (JSON.stringify(stableValue(snapshot)) !== JSON.stringify(stableValue(expected))) continue;
      attemptStore.delete(expected.id);
      readinessStore.delete(expected.id);
      deleted.push(expected.id);
      removed.add(expected.id);
    }
    pruneOrphanReviewFlags(flagStore, attempts, removed, flagRows);
    return deleted;
  });
}

const studyDbName = "finals-study-v1";
const studyStoreName = "items";
const studyGuestOwner = "guest";

export type GuestStudyEntry = {
  key: string;
  owner: string;
  course: string;
  item: import("./study-items").StudyItem;
  pending: boolean;
};

function openStudyDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("IndexedDB is unavailable in this browser."));
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(studyDbName, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(studyStoreName)) {
        db.createObjectStore(studyStoreName, { keyPath: "key" }).createIndex("scope", ["owner", "course"]);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open local study storage."));
  });
}

export type GuestMergeSnapshot = {
  attempts: GuestExportRecord[];
  drills: GuestDrillExportRecord[];
  aiBatches: GuestAIImportBatch[];
  aiDrafts: GuestAIDraftExport[];
  tutorChats: GuestTutorChat[];
  studyEntries: GuestStudyEntry[];
  unimportableAttempts: number;
  unimportableAIRecords: number;
};

async function readGuestMergeStores(): Promise<{
  attempts: GuestRecord[];
  ai: GuestAIRecord[];
  tutor: GuestTutorChat[];
  flagsByCourse: GuestReviewFlagMap;
}> {
  const database = await openDb();
  return new Promise((resolve, reject) => {
    const hasFlags = database.objectStoreNames.contains(reviewFlagStoreName);
    const tx = database.transaction(hasFlags ? [storeName, aiStoreName, tutorStoreName, reviewFlagStoreName] : [storeName, aiStoreName, tutorStoreName], "readonly");
    let attempts: GuestRecord[] = [];
    let ai: GuestAIRecord[] = [];
    let tutor: GuestTutorChat[] = [];
    let flagRows: GuestReviewFlagRecord[] = [];
    const attemptsReq = tx.objectStore(storeName).getAll();
    attemptsReq.onsuccess = () => { attempts = (attemptsReq.result as GuestRecord[] | undefined) ?? []; };
    const aiReq = tx.objectStore(aiStoreName).getAll();
    aiReq.onsuccess = () => { ai = (aiReq.result as GuestAIRecord[] | undefined) ?? []; };
    const tutorReq = tx.objectStore(tutorStoreName).getAll();
    tutorReq.onsuccess = () => { tutor = (tutorReq.result as GuestTutorChat[] | undefined) ?? []; };
    if (hasFlags) {
      const flagReq = tx.objectStore(reviewFlagStoreName).getAll();
      flagReq.onsuccess = () => { flagRows = (flagReq.result as GuestReviewFlagRecord[] | undefined) ?? []; };
    }
    tx.oncomplete = () => {
      database.close();
      resolve({ attempts, ai, tutor, flagsByCourse: groupReviewFlags(flagRows) });
    };
    tx.onerror = () => { database.close(); reject(tx.error ?? new Error("Could not read guest study data.")); };
    tx.onabort = () => { database.close(); reject(tx.error ?? new Error("Guest data read was interrupted.")); };
  });
}

export async function exportGuestMergeSnapshot(now = Date.now()): Promise<GuestMergeSnapshot> {
  const [guestStores, studyRows] = await Promise.all([
    readGuestMergeStores(),
    listGuestStudyEntries(),
  ]);
  const sortedAI = [...guestStores.ai].sort((a, b) => b.updatedAt - a.updatedAt);
  const attempts = guestStores.attempts
    .filter(isImportableGuestExam)
    .map((row) => toExportRecord(overlayAttemptFlags(row, flagsForCourse(guestStores.flagsByCourse, row.course))))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const drills = guestStores.attempts
    .flatMap((row) => {
      const exported = toGuestDrillExport(overlayAttemptFlags(row, flagsForCourse(guestStores.flagsByCourse, row.course)));
      return exported ? [exported] : [];
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const aiBatches = buildGuestAIImports(sortedAI, guestStores.attempts, guestStores.flagsByCourse);
  const aiDrafts = buildGuestAIDrafts(sortedAI, now);
  const tutorChats = [...guestStores.tutor].sort((a, b) => b.updatedAt - a.updatedAt);
  const studyEntries = [...studyRows].sort((a, b) => b.item.updatedAt - a.item.updatedAt);
  return {
    attempts,
    drills,
    aiBatches,
    aiDrafts,
    tutorChats,
    studyEntries,
    unimportableAttempts: countUnimportableAttemptsFromRows(guestStores.attempts, sortedAI),
    unimportableAIRecords: countUnimportableAIRecordsFromRows(sortedAI, now),
  };
}

export async function listGuestStudyEntries(): Promise<GuestStudyEntry[]> {
  const database = await openStudyDb();
  return new Promise((resolve, reject) => {
    const tx = database.transaction(studyStoreName, "readonly");
    const request = tx.objectStore(studyStoreName).getAll();
    tx.oncomplete = () => {
      database.close();
      const rows = (request.result as GuestStudyEntry[] | undefined) ?? [];
      resolve(rows.filter((entry) => entry.owner === studyGuestOwner));
    };
    tx.onerror = () => { database.close(); reject(tx.error ?? new Error("Could not read guest study data.")); };
    tx.onabort = () => { database.close(); reject(tx.error ?? new Error("Could not read guest study data.")); };
  });
}

async function clearGuestStudyEntries(): Promise<void> {
  const database = await openStudyDb();
  await new Promise<void>((resolve, reject) => {
    const tx = database.transaction(studyStoreName, "readwrite");
    const store = tx.objectStore(studyStoreName);
    const request = store.getAll();
    request.onsuccess = () => {
      const rows = (request.result as GuestStudyEntry[] | undefined) ?? [];
      for (const entry of rows) {
        if (entry.owner === studyGuestOwner) {
          store.delete(entry.key);
        }
      }
    };
    tx.oncomplete = () => { database.close(); resolve(); };
    tx.onerror = () => { database.close(); reject(tx.error ?? new Error("Could not clear guest study data.")); };
    tx.onabort = () => { database.close(); reject(tx.error ?? new Error("Guest study cleanup was interrupted.")); };
  });
}

export async function exportGuestBrowserData() {
  const [{ attempts, flagsByCourse }, ai, tutor, study] = await Promise.all([
    readAttemptsWithFlags(),
    listAllGuestAI(),
    aiTransact("readonly", (store) => store.getAll(), tutorStoreName),
    listGuestStudyEntries(),
  ]);
  const overlaidAttempts = attempts.map((row) => overlayAttemptFlags(row, flagsForCourse(flagsByCourse, row.course)));
  const reviewFlags = [...flagsByCourse.values()].flatMap((overrides) => [...overrides.values()]);
  return { version: 1 as const, exportedAt: Date.now(), attempts: overlaidAttempts, reviewFlags, ai, tutor, study };
}

export async function clearGuestBrowserData(): Promise<void> {
  const database = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = database.transaction([storeName, readinessStoreName, reviewFlagStoreName, aiStoreName, tutorStoreName], "readwrite");
    tx.objectStore(storeName).clear();
    tx.objectStore(readinessStoreName).clear();
    tx.objectStore(reviewFlagStoreName).clear();
    tx.objectStore(aiStoreName).clear();
    tx.objectStore(tutorStoreName).clear();
    tx.oncomplete = () => { database.close(); resolve(); };
    tx.onerror = () => { database.close(); reject(tx.error ?? new Error("Could not clear guest browser data.")); };
    tx.onabort = () => { database.close(); reject(tx.error ?? new Error("Guest browser cleanup was interrupted.")); };
  });
  await clearGuestStudyEntries();
}
