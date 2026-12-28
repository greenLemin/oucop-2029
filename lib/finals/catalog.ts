import { AsyncLocalStorage } from "node:async_hooks";
import pharmacyPractice from "../../data/pharmacy-practice-iii.json";
import pharmacokinetics from "../../data/pharmacokinetics.json";
import biotechnology from "../../data/pharmaceutical-biotechnology.json";
import healthModule from "../../data/pharmaceutical-care-i-health-module.json";
import publicHealth from "../../data/public-health-policy.json";
import drugAction from "../../data/principles-of-drug-action-ii.json";
import { fieldCorrect } from "./answers";
import { choices } from "./types";
import { featuredVersions } from "./premade";
import { finalObjectives } from "./final-scope";
export { versionTitle } from "./premade";
export { publicQuestion, reviewQuestion, objectiveScores } from "./question-review";
import type { CourseData, Question } from "./types";

import { courses } from "./course-meta";
export { courses, activeCourses } from "./course-meta";

const dataByCourse: Readonly<Record<string, CourseData>> = {
  "pharmacy-practice-iii": pharmacyPractice as CourseData,
  pharmacokinetics: pharmacokinetics as CourseData,
  "pharmaceutical-biotechnology": biotechnology as CourseData,
  "pharmaceutical-care-i-health-module": healthModule as CourseData,
  "public-health-policy": publicHealth as CourseData,
  "principles-of-drug-action-ii": drugAction as CourseData,
};

export function findCourse(id: string) {
  const summary = courses.find((course) => course.id === id);
  const data = Object.hasOwn(dataByCourse, id) ? dataByCourse[id] : undefined;
  if (!summary || !data) return;
  return { ...summary, data };
}

export function courseExamMeta(data: Pick<CourseData, "exams" | "examMeta">): Record<string, { total: number; written: number }> {
  if (data.examMeta) return data.examMeta;
  return Object.fromEntries(
    Object.entries(data.exams).map(([version, questions]) => [
      version,
      { total: questions.length, written: questions.filter((question) => Boolean(question.fields?.length)).length },
    ]),
  );
}

export function courseExamVersions(data: Pick<CourseData, "exams" | "examMeta">): string[] {
  return Object.keys(courseExamMeta(data));
}

export function hasCourseExams(data: Pick<CourseData, "exams" | "examMeta">): boolean {
  return Object.values(courseExamMeta(data)).some(({ total }) => total > 0);
}

type CourseBank = { exams: Record<string, Question[]>; drills: Question[] };
type PendingCatalog = {
  banks: Map<string, Promise<CourseBank>>;
  exams: Map<string, Promise<Question[] | undefined>>;
  drillPoolAvailability: Map<string, Promise<boolean>>;
  drillObjectiveIds: Map<string, Promise<string[]>>;
  sharedQuestions: Map<string, Promise<boolean>>;
  drillIds: Map<string, Promise<Set<string>>>;
};
const BANK_TTL_MS = 300_000;
const MAX_CACHED_BANKS = 6;
const MAX_CACHED_EXAMS = 6;
const bankCache = new Map<string, { bank: CourseBank; until: number }>();
const examCache = new Map<string, { questions: Question[]; until: number }>();
const CATALOG_PENDING_SYMBOL = Symbol.for("oucop.catalogPendingStore");
type CatalogGlobal = typeof globalThis & {
  [CATALOG_PENDING_SYMBOL]?: AsyncLocalStorage<PendingCatalog>;
};
const catalogPending = ((globalThis as CatalogGlobal)[CATALOG_PENDING_SYMBOL] ??=
  new AsyncLocalStorage<PendingCatalog>());

function emptyPendingCatalog(): PendingCatalog {
  return {
    banks: new Map(),
    exams: new Map(),
    drillPoolAvailability: new Map(),
    drillObjectiveIds: new Map(),
    sharedQuestions: new Map(),
    drillIds: new Map(),
  };
}

/** Run catalog work in one request-scoped pending dedupe context. */
export function runWithCatalogRequestScope<T>(fn: () => T): T {
  return catalogPending.getStore() ? fn() : catalogPending.run(emptyPendingCatalog(), fn);
}

function pendingForCall(): PendingCatalog {
  // Outside a Worker request or an explicit request scope, keep pending promises
  // to this single loader call so no cross-request state is shared.
  return catalogPending.getStore() ?? emptyPendingCatalog();
}

export function isInactiveCourseStub(data?: Partial<CourseData>): boolean {
  if (!data) return false;
  if (data.inactive === true) return true;
  // Also recognize the historical empty metadata stub shape even without the flag.
  return (data.documents?.length ?? 0) === 0 && (data.objectives?.length ?? 0) === 0 &&
    Object.keys(data.exams ?? {}).length === 0 && (data.drills?.length ?? 0) === 0 &&
    Object.keys(data.examMeta ?? {}).length === 0;
}

function isHydratedCourseData(data?: CourseData): boolean {
  return Boolean(data && (Object.keys(data.exams).length > 0 || (data.drills?.length ?? 0) > 0));
}

function pruneAndSet<T>(cache: Map<string, { until: number } & T>, key: string, entry: { until: number } & T, max: number) {
  const now = Date.now();
  for (const [existingKey, existing] of cache) {
    if (existing.until <= now) cache.delete(existingKey);
  }
  if (!cache.has(key)) {
    while (cache.size >= max) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  cache.set(key, entry);
}

function trackPending<T>(pending: Map<string, Promise<T>>, key: string, promise: Promise<T>) {
  const tracked = promise.finally(() => {
    if (pending.get(key) === tracked) pending.delete(key);
  });
  pending.set(key, tracked);
  return tracked;
}

function orderExams(exams: Record<string, Question[]>, data?: CourseData): Record<string, Question[]> {
  const orderedKeys = data?.examMeta
    ? [...Object.keys(data.examMeta).filter((version) => Object.hasOwn(exams, version)),
       ...Object.keys(exams).filter((version) => !Object.hasOwn(data.examMeta!, version))]
    : Object.keys(exams).sort((a, b) => {
        const na = Number(/^V(\d+)$/.exec(a)?.[1]);
        const nb = Number(/^V(\d+)$/.exec(b)?.[1]);
        return Number.isFinite(na) && Number.isFinite(nb) ? na - nb : a.localeCompare(b);
      });
  return Object.fromEntries(orderedKeys.map((version) => [version, exams[version]]));
}

function normalizeBank(payload: unknown): CourseBank | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const raw = payload as { exams?: unknown; drills?: unknown };
  if (raw.exams !== undefined && (!raw.exams || typeof raw.exams !== "object" || Array.isArray(raw.exams))) return undefined;
  if (raw.drills !== undefined && !Array.isArray(raw.drills)) return undefined;
  const exams: Record<string, Question[]> = {};
  for (const [version, questions] of Object.entries((raw.exams ?? {}) as Record<string, unknown>)) {
    if (!Array.isArray(questions)) return undefined;
    exams[version] = questions as Question[];
  }
  return {
    exams,
    drills: Array.isArray(raw.drills) ? raw.drills as Question[] : [],
  };
}

export const BANK_FETCH_TIMEOUT_MS = 8_000;

async function fetchCourseBankFromSupabase(
  course: string,
  version?: string,
  timeoutMs = BANK_FETCH_TIMEOUT_MS,
  callerSignal?: AbortSignal,
): Promise<CourseBank> {
  callerSignal?.throwIfAborted();
  const [{ database }, { FinalsError }] = await Promise.all([import("@/db"), import("./db")]);
  callerSignal?.throwIfAborted();
  const client = database();
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
  const unavailable = (message = "Course questions are temporarily unavailable.") =>
    new FinalsError(message, 503);

  let rpc: { data: unknown; error: unknown };
  try {
    rpc = await client
      .rpc("course_question_bank", {
        course_id: course,
        exam_version: version ?? null,
      })
      .abortSignal(signal);
  } catch (error) {
    callerSignal?.throwIfAborted();
    if (signal.aborted) throw unavailable();
    throw error;
  }
  callerSignal?.throwIfAborted();
  if (signal.aborted) throw unavailable();
  if (!rpc.error) {
    const bank = normalizeBank(rpc.data);
    if (bank) return bank;
  }

  // Fallback to direct PostgREST queries on primary-key-indexed tables if the
  // read RPC has not been applied yet.
  if (version) {
    callerSignal?.throwIfAborted();
    let result: { data: { payload: unknown }[] | null; error: unknown };
    try {
      result = await client
        .from("practice_questions")
        .select("payload")
        .eq("course", course)
        .eq("version", version)
        .order("ordinal")
        .abortSignal(signal);
    } catch (error) {
      callerSignal?.throwIfAborted();
      if (signal.aborted) throw unavailable();
      throw error;
    }
    callerSignal?.throwIfAborted();
    const { data: rows, error } = result;
    if (error || !rows || signal.aborted) throw unavailable();
    const questions = rows.map((row) => row.payload as Question);
    return { exams: questions.length ? { [version]: questions } : {}, drills: [] };
  }

  const fetchAllPractice = async () => {
    const all: { version: string; payload: Question }[] = [];
    for (let offset = 0; ; offset += 1000) {
      callerSignal?.throwIfAborted();
      if (signal.aborted) throw unavailable();
      let result: { data: { version: unknown; payload: unknown }[] | null; error: unknown };
      try {
        result = await client
          .from("practice_questions")
          .select("version,payload")
          .eq("course", course)
          .order("version")
          .order("ordinal")
          .range(offset, offset + 999)
          .abortSignal(signal);
      } catch (error) {
        callerSignal?.throwIfAborted();
        if (signal.aborted) throw unavailable();
        throw error;
      }
      callerSignal?.throwIfAborted();
      const { data: rows, error } = result;
      if (error || !rows || signal.aborted) throw unavailable();
      for (const row of rows) all.push({ version: String(row.version), payload: row.payload as Question });
      if (rows.length < 1000) break;
    }
    return all;
  };
  const fetchAllDrills = async () => {
    const all: Question[] = [];
    for (let offset = 0; ; offset += 1000) {
      callerSignal?.throwIfAborted();
      if (signal.aborted) throw unavailable("Course drills are temporarily unavailable.");
      let result: { data: { payload: unknown }[] | null; error: unknown };
      try {
        result = await client
          .from("drills")
          .select("payload")
          .eq("course", course)
          .order("ordinal")
          .range(offset, offset + 999)
          .abortSignal(signal);
      } catch (error) {
        callerSignal?.throwIfAborted();
        if (signal.aborted) throw unavailable("Course drills are temporarily unavailable.");
        throw error;
      }
      callerSignal?.throwIfAborted();
      const { data: rows, error } = result;
      if (error || !rows || signal.aborted) throw unavailable("Course drills are temporarily unavailable.");
      for (const row of rows) all.push(row.payload as Question);
      if (rows.length < 1000) break;
    }
    return all;
  };
  const [practiceRows, drills] = await Promise.all([fetchAllPractice(), fetchAllDrills()]);
  const exams: Record<string, Question[]> = {};
  for (const row of practiceRows) {
    (exams[row.version] ??= []).push(row.payload);
  }
  return { exams, drills };
}

export async function loadCourseBank(
  course: string,
  data?: CourseData,
  options?: { timeoutMs?: number },
): Promise<CourseBank> {
  const courseData = data ?? findCourse(course)?.data;
  if (isInactiveCourseStub(courseData)) return { exams: {}, drills: [] };
  if (courseData && isHydratedCourseData(courseData)) return { exams: courseData.exams, drills: courseData.drills ?? [] };
  const now = Date.now();
  const cached = bankCache.get(course);
  if (cached && cached.until > now) return cached.bank;
  const pendingState = pendingForCall();
  const pending = pendingState.banks.get(course);
  if (pending) return pending;
  return trackPending(pendingState.banks, course, (async () => {
    const fetched = await fetchCourseBankFromSupabase(course, undefined, options?.timeoutMs);
    const bank: CourseBank = { exams: orderExams(fetched.exams, courseData), drills: fetched.drills };
    pruneAndSet(bankCache, course, { bank, until: Date.now() + BANK_TTL_MS }, MAX_CACHED_BANKS);
    return bank;
  })());
}

export async function loadCourseExam(
  course: string,
  version: string,
  data?: CourseData,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<Question[] | undefined> {
  options?.signal?.throwIfAborted();
  const courseData = data ?? findCourse(course)?.data;
  if (isInactiveCourseStub(courseData)) return undefined;
  if (courseData && isHydratedCourseData(courseData)) {
    return Object.hasOwn(courseData.exams, version) ? courseData.exams[version] : undefined;
  }
  if (courseData?.examMeta && (!Object.hasOwn(courseData.examMeta, version) || courseData.examMeta[version]?.total === 0)) return undefined;
  const now = Date.now();
  const cachedBank = bankCache.get(course);
  if (cachedBank && cachedBank.until > now) {
    return Object.hasOwn(cachedBank.bank.exams, version) ? cachedBank.bank.exams[version] : undefined;
  }
  const cacheKey = course + ":" + version;
  const cachedExam = examCache.get(cacheKey);
  if (cachedExam && cachedExam.until > now) return cachedExam.questions;
  const runFetch = async () => {
    const fetched = await fetchCourseBankFromSupabase(course, version, options?.timeoutMs, options?.signal);
    const questions = Object.hasOwn(fetched.exams, version) ? fetched.exams[version] : undefined;
    if (!questions?.length) return undefined;
    pruneAndSet(examCache, cacheKey, { questions, until: Date.now() + BANK_TTL_MS }, MAX_CACHED_EXAMS);
    return questions;
  };
  if (options?.signal) return runFetch();
  const pendingState = pendingForCall();
  const pending = pendingState.exams.get(cacheKey);
  if (pending) return pending;
  return trackPending(pendingState.exams, cacheKey, runFetch());
}

export async function hydrateCourseData(
  course: string,
  data: CourseData,
  options?: { timeoutMs?: number },
): Promise<CourseData> {
  if (isInactiveCourseStub(data) || isHydratedCourseData(data)) return data;
  const bank = await loadCourseBank(course, data, options);
  return { ...data, exams: bank.exams, drills: bank.drills };
}

export async function loadAllQuestions(course: string, data?: CourseData): Promise<Question[]> {
  const courseData = data ?? findCourse(course)?.data;
  if (isInactiveCourseStub(courseData)) return [];
  if (courseData && isHydratedCourseData(courseData)) return allQuestions(courseData);
  const bank = await loadCourseBank(course, courseData);
  return Object.values(bank.exams).flat();
}

export async function loadQuestionBank(course: string, data?: CourseData): Promise<Question[]> {
  const courseData = data ?? findCourse(course)?.data;
  if (isInactiveCourseStub(courseData)) return [];
  if (courseData && isHydratedCourseData(courseData)) return questionBank(courseData);
  const bank = await loadCourseBank(course, courseData);
  return [...Object.values(bank.exams).flat(), ...bank.drills];
}

export async function loadDrillPool(course: string, data: CourseData): Promise<Question[]> {
  return drillPool(await hydrateCourseData(course, data));
}

export async function loadResolveQuestions(
  course: string,
  data: CourseData,
  ids: string[],
  version?: string | null,
): Promise<Question[]> {
  if (isInactiveCourseStub(data)) return resolveQuestions(data, ids);
  if (isHydratedCourseData(data)) return resolveQuestions(data, ids);
  if (version) {
    const exam = await loadCourseExam(course, version, data);
    if (exam?.length) {
      const byId = new Map(exam.map((question) => [question.id, question]));
      if (ids.every((id) => byId.has(id))) {
        return ids.map((id) => byId.get(id)!);
      }
    }
  }
  return resolveQuestions(await hydrateCourseData(course, data), ids);
}

export async function loadDrillQuestions(
  course: string,
  data: CourseData,
  objective: string,
  count = 10,
  progress?: ReadonlyMap<string, boolean | DrillQuestionProgress>,
  options?: DrillSelectionOptions,
): Promise<Question[]> {
  return drillQuestions(await hydrateCourseData(course, data), objective, count, progress, options);
}

function activeObjectiveIdList(data?: CourseData): string[] | null {
  if (!data?.finalScope) return null;
  return finalObjectives(data).map(({ id }) => id);
}

function matchesDrillScope(
  question: { archived?: unknown; objectiveIds?: unknown },
  activeIds: ReadonlySet<string> | null,
): boolean {
  if (question.archived === true || question.archived === "true") return false;
  if (!activeIds) return true;
  const objectiveIds = Array.isArray(question.objectiveIds) ? question.objectiveIds : [];
  return objectiveIds.every((id) => typeof id === "string" && activeIds.has(id));
}

function bankHasDrillPool(
  bank: CourseBank,
  featured: string[],
  activeIds: ReadonlySet<string> | null,
): boolean {
  for (const version of featured) {
    const questions = Object.hasOwn(bank.exams, version) ? bank.exams[version] : [];
    if (questions.some((question) => matchesDrillScope(question, activeIds))) return true;
  }
  return bank.drills.some((question) => matchesDrillScope(question, activeIds));
}

function collectScopedObjectiveIds(
  rows: readonly { archived?: unknown; objectiveIds?: unknown }[],
  activeIds: ReadonlySet<string> | null,
  target: Set<string>,
) {
  for (const row of rows) {
    if (!matchesDrillScope(row, activeIds)) continue;
    if (!Array.isArray(row.objectiveIds)) continue;
    for (const id of row.objectiveIds) {
      if (typeof id === "string" && id) target.add(id);
    }
  }
}

function bankDrillObjectiveIds(
  bank: CourseBank,
  featured: string[],
  activeIds: ReadonlySet<string> | null,
): string[] {
  const ids = new Set<string>();
  for (const version of featured) {
    const questions = Object.hasOwn(bank.exams, version) ? bank.exams[version] : [];
    collectScopedObjectiveIds(questions, activeIds, ids);
  }
  collectScopedObjectiveIds(bank.drills, activeIds, ids);
  return [...ids];
}

function bankHasSharedQuestion(
  bank: CourseBank,
  questionId: string,
  activeIds: ReadonlySet<string> | null,
): boolean {
  if (Object.values(bank.exams).some((exam) => exam.some(({ id }) => id === questionId))) return true;
  return bank.drills.some((question) => question.id === questionId && matchesDrillScope(question, activeIds));
}

function isMissingRpcError(error: unknown, name: string): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; message?: unknown };
  if (record.code === "PGRST202" || record.code === "42883") return true;
  return (
    typeof record.message === "string" &&
    /could not find the function|does not exist/i.test(record.message) &&
    record.message.toLowerCase().includes(name.toLowerCase())
  );
}

async function fetchHasDrillPoolFromSupabase(
  course: string,
  featured: string[],
  activeList: string[] | null,
  timeoutMs = BANK_FETCH_TIMEOUT_MS,
): Promise<boolean> {
  const [{ database }, { FinalsError }] = await Promise.all([import("@/db"), import("./db")]);
  const client = database();
  const signal = AbortSignal.timeout(timeoutMs);
  const unavailable = (message = "Course drills are temporarily unavailable.") =>
    new FinalsError(message, 503);

  let rpc: { data: unknown; error: unknown };
  try {
    rpc = await client
      .rpc("course_has_drill_pool", {
        course_id: course,
        exam_versions: featured.length ? featured : null,
        active_objective_ids: activeList,
      })
      .abortSignal(signal);
  } catch (error) {
    if (signal.aborted) throw unavailable();
    throw error;
  }
  if (signal.aborted) throw unavailable();
  if (!rpc.error) {
    if (typeof rpc.data === "boolean") return rpc.data;
    throw unavailable();
  }
  if (!isMissingRpcError(rpc.error, "course_has_drill_pool")) throw unavailable();

  // Fallback to narrow PostgREST metadata queries if the RPC has not been applied yet.
  const activeSet = activeList ? new Set(activeList) : null;
  for (let offset = 0; ; offset += 1000) {
    if (signal.aborted) throw unavailable();
    let result: { data: { archived?: unknown; objectiveIds?: unknown }[] | null; error: unknown };
    try {
      result = await client
        .from("drills")
        .select("archived:payload->archived,objectiveIds:payload->objectiveIds")
        .eq("course", course)
        .order("ordinal")
        .range(offset, offset + 999)
        .abortSignal(signal);
    } catch (error) {
      if (signal.aborted) throw unavailable();
      throw error;
    }
    const { data: rows, error } = result;
    if (error || !rows || signal.aborted) throw unavailable();
    if (rows.some((row) => matchesDrillScope(row, activeSet))) return true;
    if (rows.length < 1000) break;
  }

  if (featured.length > 0) {
    for (let offset = 0; ; offset += 1000) {
      if (signal.aborted) throw unavailable("Course questions are temporarily unavailable.");
      let result: { data: { archived?: unknown; objectiveIds?: unknown }[] | null; error: unknown };
      try {
        result = await client
          .from("practice_questions")
          .select("archived:payload->archived,objectiveIds:payload->objectiveIds")
          .eq("course", course)
          .in("version", featured)
          .order("version")
          .order("ordinal")
          .range(offset, offset + 999)
          .abortSignal(signal);
      } catch (error) {
        if (signal.aborted) throw unavailable("Course questions are temporarily unavailable.");
        throw error;
      }
      const { data: rows, error } = result;
      if (error || !rows || signal.aborted) throw unavailable("Course questions are temporarily unavailable.");
      if (rows.some((row) => matchesDrillScope(row, activeSet))) return true;
      if (rows.length < 1000) break;
    }
  }
  return false;
}

/** Lightweight drill-availability check matching guestDrillPool without downloading full payloads. */
export async function hasCourseDrillPool(
  course: string,
  data?: CourseData,
  versions?: string[],
  options?: { timeoutMs?: number },
): Promise<boolean> {
  const courseData = data ?? findCourse(course)?.data;
  if (isInactiveCourseStub(courseData)) return false;
  const targetVersions = versions ?? (courseData ? courseExamVersions(courseData) : []);
  const featured = featuredVersions(targetVersions);
  const activeList = activeObjectiveIdList(courseData);
  const activeSet = activeList ? new Set(activeList) : null;
  if (courseData && isHydratedCourseData(courseData)) {
    return bankHasDrillPool({ exams: courseData.exams, drills: courseData.drills ?? [] }, featured, activeSet);
  }
  const now = Date.now();
  const cached = bankCache.get(course);
  if (cached && cached.until > now) {
    return bankHasDrillPool(cached.bank, featured, activeSet);
  }
  const pendingState = pendingForCall();
  const pendingKey = `${course}:${featured.join(",")}`;
  const pending = pendingState.drillPoolAvailability.get(pendingKey);
  if (pending) return pending;
  return trackPending(
    pendingState.drillPoolAvailability,
    pendingKey,
    fetchHasDrillPoolFromSupabase(course, featured, activeList, options?.timeoutMs),
  );
}

async function fetchDrillObjectiveIdsFromSupabase(
  course: string,
  featured: string[],
  activeList: string[] | null,
  timeoutMs = BANK_FETCH_TIMEOUT_MS,
): Promise<string[]> {
  const [{ database }, { FinalsError }] = await Promise.all([import("@/db"), import("./db")]);
  const client = database();
  const signal = AbortSignal.timeout(timeoutMs);
  const unavailable = (message = "Course drills are temporarily unavailable.") =>
    new FinalsError(message, 503);

  const activeSet = activeList ? new Set(activeList) : null;
  const ids = new Set<string>();

  for (let offset = 0; ; offset += 1000) {
    if (signal.aborted) throw unavailable();
    let result: { data: { archived?: unknown; objectiveIds?: unknown }[] | null; error: unknown };
    try {
      result = await client
        .from("drills")
        .select("archived:payload->archived,objectiveIds:payload->objectiveIds")
        .eq("course", course)
        .order("ordinal")
        .range(offset, offset + 999)
        .abortSignal(signal);
    } catch (error) {
      if (signal.aborted) throw unavailable();
      throw error;
    }
    const { data: rows, error } = result;
    if (error || !rows || signal.aborted) throw unavailable();
    collectScopedObjectiveIds(rows, activeSet, ids);
    if (rows.length < 1000) break;
  }

  if (featured.length > 0) {
    for (let offset = 0; ; offset += 1000) {
      if (signal.aborted) throw unavailable("Course questions are temporarily unavailable.");
      let result: { data: { archived?: unknown; objectiveIds?: unknown }[] | null; error: unknown };
      try {
        result = await client
          .from("practice_questions")
          .select("archived:payload->archived,objectiveIds:payload->objectiveIds")
          .eq("course", course)
          .in("version", featured)
          .order("version")
          .order("ordinal")
          .range(offset, offset + 999)
          .abortSignal(signal);
      } catch (error) {
        if (signal.aborted) throw unavailable("Course questions are temporarily unavailable.");
        throw error;
      }
      const { data: rows, error } = result;
      if (error || !rows || signal.aborted) throw unavailable("Course questions are temporarily unavailable.");
      collectScopedObjectiveIds(rows, activeSet, ids);
      if (rows.length < 1000) break;
    }
  }
  return [...ids];
}

/** Lightweight per-objective drill availability check matching drillPool/guestDrillPool without downloading full payloads. */
export async function loadCourseDrillObjectiveIds(
  course: string,
  data?: CourseData,
  versions?: string[],
  options?: { timeoutMs?: number },
): Promise<string[]> {
  const courseData = data ?? findCourse(course)?.data;
  if (isInactiveCourseStub(courseData)) return [];
  const targetVersions = versions ?? (courseData ? courseExamVersions(courseData) : []);
  const featured = featuredVersions(targetVersions);
  const activeList = activeObjectiveIdList(courseData);
  const activeSet = activeList ? new Set(activeList) : null;
  if (courseData && isHydratedCourseData(courseData)) {
    return bankDrillObjectiveIds({ exams: courseData.exams, drills: courseData.drills ?? [] }, featured, activeSet);
  }
  const now = Date.now();
  const cached = bankCache.get(course);
  if (cached && cached.until > now) {
    return bankDrillObjectiveIds(cached.bank, featured, activeSet);
  }
  const pendingState = pendingForCall();
  const pendingKey = `${course}:${featured.join(",")}`;
  const pending = pendingState.drillObjectiveIds.get(pendingKey);
  if (pending) return pending;
  return trackPending(
    pendingState.drillObjectiveIds,
    pendingKey,
    fetchDrillObjectiveIdsFromSupabase(course, featured, activeList, options?.timeoutMs),
  );
}

async function fetchIsSharedQuestionFromSupabase(
  course: string,
  questionId: string,
  activeList: string[] | null,
  timeoutMs = BANK_FETCH_TIMEOUT_MS,
): Promise<boolean> {
  const [{ database }, { FinalsError }] = await Promise.all([import("@/db"), import("./db")]);
  const client = database();
  const signal = AbortSignal.timeout(timeoutMs);
  const unavailable = (message = "Course questions are temporarily unavailable.") =>
    new FinalsError(message, 503);

  let rpc: { data: unknown; error: unknown };
  try {
    rpc = await client
      .rpc("course_is_shared_question", {
        course_id: course,
        question_id: questionId,
        active_objective_ids: activeList,
      })
      .abortSignal(signal);
  } catch (error) {
    if (signal.aborted) throw unavailable();
    throw error;
  }
  if (signal.aborted) throw unavailable();
  if (!rpc.error) {
    if (typeof rpc.data === "boolean") return rpc.data;
    throw unavailable();
  }
  if (!isMissingRpcError(rpc.error, "course_is_shared_question")) throw unavailable();

  // Fallback to narrow PostgREST single-question lookups if the RPC has not been applied yet.
  let practiceResult: { data: { id?: unknown }[] | null; error: unknown };
  let drillResult: { data: { id?: unknown; archived?: unknown; objectiveIds?: unknown }[] | null; error: unknown };
  try {
    [practiceResult, drillResult] = await Promise.all([
      client
        .from("practice_questions")
        .select("id:payload->>id")
        .eq("course", course)
        .eq("payload->>id", questionId)
        .limit(1)
        .abortSignal(signal),
      client
        .from("drills")
        .select("id:payload->>id,archived:payload->archived,objectiveIds:payload->objectiveIds")
        .eq("course", course)
        .eq("payload->>id", questionId)
        .limit(1)
        .abortSignal(signal),
    ]);
  } catch (error) {
    if (signal.aborted) throw unavailable();
    throw error;
  }
  if (signal.aborted || practiceResult.error || !practiceResult.data || drillResult.error || !drillResult.data) {
    throw unavailable();
  }
  if (practiceResult.data.length > 0) return true;
  const activeSet = activeList ? new Set(activeList) : null;
  return drillResult.data.some((row) => matchesDrillScope(row, activeSet));
}

/** Targeted single-question lookup checking exam questions and active in-scope drills via bankHasSharedQuestion and matchesDrillScope. */
export async function isCourseSharedQuestion(
  course: string,
  questionId: string,
  data?: CourseData,
  options?: { timeoutMs?: number },
): Promise<boolean> {
  if (!questionId) return false;
  const courseData = data ?? findCourse(course)?.data;
  if (isInactiveCourseStub(courseData)) return false;
  const activeList = activeObjectiveIdList(courseData);
  const activeSet = activeList ? new Set(activeList) : null;
  if (courseData && isHydratedCourseData(courseData)) {
    return bankHasSharedQuestion({ exams: courseData.exams, drills: courseData.drills ?? [] }, questionId, activeSet);
  }
  const now = Date.now();
  const cached = bankCache.get(course);
  if (cached && cached.until > now) {
    return bankHasSharedQuestion(cached.bank, questionId, activeSet);
  }
  const pendingState = pendingForCall();
  const pendingKey = `${course}:${questionId}`;
  const pending = pendingState.sharedQuestions.get(pendingKey);
  if (pending) return pending;
  return trackPending(
    pendingState.sharedQuestions,
    pendingKey,
    fetchIsSharedQuestionFromSupabase(course, questionId, activeList, options?.timeoutMs),
  );
}

async function fetchDrillQuestionIdsFromSupabase(
  course: string,
  timeoutMs = BANK_FETCH_TIMEOUT_MS,
): Promise<Set<string>> {
  const [{ database }, { FinalsError }] = await Promise.all([import("@/db"), import("./db")]);
  const client = database();
  const signal = AbortSignal.timeout(timeoutMs);
  const unavailable = (message = "Course drills are temporarily unavailable.") =>
    new FinalsError(message, 503);

  let rpc: { data: unknown; error: unknown };
  try {
    rpc = await client
      .rpc("course_drill_ids", { course_id: course })
      .abortSignal(signal);
  } catch (error) {
    if (signal.aborted) throw unavailable();
    throw error;
  }
  if (signal.aborted) throw unavailable();
  if (!rpc.error) {
    if (Array.isArray(rpc.data) && rpc.data.every((item) => typeof item === "string")) {
      return new Set(rpc.data);
    }
    throw unavailable();
  }
  if (!isMissingRpcError(rpc.error, "course_drill_ids")) throw unavailable();

  // Fallback to paginated narrow PostgREST ID reads if the RPC has not been applied yet.
  const ids = new Set<string>();
  for (let offset = 0; ; offset += 1000) {
    if (signal.aborted) throw unavailable();
    let result: { data: { id?: unknown }[] | null; error: unknown };
    try {
      result = await client
        .from("drills")
        .select("id:payload->>id")
        .eq("course", course)
        .order("ordinal")
        .range(offset, offset + 999)
        .abortSignal(signal);
    } catch (error) {
      if (signal.aborted) throw unavailable();
      throw error;
    }
    const { data: rows, error } = result;
    if (error || !rows || signal.aborted) throw unavailable();
    for (const row of rows) {
      if (typeof row.id === "string" && row.id) ids.add(row.id);
    }
    if (rows.length < 1000) break;
  }
  return ids;
}

/** Lightweight lookup returning only drill question IDs without transferring full JSONB payloads. */
export async function loadDrillQuestionIds(
  course: string,
  data?: CourseData,
  options?: { timeoutMs?: number },
): Promise<Set<string>> {
  const courseData = data ?? findCourse(course)?.data;
  if (isInactiveCourseStub(courseData)) return new Set();
  if (courseData && isHydratedCourseData(courseData)) {
    return new Set((courseData.drills ?? []).map(({ id }) => id));
  }
  const now = Date.now();
  const cached = bankCache.get(course);
  if (cached && cached.until > now) {
    return new Set(cached.bank.drills.map(({ id }) => id));
  }
  const pendingState = pendingForCall();
  const pending = pendingState.drillIds.get(course);
  if (pending) return pending;
  return trackPending(
    pendingState.drillIds,
    course,
    fetchDrillQuestionIdsFromSupabase(course, options?.timeoutMs),
  );
}

export function allQuestions(data: CourseData) {
  return Object.values(data.exams).flat();
}

export function questionBank(data: CourseData) {
  return [...allQuestions(data), ...(data.drills ?? [])];
}

export function drillPool(data: CourseData) {
  if (data.finalScope) {
    const active = new Set(finalObjectives(data).map(({ id }) => id));
    const exams = featuredVersions(Object.keys(data.exams)).flatMap((version) => data.exams[version]);
    return [...exams, ...(data.drills ?? [])].filter((question) =>
      !question.archived && question.objectiveIds.every((id) => active.has(id)));
  }
  return questionBank(data).filter((question) => !question.archived);
}

const questionBankIndexCache = new WeakMap<CourseData, ReadonlyMap<string, Question>>();

export function questionBankIndex(data: CourseData): ReadonlyMap<string, Question> {
  const cached = questionBankIndexCache.get(data);
  if (cached) return cached;
  const index = new Map<string, Question>();
  for (const question of questionBank(data)) {
    index.set(question.id, question);
  }
  questionBankIndexCache.set(data, index);
  return index;
}

export function resolveQuestions(data: CourseData, ids: string[]) {
  const bank = questionBankIndex(data);
  return ids.map((id) => {
    const question = bank.get(id);
    if (!question) throw new Error("A saved question is unavailable.");
    return question;
  });
}

import {
  matchesDrillPool,
  normalizeDrillProgressEntry,
  type DrillPoolItem,
  type DrillQuestionProgress,
  type DrillSelectionOptions,
} from "./drill-pool";

export type { DrillPool, DrillPoolItem, DrillQuestionProgress, DrillSelectionOptions } from "./drill-pool";
export { matchesDrillPool, normalizeDrillProgressEntry } from "./drill-pool";

function drillProgressRank(state: DrillQuestionProgress | undefined): number {
  if (!state || !state.answered) return 0;
  return state.missed ? 1 : 2;
}

export function deduplicateDrillQuestions(
  questions: Question[],
  progress?: ReadonlyMap<string, boolean | DrillQuestionProgress>,
): Array<{ question: Question; state: DrillQuestionProgress | undefined; rank: number }> {
  const byStem = new Map<
    string,
    { question: Question; state: DrillQuestionProgress | undefined; rank: number }
  >();
  for (const question of questions) {
    const key = question.stem.toLowerCase().replace(/\s+/g, " ").trim();
    const entry = normalizeDrillProgressEntry(progress?.get(question.id));
    const rank = drillProgressRank(entry);
    const existing = byStem.get(key);
    if (!existing) {
      byStem.set(key, { question, state: entry, rank });
      continue;
    }
    const mergedState: DrillQuestionProgress | undefined =
      existing.state || entry
        ? {
            answered: Boolean(existing.state?.answered || entry?.answered),
            missed: Boolean(existing.state?.missed || entry?.missed),
            flagged: Boolean(existing.state?.flagged || entry?.flagged),
          }
        : undefined;
    const preferredQuestion = rank >= existing.rank ? question : existing.question;
    byStem.set(key, {
      question: preferredQuestion,
      state: mergedState,
      rank: Math.max(existing.rank, rank),
    });
  }
  return [...byStem.values()];
}

export function drillPoolItems(
  data: CourseData,
  progress?: ReadonlyMap<string, boolean | DrillQuestionProgress>,
): DrillPoolItem[] {
  return deduplicateDrillQuestions(drillPool(data), progress).map(({ question, state }) => ({
    objectiveIds: question.objectiveIds,
    answered: Boolean(state?.answered),
    missed: Boolean(state?.missed),
    flagged: Boolean(state?.flagged),
  }));
}

export function drillQuestions(
  data: CourseData,
  objective: string,
  count = 10,
  progress?: ReadonlyMap<string, boolean | DrillQuestionProgress>,
  options?: DrillSelectionOptions,
) {
  const pool = options?.pool ?? "all";
  const selectedTopics = options?.topics?.length ? options.topics : undefined;
  let objectives: Set<string> | null = null;
  if (selectedTopics) {
    const topicSet = new Set(selectedTopics);
    objectives = new Set(
      data.objectives
        .filter((item) => topicSet.has(item.id) || topicSet.has(item.topic))
        .map((item) => item.id),
    );
  } else if (objective !== "mixed") {
    objectives = new Set(
      data.objectives
        .filter((item) => item.id === objective || item.topic === objective)
        .map((item) => item.id),
    );
  }
  const deduplicated = deduplicateDrillQuestions(drillPool(data), progress).filter(
    ({ question, state }) =>
      (!objectives || question.objectiveIds.some((id) => objectives.has(id))) &&
      matchesDrillPool(pool, state),
  );
  const sample = deduplicated.map((item) => ({ ...item, tie: Math.random() }));
  return sample.sort((a, b) => a.rank - b.rank || a.tie - b.tie).slice(0, count).map(({ question }) => question);
}

export function findDocument(data: Pick<CourseData, "documents">, id: string) {
  return data.documents.find((document) => document.id === id);
}

export function validateCourse(data: CourseData) {
  const questions = questionBank(data);
  const documentIds = new Set(data.documents.map(({ id }) => id));
  const objectiveIds = new Set(data.objectives.map(({ id }) => id));
  const ids = new Set(questions.map(({ id }) => id));
  for (const [version, exam] of Object.entries(data.exams)) {
    if (!exam.length || exam.some((question, index) => question.number !== index + 1))
      throw new Error("Invalid question numbering in " + version);
  }
  if (ids.size !== questions.length || documentIds.size !== data.documents.length || objectiveIds.size !== data.objectives.length)
    throw new Error("Duplicate course IDs.");
  for (const objective of data.objectives) {
    if (objective.evidencePages?.some(({ documentId, page }) => {
      const document = findDocument(data, documentId);
      return !document || document.kind === "scope-guide" || !Number.isInteger(page) || page < 1 || page > document.pages;
    })) throw new Error("Invalid source page for " + objective.id);
  }
  for (const question of questions) {
    const fields = question.fields;
    const validAnswer = fields?.length
      ? !question.options.length && question.answer === undefined && new Set(fields.map(({ id }) => id)).size === fields.length &&
        fields.every((field) => field.id && field.label && field.expected && fieldCorrect(field, field.expected))
      : [4, 5].includes(question.options.length) && question.answer !== undefined &&
        choices.slice(0, question.options.length).includes(question.answer);
    if (!validAnswer || !question.stem.trim() || !question.rationale.trim() ||
      !question.objectiveIds.length || question.objectiveIds.some((id) => !objectiveIds.has(id)) ||
      !question.sources.length || question.sources.some((source) => {
        const document = findDocument(data, source.documentId);
        return !document || (source.page !== null && (source.page < 1 || source.page > document.pages));
      })) throw new Error("Invalid question " + question.id);
  }
}
